import { useEffect, useMemo, useRef, useState } from "react";
import { Building2, Landmark, PenLine, LayoutTemplate, ImageUp, Save, Trash2, Plus, Upload } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader } from "../../components/primitives.jsx";
import "../../styles/document-centre.css";

/**
 * Company settings — the letterhead on every PDF the plant sends out.
 *
 * Identity edits the same company profile the quotation and proforma PDFs
 * already read, so there is one letterhead, not one per module. Layout and
 * brand assets are read by the shared PDF kit (services/pdf/letterhead.js).
 */

const GST_STATES = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
  "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
  "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands",
  "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
};

const TABS = [
  { key: "identity", label: "Identity", icon: Building2 },
  { key: "bank", label: "Bank accounts", icon: Landmark },
  { key: "signatory", label: "Signatory", icon: PenLine },
  { key: "pdf", label: "PDF layout", icon: LayoutTemplate },
  { key: "assets", label: "Logo & images", icon: ImageUp },
];

const COPY_OPTIONS = ["ORIGINAL FOR RECIPIENT", "DUPLICATE FOR TRANSPORTER", "TRIPLICATE FOR SUPPLIER"];
const errorText = (err) => err?.response?.data?.message || err?.message || "Could not save.";

function Field({ label, hint, children }) {
  return (
    <label className="dc-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

function Toggle({ checked, onChange, disabled, children }) {
  return (
    <label className="dc-switch">
      <input type="checkbox" disabled={disabled} checked={Boolean(checked)} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}

function AssetCard({ kind, title, hint, asset, disabled, onChanged, setError }) {
  const input = useRef(null);
  const [busy, setBusy] = useState(false);

  const upload = async (file) => {
    if (!file) return;
    if (!["image/png", "image/jpeg"].includes(file.type)) return setError("Only PNG or JPEG can be printed on PDFs.");
    if (file.size > 1024 * 1024) return setError("That image is over 1 MB.");
    setBusy(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      await api.post(`/settings/company/assets/${kind.toLowerCase()}`, fd, { headers: { "Content-Type": "multipart/form-data" } });
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.delete(`/settings/company/assets/${kind.toLowerCase()}`);
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dc-asset">
      <div className="dc-asset__preview">
        {asset ? <img src={`${asset.url}?v=${asset.version || ""}`} alt={title} /> : "None"}
      </div>
      <div className="dc-asset__body">
        <strong>{title}</strong>
        <div className="dc-step__meta">{asset ? `${asset.fileName || kind} · ${Math.round((asset.size || 0) / 1024)} KB` : hint}</div>
        <div className="dc-actions" style={{ justifyContent: "flex-start" }}>
          <input ref={input} type="file" accept="image/png,image/jpeg" hidden onChange={(e) => upload(e.target.files?.[0])} />
          <button className="btn btn--primary btn--sm" disabled={disabled || busy} onClick={() => input.current?.click()}>
            <Upload size={13} /> {asset ? "Replace" : "Upload"}
          </button>
          {asset && (
            <button className="btn btn--ghost btn--sm" disabled={disabled || busy} onClick={remove}>
              <Trash2 size={13} /> Remove
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function CompanySettings() {
  const { can } = useAuth();
  const editable = can("admin.update");
  const { data, loading, reload } = useResource("/settings/company");

  const [tab, setTab] = useState("identity");
  const [profile, setProfile] = useState(null);
  const [settings, setSettings] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!data) return;
    const p = data.profile || {};
    setProfile({
      legalName: p.legalName || "", tradeName: p.tradeName || "", tagline: p.tagline || "",
      gstin: p.gstin || "", pan: p.pan || "", cin: p.cin || "", tan: p.tan || "",
      phone: p.phone || "", email: p.email || "", website: p.website || "",
      signatoryName: p.signatoryName || "", signatoryDesignation: p.signatoryDesignation || "",
      pdfAccentColor: p.pdfAccentColor || "",
      address: { line1: "", line2: "", city: "", state: "", stateCode: "", pincode: "", country: "India", ...(p.address || {}) },
      bankAccounts: (p.bankAccounts || []).map((b) => ({ ...b })),
    });
    const s = data.settings || {};
    setSettings({
      headerLayout: s.headerLayout || "LOGO_LEFT",
      showLogo: s.showLogo !== false, showGstin: s.showGstin !== false, showPan: s.showPan !== false,
      showCin: Boolean(s.showCin), showContact: s.showContact !== false, headerNote: s.headerNote || "",
      accentColor: s.accentColor || "", footerText: s.footerText || "", jurisdiction: s.jurisdiction || "",
      showPageNumbers: s.showPageNumbers !== false, invoiceCopies: s.invoiceCopies?.length ? s.invoiceCopies : COPY_OPTIONS,
      invoiceDeclaration: s.invoiceDeclaration || "", showBankOnInvoice: s.showBankOnInvoice !== false,
      showSignature: s.showSignature !== false, showHsnSummary: s.showHsnSummary !== false,
    });
  }, [data]);

  /* GSTIN carries the state; keep them in step as the user types. */
  const gstState = useMemo(() => profile?.gstin?.slice(0, 2), [profile?.gstin]);
  const mismatch = gstState && profile?.address?.stateCode && gstState !== profile.address.stateCode;

  if (loading && !data) return <div className="card"><div className="card__body">Loading…</div></div>;
  if (!profile || !settings) return null;

  const setP = (patch) => { setSaved(false); setProfile((p) => ({ ...p, ...patch })); };
  const setA = (patch) => setP({ address: { ...profile.address, ...patch } });
  const setS = (patch) => { setSaved(false); setSettings((s) => ({ ...s, ...patch })); };
  const setBank = (i, patch) => setP({ bankAccounts: profile.bankAccounts.map((b, idx) => (idx === i ? { ...b, ...patch } : b)) });
  const makeDefaultBank = (i) => setP({ bankAccounts: profile.bankAccounts.map((b, idx) => ({ ...b, isDefault: idx === i })) });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.put("/settings/company", { profile, settings });
      setSaved(true);
      reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const ro = !editable;

  return (
    <>
      <PageHeader
        eyebrow="Administration"
        title="Company settings"
        subtitle="The letterhead, tax identity and layout printed on every PDF — invoices, POs, challans, gate passes, reports."
        actions={
          editable && tab !== "assets" && (
            <button className="btn btn--primary" onClick={save} disabled={saving}>
              <Save size={14} /> {saving ? "Saving…" : "Save changes"}
            </button>
          )
        }
      />

      <div className="dc-tabs" role="tablist">
        {TABS.map(({ key, label, icon: Icon }) => (
          <button key={key} className="dc-tab" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>
            <Icon size={13} style={{ verticalAlign: "-2px", marginRight: 6 }} />{label}
          </button>
        ))}
      </div>

      <div className="dc-section">
        {error && <div className="dc-error" role="alert">{error}</div>}
        {saved && <div className="dc-ok">Saved. New PDFs use these settings immediately.</div>}

        {tab === "identity" && (
          <div className="card"><div className="card__body">
            <div className="dc-grid dc-grid--wide">
              <Field label="Legal name" hint="As registered — printed as the letterhead title.">
                <input readOnly={ro} value={profile.legalName} onChange={(e) => setP({ legalName: e.target.value })} />
              </Field>
              <Field label="Trade name"><input readOnly={ro} value={profile.tradeName} onChange={(e) => setP({ tradeName: e.target.value })} /></Field>
              <Field label="Tagline" hint="One line under the name."><input readOnly={ro} value={profile.tagline} onChange={(e) => setP({ tagline: e.target.value })} /></Field>
            </div>
            <div className="dc-grid">
              <Field label="GSTIN" hint={mismatch ? `Begins ${gstState} — does not match state code.` : "15 characters"}>
                <input readOnly={ro} value={profile.gstin} maxLength={15}
                  onChange={(e) => {
                    const g = e.target.value.toUpperCase();
                    const code = g.slice(0, 2);
                    setP({ gstin: g, address: { ...profile.address, ...(GST_STATES[code] && !profile.address.stateCode ? { stateCode: code, state: GST_STATES[code] } : {}) } });
                  }} />
              </Field>
              <Field label="PAN"><input readOnly={ro} value={profile.pan} maxLength={10} onChange={(e) => setP({ pan: e.target.value.toUpperCase() })} /></Field>
              <Field label="CIN"><input readOnly={ro} value={profile.cin} onChange={(e) => setP({ cin: e.target.value.toUpperCase() })} /></Field>
              <Field label="TAN"><input readOnly={ro} value={profile.tan} maxLength={10} onChange={(e) => setP({ tan: e.target.value.toUpperCase() })} /></Field>
            </div>
            <div className="dc-grid dc-grid--wide">
              <Field label="Address line 1"><input readOnly={ro} value={profile.address.line1} onChange={(e) => setA({ line1: e.target.value })} /></Field>
              <Field label="Address line 2"><input readOnly={ro} value={profile.address.line2} onChange={(e) => setA({ line2: e.target.value })} /></Field>
            </div>
            <div className="dc-grid">
              <Field label="City / district"><input readOnly={ro} value={profile.address.city} onChange={(e) => setA({ city: e.target.value })} /></Field>
              <Field label="State" hint="Sets the GST state code used for CGST/SGST vs IGST.">
                <select disabled={ro} value={profile.address.stateCode || ""}
                  onChange={(e) => setA({ stateCode: e.target.value, state: GST_STATES[e.target.value] || "" })}>
                  <option value="">Choose…</option>
                  {Object.entries(GST_STATES).map(([c, n]) => <option key={c} value={c}>{c} — {n}</option>)}
                </select>
              </Field>
              <Field label="PIN code"><input readOnly={ro} value={profile.address.pincode} maxLength={6} inputMode="numeric" onChange={(e) => setA({ pincode: e.target.value })} /></Field>
              <Field label="Country"><input readOnly={ro} value={profile.address.country} onChange={(e) => setA({ country: e.target.value })} /></Field>
            </div>
            <div className="dc-grid">
              <Field label="Phone"><input readOnly={ro} value={profile.phone} onChange={(e) => setP({ phone: e.target.value })} /></Field>
              <Field label="Email"><input readOnly={ro} type="email" value={profile.email} onChange={(e) => setP({ email: e.target.value })} /></Field>
              <Field label="Website"><input readOnly={ro} value={profile.website} onChange={(e) => setP({ website: e.target.value })} /></Field>
            </div>
          </div></div>
        )}

        {tab === "bank" && (
          <div className="card"><div className="card__body dc-panel">
            {profile.bankAccounts.length === 0 && <div className="dc-step__meta">No bank account yet. The default one prints on tax invoices.</div>}
            {profile.bankAccounts.map((b, i) => (
              <div className="dc-bank" key={i}>
                <div className="dc-step__head">
                  <Toggle disabled={ro} checked={b.isDefault} onChange={() => makeDefaultBank(i)}>Default — printed on invoices</Toggle>
                  {editable && (
                    <button className="btn btn--ghost btn--sm"
                      onClick={() => setP({ bankAccounts: profile.bankAccounts.filter((_, idx) => idx !== i) })}>
                      <Trash2 size={13} /> Remove
                    </button>
                  )}
                </div>
                <div className="dc-grid">
                  <Field label="Label"><input readOnly={ro} value={b.label || ""} onChange={(e) => setBank(i, { label: e.target.value })} /></Field>
                  <Field label="Account name"><input readOnly={ro} value={b.accountName || ""} onChange={(e) => setBank(i, { accountName: e.target.value })} /></Field>
                  <Field label="Bank"><input readOnly={ro} value={b.bankName || ""} onChange={(e) => setBank(i, { bankName: e.target.value })} /></Field>
                  <Field label="Branch"><input readOnly={ro} value={b.branch || ""} onChange={(e) => setBank(i, { branch: e.target.value })} /></Field>
                  <Field label="Account no."><input readOnly={ro} value={b.accountNumber || ""} onChange={(e) => setBank(i, { accountNumber: e.target.value })} /></Field>
                  <Field label="IFSC"><input readOnly={ro} value={b.ifsc || ""} maxLength={11} onChange={(e) => setBank(i, { ifsc: e.target.value.toUpperCase() })} /></Field>
                  <Field label="SWIFT"><input readOnly={ro} value={b.swift || ""} onChange={(e) => setBank(i, { swift: e.target.value.toUpperCase() })} /></Field>
                </div>
              </div>
            ))}
            {editable && (
              <div>
                <button className="btn btn--ghost btn--sm"
                  onClick={() => setP({ bankAccounts: [...profile.bankAccounts, { isDefault: profile.bankAccounts.length === 0 }] })}>
                  <Plus size={13} /> Add bank account
                </button>
              </div>
            )}
          </div></div>
        )}

        {tab === "signatory" && (
          <div className="card"><div className="card__body">
            <div className="dc-grid dc-grid--wide">
              <Field label="Authorised signatory"><input readOnly={ro} value={profile.signatoryName} onChange={(e) => setP({ signatoryName: e.target.value })} /></Field>
              <Field label="Designation"><input readOnly={ro} value={profile.signatoryDesignation} onChange={(e) => setP({ signatoryDesignation: e.target.value })} /></Field>
            </div>
            <div className="dc-step__meta" style={{ marginTop: 10 }}>Upload the signature and company stamp under “Logo & images”.</div>
          </div></div>
        )}

        {tab === "pdf" && (
          <>
            <div className="card"><div className="card__head"><strong>Header</strong></div><div className="card__body">
              <div className="dc-grid">
                <Field label="Layout">
                  <select disabled={ro} value={settings.headerLayout} onChange={(e) => setS({ headerLayout: e.target.value })}>
                    <option value="LOGO_LEFT">Logo left</option>
                    <option value="LOGO_RIGHT">Logo right</option>
                    <option value="CENTERED">Centred</option>
                  </select>
                </Field>
                <Field label="Accent colour" hint="Rules, table headers, grand total.">
                  <input type="color" disabled={ro} value={settings.accentColor || profile.pdfAccentColor || "#4338CA"}
                    onChange={(e) => setS({ accentColor: e.target.value.toUpperCase() })} />
                </Field>
                <Field label="Header note" hint="e.g. ISO 9001:2015 certified">
                  <input readOnly={ro} maxLength={160} value={settings.headerNote} onChange={(e) => setS({ headerNote: e.target.value })} />
                </Field>
              </div>
              <div className="dc-grid">
                <Toggle disabled={ro} checked={settings.showLogo} onChange={(v) => setS({ showLogo: v })}>Show logo</Toggle>
                <Toggle disabled={ro} checked={settings.showGstin} onChange={(v) => setS({ showGstin: v })}>Show GSTIN</Toggle>
                <Toggle disabled={ro} checked={settings.showPan} onChange={(v) => setS({ showPan: v })}>Show PAN</Toggle>
                <Toggle disabled={ro} checked={settings.showCin} onChange={(v) => setS({ showCin: v })}>Show CIN</Toggle>
                <Toggle disabled={ro} checked={settings.showContact} onChange={(v) => setS({ showContact: v })}>Show phone / email / web</Toggle>
              </div>
            </div></div>

            <div className="card"><div className="card__head"><strong>Footer</strong></div><div className="card__body">
              <div className="dc-grid dc-grid--wide">
                <Field label="Footer text" hint="e.g. registered office address">
                  <input readOnly={ro} maxLength={240} value={settings.footerText} onChange={(e) => setS({ footerText: e.target.value })} />
                </Field>
                <Field label="Jurisdiction" hint="e.g. Subject to Solan jurisdiction">
                  <input readOnly={ro} maxLength={80} value={settings.jurisdiction} onChange={(e) => setS({ jurisdiction: e.target.value })} />
                </Field>
              </div>
              <div className="dc-grid"><Toggle disabled={ro} checked={settings.showPageNumbers} onChange={(v) => setS({ showPageNumbers: v })}>Page numbers</Toggle></div>
            </div></div>

            <div className="card"><div className="card__head"><strong>Tax invoice</strong></div><div className="card__body">
              <Field label="Copies" hint="Printed in this order when all copies are downloaded.">
                <div className="dc-grid">
                  {COPY_OPTIONS.map((c) => (
                    <Toggle key={c} disabled={ro} checked={settings.invoiceCopies.includes(c)}
                      onChange={(v) => setS({ invoiceCopies: COPY_OPTIONS.filter((x) => (x === c ? v : settings.invoiceCopies.includes(x))) })}>
                      {c.toLowerCase()}
                    </Toggle>
                  ))}
                </div>
              </Field>
              <div className="dc-grid dc-grid--wide">
                <Field label="Declaration">
                  <textarea rows={3} readOnly={ro} maxLength={600} value={settings.invoiceDeclaration}
                    onChange={(e) => setS({ invoiceDeclaration: e.target.value })} />
                </Field>
              </div>
              <div className="dc-grid">
                <Toggle disabled={ro} checked={settings.showBankOnInvoice} onChange={(v) => setS({ showBankOnInvoice: v })}>Bank details</Toggle>
                <Toggle disabled={ro} checked={settings.showSignature} onChange={(v) => setS({ showSignature: v })}>Signature and stamp</Toggle>
                <Toggle disabled={ro} checked={settings.showHsnSummary} onChange={(v) => setS({ showHsnSummary: v })}>HSN-wise tax summary</Toggle>
              </div>
            </div></div>
          </>
        )}

        {tab === "assets" && (
          <div className="card"><div className="card__body dc-panel">
            <AssetCard kind="LOGO" title="Company logo" hint="PNG or JPEG, up to 1 MB. A transparent PNG about 600 px wide prints best."
              asset={data.assets?.LOGO} disabled={!editable} onChanged={reload} setError={setError} />
            <AssetCard kind="SIGNATURE" title="Authorised signature" hint="PNG with a transparent background."
              asset={data.assets?.SIGNATURE} disabled={!editable} onChanged={reload} setError={setError} />
            <AssetCard kind="STAMP" title="Company stamp / seal" hint="Printed beside the signature."
              asset={data.assets?.STAMP} disabled={!editable} onChanged={reload} setError={setError} />
          </div></div>
        )}
      </div>
    </>
  );
}
