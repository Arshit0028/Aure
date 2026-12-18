import { Fragment, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, Award, CheckCircle2, CircleAlert, Download, Pencil, Plus, ShoppingCart, Trash2, XCircle, Building2, PackagePlus, FileCheck2, ShieldCheck } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post, put, request } from "../../api/client.js";
import { PageHeader, Panel, Skeleton, StatusPill, Modal, Field, TextInput, TextArea, Select, fmtDate, fmtDateTime } from "../../components/primitives.jsx";
import ComparisonApproverNames from "../../components/purchase/ComparisonApproverNames.jsx";
import PoTermsPicker from "../../components/purchase/PoTermsPicker.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import { downloadXlsx } from "../../lib/downloadXlsx.js";
import { STATUS_TONE, STATUS_WORD, computeTotals, awardProblems, quoteOf, withQuote, inr, groupComparisonLines, lotLabel, sheetApproverNames } from "./comparisonShared.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import "../../styles/comparisons.css";

/**
 * One comparison sheet (/purchase/comparisons/:id).
 *
 *   Draft      edit anything — suppliers, terms, lines, rates — create a supplier or an item that is
 *              missing, complete an imported item's HSN / GST; then award a supplier (a reason when
 *              it is not L1) and submit the award
 *   Submitted  the purchase manager approves (another person than the one who submitted) or returns it
 *   Awarded    the supplier is approved for every item at its quoted rate; the purchase order is raised
 *              from here, once
 * The server enforces each step (services/comparisons/comparisons.js); this screen shows what it allows.
 */
const TERMS = [["paymentTerms", "Payment terms"], ["delivery", "Delivery"], ["freight", "Freight"], ["warranty", "Warranty"]];

function CreateSupplierDialog({ v, busy, onClose, onSubmit }) {
  const [f, setF] = useState({ name: v.name, contactPerson: v.contactPerson || "", phone: "", email: "", gstin: "", city: v.location || "", state: "", paymentTerms: v.paymentTerms || "" });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: k === "gstin" ? e.target.value.toUpperCase() : e.target.value }));
  return (
    <Modal open onClose={onClose} title={`Add "${v.name}" to the Supplier master`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || f.name.trim().length < 2} onClick={() => onSubmit(f)}>{busy ? "Saving…" : "Add the supplier"}</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>The supplier gets the next supplier code. A GSTIN already on the master is refused — choose that supplier instead.</p>
      <div className="cmp-grid2">
        <Field label="Name *"><TextInput value={f.name} onChange={set("name")} /></Field>
        <Field label="GSTIN"><TextInput value={f.gstin} onChange={set("gstin")} maxLength={15} /></Field>
        <Field label="Contact person"><TextInput value={f.contactPerson} onChange={set("contactPerson")} /></Field>
        <Field label="Phone"><TextInput value={f.phone} onChange={set("phone")} inputMode="tel" /></Field>
        <Field label="Email"><TextInput type="email" value={f.email} onChange={set("email")} /></Field>
        <Field label="City"><TextInput value={f.city} onChange={set("city")} /></Field>
        <Field label="State" hint="Taken from the GSTIN when it is given"><TextInput value={f.state} onChange={set("state")} /></Field>
      </div>
      <Field label="Payment terms"><TextInput value={f.paymentTerms} onChange={set("paymentTerms")} /></Field>
    </Modal>
  );
}

function CreateItemDialog({ line, reference, busy, onClose, onSubmit }) {
  const uomId = reference.uoms.find((u) => u.code === line.uom)?._id || "";
  const [f, setF] = useState({ name: line.description.slice(0, 200), uom: uomId, materialGroup: "", type: "RAW", tax: "", hsnSac: "", catalogueNo: line.catalogueNo || "", catalogueMake: line.catalogueMake || "" });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  return (
    <Modal open onClose={onClose} title="Add the item to the Item Master"
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || f.name.trim().length < 2 || !f.uom || !f.materialGroup} onClick={() => onSubmit({ ...f, tax: f.tax || undefined, hsnSac: f.hsnSac || undefined })}>{busy ? "Saving…" : "Add the item"}</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>Its code comes from the material group (e.g. RM-ELE-0001). An item with the same name already on the Item Master is refused — choose it instead.</p>
      <Field label="Name *"><TextInput value={f.name} onChange={set("name")} /></Field>
      <div className="cmp-grid2">
        <Field label="Catalogue / part no."><TextInput value={f.catalogueNo} maxLength={120} onChange={set("catalogueNo")} /></Field>
        <Field label="Make / manufacturer"><TextInput value={f.catalogueMake} maxLength={100} onChange={set("catalogueMake")} /></Field>
        <Field label="Unit *"><Select value={f.uom} onChange={set("uom")} options={reference.uoms.map((u) => ({ value: u._id, label: u.code }))} /></Field>
        <Field label="Material group *"><Select value={f.materialGroup} onChange={set("materialGroup")} options={reference.groups.map((g) => ({ value: g._id, label: `${g.code} — ${g.name}` }))} /></Field>
        <Field label="Item type"><select className="select" value={f.type} onChange={set("type")}>{reference.itemTypes.map((t) => <option key={t} value={t}>{t}</option>)}</select></Field>
        <Field label="GST"><Select value={f.tax} onChange={set("tax")} options={reference.taxes.map((t) => ({ value: t._id, label: `${t.code} (${t.rate}%)` }))} placeholder="Later" /></Field>
        <Field label="HSN / SAC"><TextInput value={f.hsnSac} onChange={set("hsnSac")} inputMode="numeric" placeholder="Later" /></Field>
      </div>
    </Modal>
  );
}

