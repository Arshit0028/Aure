import { useEffect, useMemo, useRef, useState } from "react";
import { Building2, Landmark, PenLine, LayoutTemplate, ImageUp, Save, Trash2, Plus, Upload, CopyPlus, CheckCircle2, AlertTriangle, Hash, ScrollText } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader } from "../../components/primitives.jsx";
import "../../styles/document-centre.css";
import PlaceholderHelp from "../../components/PlaceholderHelp.jsx";

/**
 * Setup › Plant documents — one document profile per plant.
 *
 * Every invoice, PO, quotation and challan prints the header, GSTIN, bank,
 * signatory, logo, signature and stamp of the plant it belongs to, and refuses
 * to print if that plant's profile is missing or incomplete. This screen is
 * where each plant's profile is kept. "Start from company defaults" copies
 * Company settings into a new plant so plant 2 is an edit, not a retype.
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
const COPY_OPTIONS = ["ORIGINAL FOR RECIPIENT", "DUPLICATE FOR TRANSPORTER", "TRIPLICATE FOR SUPPLIER"];
const TABS = [
  { key: "identity", label: "Identity", icon: Building2 },
  { key: "bank", label: "Bank", icon: Landmark },
  { key: "signatory", label: "Signatory", icon: PenLine },
  { key: "layout", label: "Header & footer", icon: LayoutTemplate },
  { key: "assets", label: "Logo, signature, stamp", icon: ImageUp },
  { key: "numbering", label: "Numbering", icon: Hash },
  { key: "quotation", label: "Document text", icon: ScrollText },
];

import { unwrap } from "../../api/client.js";

/* The documents that may carry the plant's text — kept in step with
   backend/src/services/pdf/quotationContent.js (NARRATIVE_DOCUMENTS). */
const NARRATIVE_DOCS = [
  ["QUOTATION", "Quotation"],
  ["PROFORMA_INVOICE", "Proforma invoice"],
  ["SALES_INVOICE", "Tax invoice"],
  ["DELIVERY_CHALLAN", "Delivery challan"],
  ["PURCHASE_ORDER", "Purchase order"],
];
const SECTIONS = [
  { key: "opening", title: "Opening letter", where: "Quotation: the cover page. Other documents: above the item table." },
  { key: "about", title: "About the company", where: "Quotation: its own page. Other documents: after the terms." },
  { key: "closing", title: "Closing", where: "Quotation: the last page, above the signature. Other documents: just above the signature." },
];
const defaultPrintOn = () => ({ opening: ["QUOTATION"], about: ["QUOTATION"], closing: ["QUOTATION"] });
const SECTION_FIELDS = { opening: ["greeting", "summary"], about: ["about", "capabilities"], closing: ["closing"] };
const errorText = (err) => {
  const body = err?.response?.data || {};
  return body.error?.message || body.message || err?.message || "Could not save.";
};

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

function blankProfile() {
  return {
    legalName: "", tradeName: "", tagline: "", gstin: "", pan: "", cin: "", tan: "", phone: "", email: "", website: "",
    signatoryName: "", signatoryDesignation: "",
    address: { line1: "", line2: "", city: "", state: "", stateCode: "", pincode: "", country: "India" },
    bankAccounts: [],
    presentation: { headerLayout: "LOGO_LEFT", showLogo: true, showGstin: true, showPan: true, showCin: false, showContact: true, headerNote: "", accentColor: "#4338CA", footerText: "", jurisdiction: "", showPageNumbers: true },
    invoice: { copies: COPY_OPTIONS, declaration: "", showBank: true, showSignature: true, showHsnSummary: true },
    quotationContent: { greetingTitle: "", greeting: "", summary: "", aboutTitle: "", about: "", capabilitiesTitle: "", capabilities: "", closing: "", printOn: defaultPrintOn() },
    isActive: true,
  };
}