function ItemDetailsDialog({ rows, reference, canOverwrite, busy, onClose, onSave }) {
  const [vals, setVals] = useState(() => Object.fromEntries(rows.map((l) => [l._id, { hsnSac: l.itemInfo.hsnSac || "", tax: l.itemInfo.taxId || "" }])));
  const set = (id, k, v) => setVals((x) => ({ ...x, [id]: { ...x[id], [k]: v } }));
  const changed = rows.filter((l) => {
    const v = vals[l._id];
    return (v.hsnSac && v.hsnSac !== (l.itemInfo.hsnSac || "")) || (v.tax && String(v.tax) !== String(l.itemInfo.taxId || ""));
  });
  const bad = changed.filter((l) => vals[l._id].hsnSac && !/^\d{4,8}$/.test(vals[l._id].hsnSac.replace(/\s+/g, "")));
  return (
    <Modal open onClose={onClose} title="Complete the items' details" width={780}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || !changed.length || bad.length > 0} onClick={() => onSave(changed.map((l) => ({ line: l._id, body: Object.fromEntries(Object.entries(vals[l._id]).filter(([k, v]) => v && v !== (k === "tax" ? String(l.itemInfo.taxId || "") : l.itemInfo.hsnSac || ""))) })))}>{busy ? "Saving…" : `Save ${changed.length || ""} item(s)`}</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>The HSN / SAC and GST rate the purchase order and the bill need. Saved on the Item Master and in the comparison's history.{canOverwrite ? "" : " What is already on the Item Master is changed there."}</p>
      <div className="table-wrap">
        <table className="twr-table">
          <thead><tr><th>Item</th><th>HSN / SAC</th><th>GST</th></tr></thead>
          <tbody>{rows.map((l) => (
            <tr key={l._id}>
              <td data-label="Item"><b>{l.itemInfo.sku}</b><div className="twr-small">{l.itemInfo.name}</div></td>
              <td data-label="HSN / SAC"><TextInput value={vals[l._id].hsnSac} onChange={(e) => set(l._id, "hsnSac", e.target.value)} inputMode="numeric" readOnly={Boolean(l.itemInfo.hsnSac) && !canOverwrite} aria-label={`${l.itemInfo.sku} HSN / SAC`} aria-invalid={bad.includes(l) || undefined} /></td>
              <td data-label="GST"><Select value={vals[l._id].tax} onChange={(e) => set(l._id, "tax", e.target.value)} disabled={Boolean(l.itemInfo.taxId) && !canOverwrite} options={reference.taxes.map((t) => ({ value: t._id, label: `${t.code} (${t.rate}%)` }))} aria-label={`${l.itemInfo.sku} GST`} /></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      {bad.length > 0 && <p className="dw-why">HSN / SAC is 4 to 8 digits.</p>}
    </Modal>
  );
}

function AwardDialog({ c, busy, onClose, onSubmit }) {
  const totals = c.totals;
  const [vendor, setVendor] = useState(totals.l1 || c.vendors[0]?.key || "");
  const [reason, setReason] = useState("");
  const [termsChoice, setTermsChoice] = useState({});
  const [checkedScope, setCheckedScope] = useState(false);
  const extras = c.lines.filter(l => quoteOf(l,vendor)?.included);
  const problems = awardProblems(c, vendor);
  const ids = c.lines.filter(l => l.item).map(l => String(l.item?._id ?? l.item));
  const repeated = new Set(ids).size < ids.length;
  const notL1 = totals.l1 && vendor !== totals.l1;
  const ok = (!extras.length || checkedScope) && termsChoice.termsVersion !== undefined && !problems.length && (!notL1 || reason.trim().length >= 10);
  return (
    <Modal open onClose={onClose} title="Award the comparison" width={720}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || !ok} onClick={() => onSubmit({ vendor, confirmedIncluded: checkedScope, reason: reason.trim() || undefined, ...termsChoice })}>{busy ? "Submitting…" : "Submit for approval"}</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>The purchase manager approves the award. Approving it approves the supplier for every item here at its quoted rate; the purchase order is then raised from the comparison.</p>
      <div className="cmp-award" role="radiogroup" aria-label="Supplier to award">
        {c.vendors.map((v) => {
          const t = totals.vendors[v.key];
          const p = awardProblems(c, v.key);
          return (
            <label key={v.key} className={`cmp-award__opt${vendor === v.key ? " is-on" : ""}${p.length ? " has-issue" : ""}`}>
              <input type="radio" name="award" checked={vendor === v.key} onChange={() => {setVendor(v.key); setCheckedScope(false);}} />
              <span className="cmp-award__name">{v.supplierName || v.name} {totals.l1 === v.key && <StatusPill value="L1" tone="ok" />}</span>
              <span className="cmp-award__amt">{inr(t?.basic)} <span className="twr-muted">+ GST = {inr(t?.total)}</span></span>
              {p.length > 0 && <span className="cmp-award__why">{p.slice(0,2).join(" ")}{p.length>2 && ` (+${p.length-2} more)`}</span>}
            </label>
          );
        })}
      </div>
      {extras.length > 0 && <section>
        <strong>Included in the quoted price</strong>
        <ul>{extras.map(l=><li key={l._id}>{l.sno} · {quoteOf(l,vendor).offer} · {l.quantity} {l.uom}</li>)}</ul>
        <label><input type="checkbox" checked={checkedScope} onChange={e=>setCheckedScope(e.target.checked)}/> I verified these accessories are included. Print them on the PO without separate stock or billing lines.</label>
      </section>}
      {repeated && <p className="o2c-muted">Repeated items stay on separate PO lines with their own quantities, rates and lot headings. Check the linked SKU for each distinct model.</p>}
      <PoTermsPicker value={termsChoice} onChange={setTermsChoice} />
      <p className="twr-small twr-muted">The selected clauses are saved with the award and carried into the purchase order.</p>
      {notL1 && (
        <Field label="Why not the lowest (L1) supplier *" hint="At least 10 characters — kept on the award and in the audit log">
          <TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. L1's delivery is 12 weeks against 10 days required; approved make…" />
        </Field>
      )}
    </Modal>
  );
}

function AwardTermsSummary({ selection }) {
  if (!selection) return null;
  return <details className="cmp-award-terms">
    <summary><b>PO terms:</b> {selection.title ? `${selection.title} · ${selection.code} v${selection.version}` : "No template"} (saved at award)</summary>
    {selection.clauses?.length ? <ol>{selection.clauses.map((c, i) => <li key={i}>{c.heading && <strong>{c.heading}{"\n"}</strong>}{c.text}</li>)}</ol> : <p>No template clauses selected.</p>}
  </details>;
}

function ReasonDialog({ title, intro, label, min = 5, confirm, danger, busy, onClose, onSubmit }) {
  const [v, setV] = useState("");
  return (
    <Modal open onClose={onClose} title={title}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className={`btn ${danger ? "btn--danger" : "btn--primary"}`} disabled={busy || v.trim().length < min} onClick={() => onSubmit(v.trim())}>{busy ? "Saving…" : confirm}</button></>}>
      {intro && <p className="o2c-muted" style={{ marginTop: 0 }}>{intro}</p>}
      <Field label={`${label}${min ? " *" : ""}`} hint={min ? `At least ${min} characters` : undefined}><TextArea rows={3} value={v} onChange={(e) => setV(e.target.value)} /></Field>
    </Modal>
  );
}

/** The editable copy of a draft: title, GST, suppliers and terms, lines and rates. */
function toDraft(c) {
  return {
    title: c.title, preparedByName: c.preparedByName || "", approvedByNames: sheetApproverNames(c), gstPct: c.gstPct ?? "", notes: c.notes || "",
    vendors: c.vendors.map((v) => ({ key: v.key, name: v.name, supplier: v.supplier || "", location: v.location || "", contactPerson: v.contactPerson || "", gstPct: v.gstPct ?? "", paymentTerms: v.paymentTerms || "", delivery: v.delivery || "", freight: v.freight || "", warranty: v.warranty || "" })),
    lines: c.lines.map((l) => ({ _id: l._id, sno: l.sno || "", lotHeading: l.lotHeading || "", catalogueNo: l.catalogueNo || "", catalogueMake: l.catalogueMake || "", description: l.description, quantity: l.quantity, uom: l.uom, item: l.item || null, pick: l.item ? { _id: l.item, sku: l.itemSku, name: l.itemName } : null, quotes: (l.quotes || []).map((q) => ({ vendor: q.vendor, offer:q.offer, included:q.included, listPrice: q.listPrice ?? "", rate: q.rate ?? "" })) })),
  };
}

export default function ComparisonDetail() {
  const { id } = useParams();
  const { data: c, loading, error, reload } = useResource(`/procurement/comparisons/${id}`, null, { live: ["PurchaseComparison"] });
  const { data: reference } = useResource("/procurement/comparisons/reference", null, { quiet: true });
  const [dlg, setDlg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(null);
  const [lotTitle, setLotTitle] = useState("");
  /* Where the goods land. The order needs it to know which plant buys — and so which GST applies —
     when the plant cannot be told from anything else. It never prints on the supplier's copy. */
  const { data: stores } = useResource("/masters/warehouses", { limit: 100 }, { quiet: true });
  const storeList = (stores?.data || stores || []).filter((w) => w?._id);
  const [termsChoice, setTermsChoice] = useState({});
  const [store, setStore] = useState("");

  const run = async (fn) => { setBusy(true); try { await fn(); setDlg(null); await reload(); return true; } catch { return false; } finally { setBusy(false); } };
  const view = draft || c;
  const totals = useMemo(() => (view ? computeTotals(view) : null), [view]);

  if (loading && !c) return <Skeleton height={420} />;
  if (error && !c) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The comparison could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>;
  if (!c) return null;

  const base = `/procurement/comparisons/${id}`;
  const editing = Boolean(draft);
  const setV = (key, p) => setDraft((d) => ({ ...d, vendors: d.vendors.map((v) => (v.key === key ? { ...v, ...p } : v)) }));
  const setL = (i, fn) => setDraft((d) => ({ ...d, lines: d.lines.map((l, j) => (j === i ? fn(l) : l)) }));
  const addLine = (heading = "") => setDraft((d) => ({ ...d, lines: [...d.lines, { sno: String(d.lines.length + 1), lotHeading: heading, description: "", quantity: 1, uom: "NOS", item: null, pick: null, quotes: [] }] }));
  const addVendor = () => setDraft((d) => {
    let n = d.vendors.length + 1; while (d.vendors.some((v) => v.key === `V${n}`)) n += 1;
    return { ...d, vendors: [...d.vendors, { key: `V${n}`, name: "", supplier: "", location: "", contactPerson: "", gstPct: "", paymentTerms: "", delivery: "", freight: "", warranty: "" }] };
  });
  const save = () => run(async () => {
    const body = {
      title: draft.title, preparedByName: draft.preparedByName, approvedByNames: draft.approvedByNames.filter(x => x.trim()), gstPct: draft.gstPct === "" ? null : Number(draft.gstPct), notes: draft.notes,
      vendors: draft.vendors.map((v) => ({ ...v, supplier: v.supplier || undefined, name: v.name || reference?.suppliers.find((x) => String(x._id) === String(v.supplier))?.name })),
      lines: draft.lines.map(({ pick, ...l }) => ({ ...l, item: l.item || undefined, quotes: l.quotes.filter((q) => q.rate !== "" && q.rate != null) })),
    };
    await put(base, body, { notify: "Comparison saved" });
    setDraft(null);
  });

  const missingSup = c.vendors.filter((v) => !v.supplier);
  /* A purchase order needs the supplier's GST state (from its GSTIN or state code) — said before the click. */
  const noGstState = c.vendors.filter((v) => v.supplierInfo && !v.supplierInfo.stateCode);
  const awardedNoState = c.award?.vendor && noGstState.find((v) => v.key === c.award.vendor);
  const missingItem = c.lines.filter((l) => !l.item);
  const needDetails = c.lines.filter((l) => l.itemInfo?.needsDetails);
  const completable = needDetails.filter((l) => l.itemInfo.canComplete);
  const l1 = c.vendors.find((v) => v.key === c.totals.l1);
  const awarded = c.vendors.find((v) => v.key === c.award?.vendor);
  const supOptions = (reference?.suppliers || []).map((x) => ({ value: x._id, label: `${x.name} (${x.code})` }));

  const lotGroups = groupComparisonLines(view.lines);
  const hasLots = lotGroups.some(g => g.heading);
  const displayGroups = editing ? [{ heading: "", rows: view.lines.map((line, index) => ({ line, index })) }] : lotGroups;
  const lockedTerms = c.award?.termsSelection;

  return (
    <>
      <PageHeader eyebrow={<Link to="/purchase/comparisons" className="dsk-back"><ArrowLeft size={13} /> Comparison sheets</Link>}
        title={<>{c.number} <StatusPill value={STATUS_WORD[c.status]} tone={STATUS_TONE[c.status]} /></>}
        subtitle={`${c.title}${c.sheetDate ? ` · sheet dated ${fmtDate(c.sheetDate)}` : ""}${c.source?.fileName ? ` · from ${c.source.fileName}, sheet "${c.source.sheetName}"` : ""}`}
        actions={<div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {c.source?.file && <button className="btn btn--ghost" onClick={() => downloadXlsx(`${base}/source`, c.source.fileName || `${c.number}.xlsx`)}><Download size={14} aria-hidden="true" /> Original sheet</button>}
          {c.can.edit && !editing && <button className="btn" onClick={() => { setLotTitle(""); setDraft(toDraft(c)); }}><Pencil size={14} aria-hidden="true" /> Edit</button>}
          {c.can.cancel && !editing && <button className="btn btn--ghost" onClick={() => setDlg({ k: "cancel" })}><XCircle size={14} aria-hidden="true" /> Cancel</button>}
        </div>} />

      {/* Where the award stands, and the one next step */}
      <div className={`cmp-banner cmp-banner--${c.status.toLowerCase()}`} role="status">
        {c.status === "DRAFT" && (
          <>
            <div><b>{c.award?.decision === "REJECTED" ? `Award returned by ${c.award.decidedByName}: “${c.award.decisionNote}”` : "Draft — edit it until it is right, then award a supplier."}</b>
              <div className="twr-small">{l1 ? <>Lowest on every line (L1): <b>{l1.supplierName || l1.name}</b> at {inr(c.totals.vendors[l1.key].basic)} + GST.</> : "No supplier quoted every line — an award needs a rate on every line."}</div></div>
            {c.can.submit && !editing && <button className="btn btn--primary" onClick={() => setDlg({ k: "award" })}><Award size={15} aria-hidden="true" /> Award a supplier…</button>}
          </>
        )}
        {c.status === "SUBMITTED" && (
          <>
            <div><b>Award to {c.award.supplierName} at {inr(c.award.basic)} + GST awaits approval.</b>
              <div className="twr-small">Submitted by {c.award.submittedByName} {fmtDateTime(c.award.submittedAt)}{c.award.reason ? ` — not L1: “${c.award.reason}”` : " — L1"}.{c.can.selfApprovalBlocked ? " You submitted it, so another approver decides." : ""}</div></div>
            {c.can.decide && <div className="row" style={{ gap: 8 }}>
              <button className="btn btn--ghost" disabled={busy} onClick={() => setDlg({ k: "return" })}>Return</button>
              <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "approve" })}><CheckCircle2 size={15} aria-hidden="true" /> Approve the award</button>
            </div>}
          </>
        )}
        {c.status === "AWARDED" && (
          <>
            <div><b>Awarded to {c.award.supplierName} — approved for {c.lines.length} item(s) at the quoted rates.</b>
              <div className="twr-small">Approved by {c.award.decidedByName} {fmtDateTime(c.award.decidedAt)}{c.purchaseOrderNumber ? ` · purchase order ${c.purchaseOrderNumber}` : ""}.</div></div>
            {c.purchaseOrder ? <Link className="btn" to={`/purchase/orders/${c.purchaseOrder}`}><ShoppingCart size={15} aria-hidden="true" /> {c.purchaseOrderNumber}</Link>
              : c.can.purchaseOrder && (
                <div className="cmp-raise">
                  {!lockedTerms && <PoTermsPicker value={termsChoice} onChange={setTermsChoice} />}
                  <label className="cmp-raise__store">
                    <span>Deliver into</span>
                    <Select
                      value={store}
                      onChange={(e) => setStore(e.target.value)}
                      aria-label="The store the goods are delivered into"
                      placeholder="This plant's own store"
                      options={storeList.map((w) => ({ value: w._id, label: `${w.name}${w.code ? ` (${w.code})` : ""}` }))}
                    />
                  </label>
                  <button className="btn btn--primary" disabled={busy || Boolean(awardedNoState) || (!lockedTerms && termsChoice.termsVersion === undefined)} title={awardedNoState ? `Add ${awardedNoState.supplierName}'s GSTIN or state on the Supplier master first` : undefined} onClick={() => run(async () => { const { data } = await post(`${base}/purchase-order`, { ...(lockedTerms ? {} : termsChoice), warehouse: store || undefined }, { notify: "Purchase order raised" }); return data; })}><ShoppingCart size={15} aria-hidden="true" /> Raise the purchase order</button>
                </div>
              )}
          </>
        )}
        {c.status === "CANCELLED" && <div><b>Cancelled.</b> <span className="twr-small">{c.cancelReason}</span></div>}
      </div>

      {!editing && ["SUBMITTED", "AWARDED"].includes(c.status) && <AwardTermsSummary selection={lockedTerms} />}

      {/* The quoting suppliers are approved for their items on import (round 66); one imported before, here. */}
      {c.status !== "CANCELLED" && (c.supplierApprovals?.quoted > 0) && (
        c.supplierApprovals.unapproved > 0 ? (
          <div className="cmp-todo">
            <div><ShieldCheck size={14} aria-hidden="true" /><span>{c.supplierApprovals.unapproved} of {c.supplierApprovals.quoted} quoted item–supplier pair(s) are not yet approved suppliers on the Item Master.</span>
              {c.can.approveSuppliers && <button className="btn btn--sm btn--primary" disabled={busy} onClick={() => run(() => post(`${base}/approve-suppliers`, {}, { notify: "Quoting suppliers approved for their items" }))}>Approve the quoting suppliers</button>}</div>
          </div>
        ) : (
          <p className="cmp-approved"><ShieldCheck size={14} aria-hidden="true" /> Every supplier that quoted is an approved supplier of the items it quoted ({c.supplierApprovals.quoted} item–supplier pair(s) on the Item Master).</p>
        )
      )}

      {/* What still needs doing before an award */}
      {c.status !== "CANCELLED" && !c.purchaseOrder && (missingSup.length > 0 || missingItem.length > 0 || needDetails.length > 0 || noGstState.length > 0) && (
        <div className="cmp-todo">
          {missingSup.length > 0 && <div><Building2 size={14} aria-hidden="true" /><span>{missingSup.length} supplier(s) not on the Supplier master: {missingSup.map((v) => v.name).join(", ")} — add each from its column.</span></div>}
          {missingItem.length > 0 && <div><PackagePlus size={14} aria-hidden="true" /><span>{missingItem.length} line(s) without an Item Master item — add or choose each.</span></div>}
          {noGstState.length > 0 && <div><Building2 size={14} aria-hidden="true" /><span>No GSTIN / state on the Supplier master for {noGstState.map((v, i) => <Fragment key={v.key}>{i ? ", " : ""}<Link to={`/purchase/suppliers/${v.supplier}`}>{v.supplierName || v.name}</Link></Fragment>)} — the purchase order needs it for GST.</span></div>}
          {needDetails.length > 0 && <div><FileCheck2 size={14} aria-hidden="true" /><span>{needDetails.length} item(s) need HSN / SAC or GST{completable.length ? "" : " — complete them on the Item Master"}.</span>
            {completable.length > 0 && reference && <button className="btn btn--sm" onClick={() => setDlg({ k: "details" })}>Complete {completable.length} item(s)</button>}</div>}
        </div>
      )}

      <Panel title={editing ? "Editing the comparison" : "Comparison"} actions={editing ? <div className="row" style={{ gap: 8 }}>
        <button className="btn btn--ghost" disabled={busy} onClick={() => setDraft(null)}>Discard</button>
        <button className="btn btn--primary" disabled={busy || draft.vendors.some((v) => !v.name.trim() && !v.supplier) || draft.lines.some((l) => l.description.trim().length < 2 || !(Number(l.quantity) > 0))} title="Each supplier needs a name or a master record; each line a description and a quantity" onClick={save}>{busy ? "Saving…" : "Save changes"}</button>
      </div> : null}>
        {editing && (
          <div className="cmp-grid4" style={{ marginBottom: 10 }}>
            <Field label="Title"><TextInput value={draft.title} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} /></Field>
            <Field label="GST %"><TextInput numeric type="number" min="0" max="100" step="0.01" value={draft.gstPct} onChange={(e) => setDraft((d) => ({ ...d, gstPct: e.target.value }))} /></Field>
            <Field label="Prepared by"><TextInput value={draft.preparedByName} onChange={e => setDraft(d => ({ ...d, preparedByName: e.target.value }))} /></Field>
            <Field label="Notes"><TextInput value={draft.notes} onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))} /></Field>
          </div>
        )}
        {editing && <div className="cmp-lot-editor">
          <Field label="New lot heading"><TextInput maxLength={160} value={lotTitle} onChange={e => setLotTitle(e.target.value)} placeholder="e.g. Lot 1 — Switchgear" /></Field>
          <button type="button" className="btn" disabled={!lotLabel(lotTitle)} onClick={() => { addLine(lotLabel(lotTitle)); setLotTitle(""); }}><Plus size={14} /> Add lot and line</button>
          <span className="twr-small twr-muted">Assign existing lines to a lot using the heading field. Blank means ungrouped.</span>
          <datalist id="comparison-lot-options">{lotGroups.filter(g => g.heading).map(g => <option key={g.heading} value={g.heading} />)}</datalist>
        </div>}
        <p className="cmp-swipe twr-small twr-muted">Swipe sideways for each supplier's rates and totals.</p>
        <div className="table-wrap cmp-matrix-wrap">
          <table className="cmp-matrix">
            <thead>
              <tr>
                <th rowSpan={2}>#</th><th rowSpan={2}>Description / item</th><th rowSpan={2} className="num">Qty</th>
                {view.vendors.map((v) => (
                  <th key={v.key} colSpan={2} className={`cmp-vh${totals.l1 === v.key ? " is-l1" : ""}${c.award?.vendor === v.key ? " is-award" : ""}`}>
                    {editing ? (
                      <div className="cmp-mini cmp-mini--col">
                        <TextInput value={v.name} onChange={(e) => setV(v.key, { name: e.target.value })} placeholder="Name on the sheet" aria-label="Supplier name" />
                        <Select value={v.supplier} onChange={(e) => setV(v.key, { supplier: e.target.value })} options={supOptions} placeholder="Not on the master" aria-label={`${v.name}: supplier master`} />
                        {view.vendors.length > 1 && <button type="button" className="btn btn--sm btn--ghost" onClick={() => setDraft((d) => ({ ...d, vendors: d.vendors.filter((x) => x.key !== v.key), lines: d.lines.map((l) => ({ ...l, quotes: l.quotes.filter((q) => q.vendor !== v.key) })) }))}><Trash2 size={12} aria-hidden="true" /> Remove column</button>}
                      </div>
                    ) : (
                      <>
                        <span className="cmp-vh__name">{v.supplierName || v.name}</span>
                        {totals.l1 === v.key && <StatusPill value="L1" tone="ok" />}
                        {c.award?.vendor === v.key && <StatusPill value={c.status === "AWARDED" ? "Awarded" : "Proposed"} tone="signal" />}
                        <div className="twr-small twr-muted">{v.supplierCode ? `${v.supplierCode}${v.supplierCreated ? " · added from this sheet" : ""}` : "not on the Supplier master"}</div>
                        {!v.supplier && c.can.edit && <button className="btn btn--sm" onClick={() => setDlg({ k: "supplier", v })}><Plus size={12} aria-hidden="true" /> Add to master</button>}
                      </>
                    )}
                  </th>
                ))}
                {editing && <th rowSpan={2}><button type="button" className="btn btn--sm" onClick={addVendor}><Plus size={12} aria-hidden="true" /> Supplier</button></th>}
              </tr>
              <tr>{view.vendors.flatMap((v) => [<th key={`${v.key}r`} className="num cmp-sub">Rate</th>, <th key={`${v.key}a`} className="num cmp-sub">Amount</th>])}</tr>
            </thead>
            <tbody>
              {displayGroups.map((group, gi) => <Fragment key={gi}>
                {!editing && hasLots && <tr className="cmp-lot-heading"><th colSpan={3 + view.vendors.length * 2}>{group.heading || "Ungrouped items"}</th></tr>}
                {group.rows.map(({ line: l, index: i }) => (
                <tr key={l._id || `n${i}`}>
                  <td data-label="#">{editing ? <TextInput className="input cmp-sno" value={l.sno} onChange={(e) => setL(i, (x) => ({ ...x, sno: e.target.value }))} aria-label="S.No" /> : l.sno || i + 1}</td>
                  <td data-label="Description / item" className="cmp-desc-cell">
                    {editing ? (
                      <div className="cmp-mini cmp-mini--col">
                        <TextInput list="comparison-lot-options" maxLength={160} value={l.lotHeading || ""} onChange={e => setL(i, x => ({ ...x, lotHeading: e.target.value }))} placeholder="Lot heading (optional)" aria-label={`Line ${i + 1} lot heading`} />
                        <textarea className="textarea cmp-desc" rows={2} value={l.description} onChange={(e) => setL(i, (x) => ({ ...x, description: e.target.value }))} aria-label={`Line ${i + 1} description`} />
                        <TextInput maxLength={120} value={l.catalogueNo || ""} onChange={e => setL(i, x => ({ ...x, catalogueNo: e.target.value }))} placeholder="Catalogue / part no." aria-label={`Line ${i + 1} catalogue number`} />
                        <TextInput maxLength={100} value={l.catalogueMake || ""} onChange={e => setL(i, x => ({ ...x, catalogueMake: e.target.value }))} placeholder="Make / manufacturer (optional)" aria-label={`Line ${i + 1} catalogue make`} />
                        <ItemPicker value={l.pick} onChange={(it) => setL(i, (x) => ({ ...x, pick: it ? { _id: it._id, sku: it.sku, name: it.name } : null, item: it?._id || null }))} placeholder="Item Master item…" />
                        <button type="button" className="btn btn--sm btn--ghost" onClick={() => setDraft((d) => ({ ...d, lines: d.lines.filter((_, j) => j !== i) }))}><Trash2 size={12} aria-hidden="true" /> Remove line</button>
                      </div>
                    ) : (
                      <>
                        <div>{l.description}</div>
                        {(l.catalogueNo || l.catalogueMake || l.itemInfo?.catalogueNo || l.itemInfo?.catalogueMake) && <div className="twr-small twr-muted">{[l.catalogueNo || l.itemInfo?.catalogueNo ? `Cat. no. ${l.catalogueNo || l.itemInfo.catalogueNo}` : "", l.catalogueMake || l.itemInfo?.catalogueMake].filter(Boolean).join(" · ")}</div>}
                        {l.itemInfo ? (
                          <div className="twr-small"><b>{l.itemInfo.sku}</b>{l.itemCreated ? " · added from this sheet" : ""}{l.itemInfo.needsDetails ? <span className="cmp-diff"> · needs {[!l.itemInfo.hsnSac && "HSN", !l.itemInfo.tax && "GST"].filter(Boolean).join(" & ")}</span> : <span className="twr-muted"> · HSN {l.itemInfo.hsnSac} · {l.itemInfo.tax}</span>}</div>
                        ) : (
                          <div className="twr-small cmp-diff">No Item Master item {c.can.edit && reference && <button className="btn btn--sm" onClick={() => setDlg({ k: "item", line: l })}><Plus size={12} aria-hidden="true" /> Add item</button>}</div>
                        )}
                      </>
                    )}
                  </td>
                  <td data-label="Qty" className="num">{editing ? <div className="cmp-mini"><TextInput numeric type="number" min="0" step="any" className="input num-input cmp-num" value={l.quantity} onChange={(e) => setL(i, (x) => ({ ...x, quantity: e.target.value }))} aria-label="Quantity" /><TextInput className="input cmp-uom" value={l.uom} onChange={(e) => setL(i, (x) => ({ ...x, uom: e.target.value.toUpperCase() }))} aria-label="UOM" /></div> : <>{Number(l.quantity).toLocaleString("en-IN")} {l.uom}</>}</td>
                  {view.vendors.map((v) => {
                    const q = quoteOf(l, v.key);
                    const best = totals.lineL1[i] === v.key;
                    return [
                      <td key={`${v.key}r`} data-label={`${v.name} rate`} className={`num${best ? " cmp-l1" : ""}`}>
                        {editing ? <TextInput maxLength={260} value={q?.offer ?? ""} placeholder="Model / catalogue" aria-label={`${v.name} PO specification, line ${i + 1}`} onChange={e=>setL(i,x=>withQuote(x,v.key,"offer",e.target.value))}/> : q?.offer && <div className="twr-small">{q.offer}</div>}
                        {editing ? <TextInput numeric type="number" min="0" step="any" className="input num-input cmp-num" value={q?.rate ?? ""} onChange={(e) => setL(i, (x) => withQuote(x, v.key, "rate", e.target.value))} aria-label={`${v.name} rate, line ${i + 1}`} />
                          : <>{q?.included ? "Included" : q?.rate != null && q.rate !== "" ? inr(q.rate) : <span className="twr-muted">—</span>}{q?.listPrice != null && q.listPrice !== "" && <div className="twr-small twr-muted">LP {inr(q.listPrice)}</div>}</>}
                      </td>,
                      <td key={`${v.key}a`} data-label={`${v.name} amount`} className={`num${best ? " cmp-l1" : ""}`}>{q?.rate != null && q.rate !== "" ? inr(Math.round(Number(q.rate) * Number(l.quantity || 0) * 100) / 100) : ""}</td>,
                    ];
                  })}
                  {editing && <td />}
                </tr>
                ))}
                {!editing && hasLots && <tr className="cmp-lot-subtotal"><th colSpan={3}>{group.heading || "Ungrouped"} subtotal</th>{view.vendors.map(v => <td key={v.key} colSpan={2} className="num">{inr(computeTotals({ vendors: [v], lines: group.rows.map(r => r.line), gstPct: view.gstPct }).vendors[v.key].basic)}</td>)}</tr>}
              </Fragment>)}
              {editing && <tr><td colSpan={3 + view.vendors.length * 2 + 1}><button type="button" className="btn btn--sm" onClick={() => addLine()}><Plus size={12} aria-hidden="true" /> Add a line</button></td></tr>}
            </tbody>
            <tfoot>
              <tr><th colSpan={3}>Total of basic price</th>{view.vendors.map((v) => <td key={v.key} colSpan={2} className={`num${totals.l1 === v.key ? " cmp-l1" : ""}`}><b>{inr(totals.vendors[v.key]?.basic)}</b>{!totals.vendors[v.key]?.complete && <div className="twr-small twr-muted">{totals.vendors[v.key]?.quotedLines}/{view.lines.length} lines quoted</div>}</td>)}{editing && <td />}</tr>
              <tr><th colSpan={3}>GST</th>{view.vendors.map((v) => <td key={v.key} colSpan={2} className="num">{editing ? <TextInput numeric type="number" min="0" max="100" step="0.01" className="input num-input cmp-num" value={v.gstPct} onChange={(e) => setV(v.key, { gstPct: e.target.value })} placeholder={`${draft.gstPct || 0}%`} aria-label={`${v.name} GST %`} /> : <>{totals.vendors[v.key]?.gstPct}% · {inr(totals.vendors[v.key]?.gst)}</>}</td>)}{editing && <td />}</tr>
              <tr><th colSpan={3}>Total amount with tax</th>{view.vendors.map((v) => <td key={v.key} colSpan={2} className="num"><b>{inr(totals.vendors[v.key]?.total)}</b></td>)}{editing && <td />}</tr>
              {TERMS.map(([k, label]) => (
                <tr key={k}><th colSpan={3}>{label}</th>{view.vendors.map((v) => <td key={v.key} colSpan={2}>{editing ? <TextInput value={v[k]} onChange={(e) => setV(v.key, { [k]: e.target.value })} aria-label={`${v.name} ${label}`} /> : v[k] || "—"}</td>)}{editing && <td />}</tr>
              ))}
            </tfoot>
          </table>
        </div>
        {editing ? <ComparisonApproverNames value={draft.approvedByNames} onChange={names => setDraft(d => ({ ...d, approvedByNames: names }))} /> : (c.preparedByName || sheetApproverNames(c).length > 0) && <p className="twr-small twr-muted">On the sheet — prepared by {c.preparedByName || "—"}; recorded approver names: {sheetApproverNames(c).join(", ") || "—"}.</p>}
      </Panel>

      <Panel title="History">
        <ol className="twr-history">{[...(c.history || [])].reverse().map((h, i) => <li key={i}><b>{String(h.action).toLowerCase().replace(/_/g, " ")}</b>{h.note ? ` — ${h.note}` : ""}<div className="twr-muted twr-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></li>)}</ol>
      </Panel>

      {dlg?.k === "supplier" && <CreateSupplierDialog v={dlg.v} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => run(() => post(`${base}/vendors/${dlg.v.key}/supplier`, b, { notify: "Supplier added to the master" }))} />}
      {dlg?.k === "item" && reference && <CreateItemDialog line={dlg.line} reference={reference} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => run(() => post(`${base}/lines/${dlg.line._id}/item`, b, { notify: "Item added to the Item Master" }))} />}
      {dlg?.k === "details" && reference && <ItemDetailsDialog rows={completable} reference={reference} canOverwrite={c.can.overwriteItems} busy={busy} onClose={() => setDlg(null)}
        onSave={(list) => run(async () => { for (const x of list) await request("patch", `${base}/lines/${x.line}/item-details`, x.body, { silent: true }); })} />}
      {dlg?.k === "award" && <AwardDialog c={c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => run(() => post(`${base}/award`, b, { notify: "Award submitted for approval" }))} />}
      {dlg?.k === "approve" && <ReasonDialog title={`Approve the award to ${c.award.supplierName}`} intro={`${c.award.supplierName} becomes an approved supplier for the ${c.lines.length} item(s) at the quoted rates (${inr(c.award.basic)} + GST).`} label="Note (optional)" min={0} confirm="Approve" busy={busy} onClose={() => setDlg(null)} onSubmit={(note) => run(() => post(`${base}/decision`, { decision: "APPROVE", note: note || undefined }, { notify: "Award approved" }))} />}
      {dlg?.k === "return" && <ReasonDialog title="Return the award" intro="It goes back to a draft the buyer can change and submit again." label="Why" confirm="Return it" danger busy={busy} onClose={() => setDlg(null)} onSubmit={(note) => run(() => post(`${base}/decision`, { decision: "REJECT", note }, { notify: "Award returned" }))} />}
      {dlg?.k === "cancel" && <ReasonDialog title={`Cancel ${c.number}`} intro="A cancelled comparison stays on record; its sheet can be imported again." label="Why" confirm="Cancel the comparison" danger busy={busy} onClose={() => setDlg(null)} onSubmit={(reason) => run(() => post(`${base}/cancel`, { reason }, { notify: "Comparison cancelled" }))} />}
    </>
  );
}