function fromServer(p) {
  const b = blankProfile();
  if (!p) return b;
  return {
    ...b,
    ...Object.fromEntries(Object.keys(b).filter((k) => typeof b[k] !== "object").map((k) => [k, p[k] ?? b[k]])),
    address: { ...b.address, ...(p.address || {}) },
    bankAccounts: (p.bankAccounts || []).map((x) => ({ ...x })),
    presentation: { ...b.presentation, ...(p.presentation || {}) },
    invoice: { ...b.invoice, ...(p.invoice || {}) },
    quotationContent: {
      ...b.quotationContent,
      ...(p.quotationContent || {}),
      greeting: toParas(p.quotationContent?.greeting),
      about: toParas(p.quotationContent?.about),
      capabilities: toLines(p.quotationContent?.capabilities),
      closing: toParas(p.quotationContent?.closing),
      /* Never chosen → the quotation only (what a profile printed before the choice existed). */
      printOn: Object.fromEntries(SECTIONS.map(({ key }) => [key, p.quotationContent?.printOn?.[key] ?? ["QUOTATION"]])),
    },
  };
}

/* Edited as plain text; turned back into lists only when saving, so typing a
   blank line between paragraphs is never swallowed mid-keystroke. */
const contentForSave = (qc = {}) => ({
  ...qc,
  greeting: fromParas(qc.greeting),
  about: fromParas(qc.about),
  capabilities: fromLines(qc.capabilities),
  closing: fromParas(qc.closing),
  printOn: qc.printOn || defaultPrintOn(),
});

/* Paragraph lists are edited as text: a blank line separates paragraphs. */
const toParas = (arr) => (arr || []).join("\n\n");
const fromParas = (t) => String(t || "").split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
const toLines = (arr) => (arr || []).join("\n");
const fromLines = (t) => String(t || "").split("\n").map((x) => x.trim()).filter(Boolean);

function AssetCard({ plantId, kind, title, hint, asset, disabled, onChanged, setError }) {
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const act = async (fn) => {
    setBusy(true); setError(null);
    try { await fn(); onChanged(); } catch (err) { setError(errorText(err)); } finally {
      setBusy(false); if (input.current) input.current.value = "";
    }
  };
  const upload = (file) => {
    if (!file) return;
    if (!["image/png", "image/jpeg"].includes(file.type)) return setError("Only PNG or JPEG can be printed on PDFs.");
    if (file.size > 1024 * 1024) return setError("That image is over 1 MB.");
    const fd = new FormData();
    fd.append("file", file);
    act(() => api.post(`/settings/plants/${plantId}/assets/${kind.toLowerCase()}`, fd, { headers: { "Content-Type": "multipart/form-data" } }));
  };
  return (
    <div className="dc-asset">
      <div className="dc-asset__preview">{asset ? <img src={`${asset.url}?v=${asset.version || ""}`} alt={title} /> : "None"}</div>
      <div className="dc-asset__body">
        <strong>{title}</strong>
        <div className="dc-step__meta">{asset ? `${asset.fileName || kind} · ${Math.round((asset.size || 0) / 1024)} KB` : hint}</div>
        <div className="dc-actions" style={{ justifyContent: "flex-start" }}>
          <input ref={input} type="file" accept="image/png,image/jpeg" hidden onChange={(e) => upload(e.target.files?.[0])} />
          <button className="btn btn--primary btn--sm" disabled={disabled || busy} onClick={() => input.current?.click()}>
            <Upload size={13} /> {asset ? "Replace" : "Upload"}
          </button>
          {asset && (
            <button className="btn btn--ghost btn--sm" disabled={disabled || busy}
              onClick={() => act(() => api.delete(`/settings/plants/${plantId}/assets/${kind.toLowerCase()}`))}>
              <Trash2 size={13} /> Remove
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const KIND_LABELS = { SALES_INVOICE: "Tax invoice", DELIVERY_CHALLAN: "Delivery challan", PURCHASE_ORDER: "Purchase order" };

/*
 * Numbering — this plant's own series per document type. GST wants one
 * consecutive series per GSTIN per financial year, ≤ 16 characters; the
 * preview shows the longest number the series can print, and the server
 * refuses one that would exceed it.
 */
function NumberingTab({ plantId, editable }) {
  const { data, loading, reload } = useResource(`/settings/plants/${plantId}/numbering`);
  const [draft, setDraft] = useState(null);
  const [next, setNext] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [ok, setOk] = useState(null);

  useEffect(() => {
    if (!data) return;
    setDraft(Object.fromEntries(data.kinds.map((k) => [k.kind, {
      prefix: k.series?.prefix || "", padding: k.series?.padding || 5, startAt: k.series?.startAt || 1,
    }])));
  }, [data]);

  if (loading && !data) return <div className="card"><div className="card__body">Loading…</div></div>;
  if (!data || !draft) return null;

  const fy = data.financialYear;
  const sample = (k) => {
    const d = draft[k];
    if (!d?.prefix) return "global series";
    return `${d.prefix.toUpperCase()}${fy}/${"9".repeat(Number(d.padding) || 5)}`;
  };
  const tooLong = (k) => draft[k]?.prefix && sample(k).length > 16;
  const set = (k, patch) => { setOk(null); setDraft((d) => ({ ...d, [k]: { ...d[k], ...patch } })); };

  const act = async (fn, msg) => {
    setBusy(true); setError(null); setOk(null);
    try { await fn(); setOk(msg); reload(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };

  return (
    <div className="card"><div className="card__body dc-panel">
      <div className="dc-step__meta">
        Financial year {`20${fy.slice(0, 2)}–${fy.slice(2)}`}. Numbers restart each April. A prefix changed mid-year applies from the next April,
        so a year's series never changes shape. Leave a prefix blank to keep using the global series.
      </div>
      <div style={{ overflowX: "auto" }}>
        <table className="grid-table" style={{ width: "100%" }}>
          <thead><tr><th>Document</th><th>Prefix</th><th>Digits</th><th>Start at</th><th>Longest number</th><th>This year</th><th>Next number</th></tr></thead>
          <tbody>
            {data.kinds.map((k) => (
              <tr key={k.kind}>
                <td><strong>{KIND_LABELS[k.kind] || k.kind}</strong></td>
                <td><input style={{ width: 110 }} readOnly={!editable} maxLength={8} placeholder="e.g. NLG/"
                  value={draft[k.kind].prefix} onChange={(e) => set(k.kind, { prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9/-]/g, "") })} /></td>
                <td><select disabled={!editable} value={draft[k.kind].padding} onChange={(e) => set(k.kind, { padding: Number(e.target.value) })}>
                  {[3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}
                </select></td>
                <td><input type="number" min="1" style={{ width: 80 }} readOnly={!editable} value={draft[k.kind].startAt}
                  onChange={(e) => set(k.kind, { startAt: e.target.value })} /></td>
                <td className="num" style={{ color: tooLong(k.kind) ? "#be123c" : undefined }}>
                  {sample(k.kind)}{tooLong(k.kind) ? ` (${sample(k.kind).length} > 16)` : ""}
                </td>
                <td>{k.thisYear ? `${k.thisYear.prefix}… · last ${k.thisYear.lastSeq}` : "—"}
                  {k.prefixChangePending && <div className="dc-step__meta">New prefix from next April</div>}</td>
                <td>
                  <strong>{k.next || "global"}</strong>
                  {editable && k.configured && (
                    <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
                      <input type="number" min="1" style={{ width: 80 }} placeholder="Jump to" value={next[k.kind] || ""}
                        onChange={(e) => setNext((x) => ({ ...x, [k.kind]: e.target.value }))} />
                      <button className="btn btn--ghost btn--sm" disabled={busy || !next[k.kind]}
                        onClick={() => act(() => api.post(`/settings/plants/${plantId}/numbering/${k.kind}/next`, { next: Number(next[k.kind]) }),
                          `${KIND_LABELS[k.kind]} will continue from ${next[k.kind]}.`)}>Set</button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dc-step__meta">“Jump to” moves the counter forward only — for continuing a series started elsewhere this year. It can never reissue a number.</div>
      {error && <div className="dc-error" role="alert">{error}</div>}
      {ok && <div className="dc-ok">{ok}</div>}
      {editable && (
        <div className="dc-actions">
          <button className="btn btn--primary" disabled={busy || data.kinds.some((k) => tooLong(k.kind))}
            onClick={() => act(() => api.put(`/settings/plants/${plantId}/numbering`, { numbering: draft }), "Numbering saved.")}>
            <Save size={14} /> Save numbering
          </button>
        </div>
      )}
    </div></div>
  );
}

/*
 * Document text — the plant's own opening letter, "about the company" and closing, and for
 * each block the documents that print it. The quotation falls back to the standard wording
 * for a blank field; every other document prints only what is written here.
 */
function PrintOn({ section, value, onChange, ro }) {
  const on = value || [];
  const toggle = (k, checked) => onChange(NARRATIVE_DOCS.map(([d]) => d).filter((d) => (d === k ? checked : on.includes(d))));
  return (
    <fieldset className="dc-printon" disabled={ro} aria-describedby={`where-${section.key}`}>
      <legend>Print on</legend>
      <div className="dc-printon__chips">
        {NARRATIVE_DOCS.map(([k, label]) => (
          <label key={k} className="dc-chip" data-on={on.includes(k) || undefined}>
            <input type="checkbox" checked={on.includes(k)} onChange={(e) => toggle(k, e.target.checked)} />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function NarrativeTab({ qc, setQc, ro }) {
  const filled = (key) => SECTION_FIELDS[key].some((f) => String(qc[f] || "").trim());
  const status = (key) => {
    const on = qc.printOn?.[key] || [];
    const others = on.filter((d) => d !== "QUOTATION").map((d) => NARRATIVE_DOCS.find(([k]) => k === d)?.[1]);
    if (!on.length) return { tone: "muted", text: "Not printed on any document." };
    if (!filled(key)) {
      return others.length
        ? { tone: "warn", text: `Nothing written yet — ${others.join(", ")} will print nothing for this block${on.includes("QUOTATION") ? "; the quotation uses the standard wording" : ""}.` }
        : { tone: "muted", text: "Blank — the quotation prints the standard wording." };
    }
    return { tone: "ok", text: `Prints on ${on.map((d) => NARRATIVE_DOCS.find(([k]) => k === d)?.[1]).join(", ")}.` };
  };
  const field = (k) => ({ readOnly: ro, value: qc[k] || "", onChange: (e) => setQc({ [k]: e.target.value }) });
  const card = (section, body) => {
    const st = status(section.key);
    return (
      <section className="card dc-story" aria-labelledby={`story-${section.key}`}>
        <div className="card__body">
          <header className="dc-story__head">
            <div>
              <h3 id={`story-${section.key}`}>{section.title}</h3>
              <p id={`where-${section.key}`} className="dc-step__meta">{section.where}</p>
            </div>
            <span className={`dc-story__status dc-story__status--${st.tone}`} role="status">{st.text}</span>
          </header>
          <PrintOn section={section} value={qc.printOn?.[section.key]} ro={ro}
            onChange={(list) => setQc({ printOn: { ...(qc.printOn || defaultPrintOn()), [section.key]: list } })} />
          {body}
        </div>
      </section>
    );
  };
  return (
    <div className="dc-panel">
      <div className="card"><div className="card__body">
        <div className="dc-step__meta" style={{ marginTop: 0 }}>
          The plant's own text, in three blocks. Tick where each block prints. Separate paragraphs with a blank line.
          On the quotation a blank field keeps the standard wording; other documents print only what you write.
          Saved text applies to documents printed from now on — an issued quotation keeps the copy it was issued with.
        </div>
        <PlaceholderHelp />
      </div></div>
      {card(SECTIONS[0], (
        <>
          <div className="dc-grid dc-grid--wide">
            <Field label="Heading"><input {...field("greetingTitle")} placeholder="Greetings from NEMR" maxLength={160} /></Field>
          </div>
          <div className="dc-grid dc-grid--wide">
            <Field label="Greeting"><textarea rows={5} {...field("greeting")} /></Field>
            <Field label="Commercial summary"><textarea rows={5} {...field("summary")} maxLength={3000} /></Field>
          </div>
        </>
      ))}
      {card(SECTIONS[1], (
        <>
          <div className="dc-grid dc-grid--wide">
            <Field label="Heading"><input {...field("aboutTitle")} placeholder="About NEMR" maxLength={160} /></Field>
            <Field label="Capabilities heading"><input {...field("capabilitiesTitle")} placeholder="Key capabilities" maxLength={160} /></Field>
          </div>
          <div className="dc-grid dc-grid--wide">
            <Field label="About the company"><textarea rows={6} {...field("about")} /></Field>
            <Field label="Key capabilities" hint="One per line."><textarea rows={6} {...field("capabilities")} /></Field>
          </div>
        </>
      ))}
      {card(SECTIONS[2], (
        <div className="dc-grid dc-grid--wide">
          <Field label="Closing"><textarea rows={5} {...field("closing")} /></Field>
        </div>
      ))}
    </div>
  );
}

export default function PlantDocuments() {
  const { can } = useAuth();
  const toast = useToast();
  const editable = can("admin.update");
  const ro = !editable;

  const { data: plants, loading: listLoading, reload: reloadList } = useResource("/settings/plants");
  const list = useMemo(() => (Array.isArray(plants) ? plants : []), [plants]);
  const [plantId, setPlantId] = useState(null);
  useEffect(() => {
    if (!plantId && list.length) setPlantId(String(list[0].plant._id));
  }, [list, plantId]);

  const { data, loading, reload } = useResource(plantId ? `/settings/plants/${plantId}/profile` : null);
  const [p, setP] = useState(null);
  const [tab, setTab] = useState("identity");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(null);
  const [blankStarted, setBlankStarted] = useState(false);

  useEffect(() => { if (data) setP(fromServer(data.profile)); }, [data]);

  /* Unsaved changes: compared with what the server holds, so typing and undoing is not "changed". */
  const baseline = useMemo(() => (data?.profile ? JSON.stringify(fromServer(data.profile)) : null), [data]);
  const dirty = Boolean(p) && (blankStarted || (baseline != null && JSON.stringify(p) !== baseline));
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const discard = () => { setP(fromServer(data?.profile)); setSaved(null); setError(null); if (blankStarted) setBlankStarted(false); };

  const refreshAll = () => { reload(); reloadList(); };
  const set = (patch) => { setSaved(null); setP((x) => ({ ...x, ...patch })); };
  const setIn = (key, patch) => set({ [key]: { ...p[key], ...patch } });
  const setBank = (i, patch) => set({ bankAccounts: p.bankAccounts.map((b, idx) => (idx === i ? { ...b, ...patch } : b)) });

  const save = async () => {
    setSaving(true); setError(null);
    try {
      const out = unwrap(await api.put(`/settings/plants/${plantId}/profile`, { ...p, quotationContent: contentForSave(p.quotationContent) }));
      const msg = out?.missing?.length ? `Saved. Still needed before documents can print: ${out.missing.join(", ")}.` : "Saved. Documents from this plant use it immediately.";
      setSaved(msg);
      toast.success(`${current?.plant.code || "Plant"} profile saved (v${out?.profile?.version ?? ""}).`);
      setBlankStarted(false);
      refreshAll();
    } catch (err) { setError(errorText(err)); } finally { setSaving(false); }
  };

  const initialise = async () => {
    setSaving(true); setError(null);
    try { await api.post(`/settings/plants/${plantId}/profile/initialise`, {}); setSaved("Started from company defaults — change what differs for this plant, then save."); refreshAll(); }
    catch (err) { setError(errorText(err)); } finally { setSaving(false); }
  };

  const current = list.find((x) => String(x.plant._id) === plantId);

  return (
    <>
      <PageHeader
        eyebrow="Setup"
        title="Plant documents"
        subtitle="Each plant's own header, GSTIN, bank, signatory, logo, signature and stamp. A document prints only its own plant's details."
        actions={editable && (data?.profile || blankStarted) && !["assets", "numbering"].includes(tab) && (
          <button className="btn btn--primary" onClick={save} disabled={saving}><Save size={14} /> {saving ? "Saving…" : "Save plant profile"}</button>
        )}
      />

      {listLoading && !plants && <div className="card"><div className="card__body">Loading plants…</div></div>}
      {plants && !list.length && <div className="dc-note">No plants exist yet. Create them under Setup › Plant setup.</div>}

      {list.length > 0 && (
        <div className="dc-terms">
          <aside className="dc-list">
            {list.map((row) => (
              <button key={row.plant._id} aria-current={String(row.plant._id) === plantId}
                onClick={() => {
                  if (String(row.plant._id) === plantId) return;
                  if (dirty && !window.confirm(`Discard the unsaved changes to ${current?.plant.code || "this plant"}?`)) return;
                  setPlantId(String(row.plant._id)); setSaved(null); setError(null); setBlankStarted(false);
                }}>
                <strong>{row.plant.code} — {row.plant.name}</strong>
                <small>
                  {!row.hasProfile ? "No document profile"
                    : row.complete ? <><CheckCircle2 size={11} style={{ verticalAlign: "-1px", color: "#059669" }} /> Ready · v{row.version}{row.gstin ? ` · ${row.gstin}` : ""}</>
                      : <><AlertTriangle size={11} style={{ verticalAlign: "-1px", color: "#b45309" }} /> Missing {row.missing.length}</>}
                </small>
              </button>
            ))}
          </aside>

          <div className="dc-section">
            {error && <div className="dc-error" role="alert">{error}</div>}
            {saved && <div className="dc-ok">{saved}</div>}

            {loading && !data && <div className="card"><div className="card__body">Loading…</div></div>}

            {data && !data.profile && !blankStarted && (
              <div className="card"><div className="card__body">
                <strong>{current?.plant.code} has no document profile.</strong>
                <div className="dc-step__meta">Documents from this plant will not print until it has one.</div>
                {editable && (
                  <div className="dc-actions" style={{ justifyContent: "flex-start" }}>
                    <button className="btn btn--primary" disabled={saving} onClick={initialise}><CopyPlus size={14} /> Start from company defaults</button>
                    <button className="btn btn--ghost" disabled={saving} onClick={() => { setP(blankProfile()); setTab("identity"); setBlankStarted(true); }}>Start blank</button>
                  </div>
                )}
              </div></div>
            )}

            {(data?.profile || blankStarted) && p && (
              <>
                {data.missing?.length > 0 && <div className="dc-note">Required before this plant's documents can print: {data.missing.join(", ")}.</div>}
                {data.warnings?.length > 0 && (
                  <div className="dc-error" role="note">
                    <strong>Check before printing:</strong>
                    <ul>{data.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
                  </div>
                )}

                <div className="dc-tabs" role="tablist">
                  {TABS.map(({ key, label, icon: Icon }) => (
                    <button key={key} className="dc-tab" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>
                      <Icon size={13} style={{ verticalAlign: "-2px", marginRight: 6 }} />{label}
                    </button>
                  ))}
                </div>

                {tab === "identity" && (
                  <div className="card"><div className="card__body">
                    <div className="dc-grid dc-grid--wide">
                      <Field label="Legal name *" hint="Printed as the header title."><input readOnly={ro} value={p.legalName} onChange={(e) => set({ legalName: e.target.value })} /></Field>
                      <Field label="Trade name"><input readOnly={ro} value={p.tradeName} onChange={(e) => set({ tradeName: e.target.value })} /></Field>
                      <Field label="Tagline"><input readOnly={ro} value={p.tagline} onChange={(e) => set({ tagline: e.target.value })} /></Field>
                    </div>
                    <div className="dc-grid">
                      <Field label="GSTIN *" hint="This plant's registration — differs per state.">
                        <input readOnly={ro} maxLength={15} value={p.gstin}
                          onChange={(e) => {
                            const g = e.target.value.toUpperCase();
                            const code = g.slice(0, 2);
                            set({ gstin: g, address: { ...p.address, ...(GST_STATES[code] ? { stateCode: code, state: GST_STATES[code] } : {}) } });
                          }} />
                      </Field>
                      <Field label="PAN"><input readOnly={ro} maxLength={10} value={p.pan} onChange={(e) => set({ pan: e.target.value.toUpperCase() })} /></Field>
                      <Field label="CIN"><input readOnly={ro} value={p.cin} onChange={(e) => set({ cin: e.target.value.toUpperCase() })} /></Field>
                      <Field label="TAN" hint="Printed where terms say {{plant.tan}}."><input readOnly={ro} maxLength={10} value={p.tan || ""} onChange={(e) => set({ tan: e.target.value.toUpperCase() })} /></Field>
                    </div>
                    <div className="dc-grid dc-grid--wide">
                      <Field label="Address line 1 *"><input readOnly={ro} value={p.address.line1} onChange={(e) => setIn("address", { line1: e.target.value })} /></Field>
                      <Field label="Address line 2"><input readOnly={ro} value={p.address.line2} onChange={(e) => setIn("address", { line2: e.target.value })} /></Field>
                    </div>
                    <div className="dc-grid">
                      <Field label="City *"><input readOnly={ro} value={p.address.city} onChange={(e) => setIn("address", { city: e.target.value })} /></Field>
                      <Field label="State *">
                        <select disabled={ro} value={p.address.stateCode || ""} onChange={(e) => setIn("address", { stateCode: e.target.value, state: GST_STATES[e.target.value] || "" })}>
                          <option value="">Choose…</option>
                          {Object.entries(GST_STATES).map(([c, n]) => <option key={c} value={c}>{c} — {n}</option>)}
                        </select>
                      </Field>
                      <Field label="PIN code *"><input readOnly={ro} maxLength={6} inputMode="numeric" value={p.address.pincode} onChange={(e) => setIn("address", { pincode: e.target.value })} /></Field>
                    </div>
                    <div className="dc-grid">
                      <Field label="Phone"><input readOnly={ro} value={p.phone} onChange={(e) => set({ phone: e.target.value })} /></Field>
                      <Field label="Email"><input readOnly={ro} type="email" value={p.email} onChange={(e) => set({ email: e.target.value })} /></Field>
                      <Field label="Website"><input readOnly={ro} value={p.website} onChange={(e) => set({ website: e.target.value })} /></Field>
                    </div>
                    <div className="dc-grid"><Toggle disabled={ro} checked={p.isActive} onChange={(v) => set({ isActive: v })}>Profile active</Toggle></div>
                  </div></div>
                )}

                {tab === "bank" && (
                  <div className="card"><div className="card__body dc-panel">
                    {p.bankAccounts.length === 0 && <div className="dc-step__meta">No bank account. The default one prints on this plant's invoices.</div>}
                    {p.bankAccounts.map((b, i) => (
                      <div className="dc-bank" key={i}>
                        <div className="dc-step__head">
                          <Toggle disabled={ro} checked={b.isDefault} onChange={() => set({ bankAccounts: p.bankAccounts.map((x, idx) => ({ ...x, isDefault: idx === i })) })}>Default — printed on invoices</Toggle>
                          {editable && <button className="btn btn--ghost btn--sm" onClick={() => set({ bankAccounts: p.bankAccounts.filter((_, idx) => idx !== i) })}><Trash2 size={13} /> Remove</button>}
                        </div>
                        <div className="dc-grid">
                          {[["accountName", "Account name"], ["bankName", "Bank"], ["branch", "Branch"], ["accountNumber", "Account no."], ["ifsc", "IFSC"], ["swift", "SWIFT"]].map(([k, label]) => (
                            <Field key={k} label={label}>
                              <input readOnly={ro} value={b[k] || ""} onChange={(e) => setBank(i, { [k]: ["ifsc", "swift"].includes(k) ? e.target.value.toUpperCase() : e.target.value })} />
                            </Field>
                          ))}
                        </div>
                      </div>
                    ))}
                    {editable && <div><button className="btn btn--ghost btn--sm" onClick={() => set({ bankAccounts: [...p.bankAccounts, { isDefault: p.bankAccounts.length === 0 }] })}><Plus size={13} /> Add bank account</button></div>}
                  </div></div>
                )}

                {tab === "signatory" && (
                  <div className="card"><div className="card__body">
                    <div className="dc-grid dc-grid--wide">
                      <Field label="Authorised signatory *"><input readOnly={ro} value={p.signatoryName} onChange={(e) => set({ signatoryName: e.target.value })} /></Field>
                      <Field label="Designation"><input readOnly={ro} value={p.signatoryDesignation} onChange={(e) => set({ signatoryDesignation: e.target.value })} /></Field>
                    </div>
                    <div className="dc-step__meta" style={{ marginTop: 10 }}>This plant's signature and stamp images are under “Logo, signature, stamp”.</div>
                  </div></div>
                )}

                {tab === "layout" && (
                  <div className="card"><div className="card__body">
                    <div className="dc-grid">
                      <Field label="Header layout">
                        <select disabled={ro} value={p.presentation.headerLayout} onChange={(e) => setIn("presentation", { headerLayout: e.target.value })}>
                          <option value="LOGO_LEFT">Logo left</option><option value="LOGO_RIGHT">Logo right</option><option value="CENTERED">Centred</option>
                        </select>
                      </Field>
                      <Field label="Accent colour"><input type="color" disabled={ro} value={p.presentation.accentColor || "#4338CA"} onChange={(e) => setIn("presentation", { accentColor: e.target.value.toUpperCase() })} /></Field>
                      <Field label="Header note" hint="e.g. ISO 9001:2015 certified"><input readOnly={ro} maxLength={160} value={p.presentation.headerNote || ""} onChange={(e) => setIn("presentation", { headerNote: e.target.value })} /></Field>
                    </div>
                    <div className="dc-grid">
                      {[["showLogo", "Logo"], ["showGstin", "GSTIN"], ["showPan", "PAN"], ["showCin", "CIN"], ["showContact", "Phone / email / web"], ["showPageNumbers", "Page numbers"]].map(([k, label]) => (
                        <Toggle key={k} disabled={ro} checked={p.presentation[k]} onChange={(v) => setIn("presentation", { [k]: v })}>{label}</Toggle>
                      ))}
                    </div>
                    <div className="dc-grid dc-grid--wide">
                      <Field label="Footer text" hint="e.g. Works: Plot 21, Nalagarh · Regd. office …"><input readOnly={ro} maxLength={240} value={p.presentation.footerText || ""} onChange={(e) => setIn("presentation", { footerText: e.target.value })} /></Field>
                      <Field label="Jurisdiction"><input readOnly={ro} maxLength={80} value={p.presentation.jurisdiction || ""} onChange={(e) => setIn("presentation", { jurisdiction: e.target.value })} /></Field>
                    </div>
                    <Field label="Tax invoice copies">
                      <div className="dc-grid">
                        {COPY_OPTIONS.map((c) => (
                          <Toggle key={c} disabled={ro} checked={(p.invoice.copies || []).includes(c)}
                            onChange={(v) => setIn("invoice", { copies: COPY_OPTIONS.filter((x) => (x === c ? v : (p.invoice.copies || []).includes(x))) })}>
                            {c.toLowerCase()}
                          </Toggle>
                        ))}
                      </div>
                    </Field>
                    <div className="dc-grid dc-grid--wide">
                      <Field label="Invoice declaration"><textarea rows={3} readOnly={ro} maxLength={600} value={p.invoice.declaration || ""} onChange={(e) => setIn("invoice", { declaration: e.target.value })} /></Field>
                    </div>
                    <div className="dc-grid">
                      <Toggle disabled={ro} checked={p.invoice.showBank} onChange={(v) => setIn("invoice", { showBank: v })}>Bank details on invoice</Toggle>
                      <Toggle disabled={ro} checked={p.invoice.showSignature} onChange={(v) => setIn("invoice", { showSignature: v })}>Signature and stamp</Toggle>
                      <Toggle disabled={ro} checked={p.invoice.showHsnSummary} onChange={(v) => setIn("invoice", { showHsnSummary: v })}>HSN-wise tax summary</Toggle>
                    </div>
                  </div></div>
                )}

                {tab === "quotation" && (
                  <NarrativeTab qc={p.quotationContent} ro={ro} setQc={(patch) => setIn("quotationContent", patch)} />
                )}

                {editable && dirty && !["assets", "numbering"].includes(tab) && (
                  <div className="dc-savebar" role="region" aria-label="Unsaved changes">
                    <span><strong>Unsaved changes</strong> to {current?.plant.code || "this plant"}'s profile.</span>
                    <div className="dc-savebar__actions">
                      <button className="btn btn--ghost" onClick={discard} disabled={saving}>Discard</button>
                      <button className="btn btn--primary" onClick={save} disabled={saving}><Save size={14} /> {saving ? "Saving…" : "Save plant profile"}</button>
                    </div>
                  </div>
                )}

                {tab === "numbering" && (data?.profile
                  ? <NumberingTab plantId={plantId} editable={editable} />
                  : <div className="dc-note">Save this plant's profile first; numbering is part of it.</div>)}

                {tab === "assets" && (
                  <div className="card"><div className="card__body dc-panel">
                    <AssetCard plantId={plantId} kind="LOGO" title="Plant logo" hint="PNG/JPEG ≤ 1 MB; transparent PNG ~600 px wide prints best."
                      asset={data.assets?.LOGO} disabled={!editable} onChanged={refreshAll} setError={setError} />
                    <AssetCard plantId={plantId} kind="SIGNATURE" title="Authorised signature" hint="PNG with transparent background."
                      asset={data.assets?.SIGNATURE} disabled={!editable} onChanged={refreshAll} setError={setError} />
                    <AssetCard plantId={plantId} kind="STAMP" title="Plant stamp / seal" hint="Printed beside the signature."
                      asset={data.assets?.STAMP} disabled={!editable} onChanged={refreshAll} setError={setError} />
                  </div></div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
