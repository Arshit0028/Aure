import { useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, CheckCircle2, CircleAlert, FileSpreadsheet, Sparkles, Upload, Building2, Package } from "lucide-react";
import { get, post } from "../../api/client.js";
import { PageHeader, Panel, Field, TextInput, Select, StatusPill, fmtDate } from "../../components/primitives.jsx";
import ComparisonApproverNames from "../../components/purchase/ComparisonApproverNames.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import { computeTotals, withQuote, quoteOf, isZeroRate, inr, groupComparisonLines, sheetApproverNames } from "./comparisonShared.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import "../../styles/comparisons.css";

/**
 * Upload a comparison sheet (/purchase/comparisons/import).
 *
 *   1  the buyer chooses the workbook; the server reads every sheet (POST …/import/preview) and
 *      matches each supplier and item to the masters — nothing is written yet
 *   2  per sheet: keep it or not; each supplier is an existing one, a new one (details entered here)
 *      or left out; each line is an existing item, a new Item Master item, or left out; rates,
 *      quantities and terms can be corrected before importing
 *   3  import (POST …/import): the new suppliers and items are created once each, in one go, and each
 *      sheet becomes a draft comparison, editable until the award is approved
 */
const ACTION = { EXISTING: "On the master", NEW: "Add new", SKIP: "Leave out" };

function prepare(preview) {
  const tax18 = (pct) => preview.reference.taxes.find((t) => Number(t.rate) === Number(pct) && t.type !== "NONE")?._id || "";
  return preview.sheets.map((s) => ({
    ...s,
    approvedByNames: sheetApproverNames(s),
    include: !s.alreadyImported,
    open: true,
    defaults: { materialGroup: "", type: "RAW", tax: tax18(s.gstPct), hsnSac: "" },
    vendors: s.vendors.map((v) => ({ ...v, newSupplier: { ...v.newSupplier } })),
    lines: s.lines.map((l) => ({
      ...l,
      pick: l.match || null,
      sourceCatalogueNo: l.catalogueNo || "",
      sourceCatalogueMake: l.catalogueMake || "",
      hsnCheck: l.hsnCheck || null,
      saveHsn: Boolean(l.saveHsn),
      hsnSac: l.hsnSac || l.hsnCheck?.suggestedHsn || "",
      newItem: { ...l.newItem, materialGroup: "", hsnSac: l.newItem?.hsnSac || "" },
    })),
  }));
}

/** What still stops a sheet from importing, in words (the server checks the same). */
const keyOfCatalogue = v => String(v || "").trim().toUpperCase();
const catalogueChanged = l => keyOfCatalogue(l.catalogueNo) !== keyOfCatalogue(l.sourceCatalogueNo) || keyOfCatalogue(l.catalogueMake) !== keyOfCatalogue(l.sourceCatalogueMake);
const pickConflict = l => ["catalogueNo", "catalogueMake"].some(f => l[f] && l.pick?.[f] && keyOfCatalogue(l[f]) !== keyOfCatalogue(l.pick[f]));
const needsCatalogueReview = l => Boolean(l.catalogueReview || catalogueChanged(l));
const canFillCatalogue = l => l.pick && !pickConflict(l) && ["catalogueNo", "catalogueMake"].some(f => l[f] && !l.pick[f]);
function problemsOf(s) {
  if (!s.include) return [];
  const out = [];
  const vendors = s.vendors.filter((v) => v.action !== "SKIP");
  if (!vendors.length) out.push("Keep at least one supplier.");
  for (const v of vendors) {
    if (v.action === "EXISTING" && !v.supplier) out.push(`Choose "${v.name}" from the Supplier master, or add it as new.`);
    if (v.action === "NEW" && String(v.newSupplier?.name || "").trim().length < 2) out.push(`Give the new supplier for "${v.name}" a name.`);
  }
  const lines = s.lines.filter((l) => l.action !== "SKIP");
  if (!lines.length) out.push("Keep at least one line.");
  for (const l of lines) {
    const w = `Line ${l.sno || ""} "${String(l.description).slice(0, 30)}"`;
    if (needsCatalogueReview(l) && !l.catalogueReviewed) out.push(`${w}: verify catalogue fields against the original sheet.`);
    if (l.action === "EXISTING" && pickConflict(l)) out.push(`${w}: catalogue number or make conflicts with the selected item.`);
    if (!(Number(l.quantity) > 0)) out.push(`${w}: give the quantity.`);
    if (l.action === "EXISTING" && !l.item) out.push(`${w}: choose the Item Master item, or add it as new.`);
    if (l.action === "NEW") {
      if (!l.newItem.uom) out.push(`${w}: choose the unit of the new item.`);
      if (!l.newItem.materialGroup && !s.defaults.materialGroup) out.push(`${w}: choose the material group (or a default for the sheet).`);
    }
  }
  return out;
}

function SupplierCell({ v, suppliers, onChange }) {
  const listed = useMemo(() => {
    const first = new Set((v.suggestions || []).map((x) => String(x._id)));
    return [...(v.suggestions || []).map((x) => ({ value: x._id, label: `${x.name} (${x.code}) — ${x.score}% match` })), ...suppliers.filter((x) => !first.has(String(x._id))).map((x) => ({ value: x._id, label: `${x.name} (${x.code})${x.city ? ` · ${x.city}` : ""}` }))];
  }, [v.suggestions, suppliers]);
  const ns = v.newSupplier || {};
  const setNs = (patch) => onChange({ newSupplier: { ...ns, ...patch } });
  return (
    <div className="cmp-cell">
      <div className="cmp-seg" role="radiogroup" aria-label={`${v.name}: supplier`}>
        {Object.entries(ACTION).map(([k, label]) => (
          <label key={k} className={v.action === k ? "is-on" : ""}><input type="radio" name={`sup-${v.key}`} checked={v.action === k} onChange={() => onChange({ action: k })} /> {label}</label>
        ))}
      </div>
      {v.action === "EXISTING" && (
        <>
          <Select value={v.supplier || ""} onChange={(e) => onChange({ supplier: e.target.value || null })} options={listed} placeholder="Choose the supplier…" aria-label={`Supplier master record for ${v.name}`} />
          {v.match && String(v.match._id) === String(v.supplier) && <span className="twr-small cmp-ok"><CheckCircle2 size={12} aria-hidden="true" /> Found on the master{v.match.how === "EXACT" ? "" : " (close match — check it)"}</span>}
        </>
      )}
      {v.action === "NEW" && (
        <div className="cmp-mini">
          <TextInput value={ns.name || ""} onChange={(e) => setNs({ name: e.target.value })} placeholder="Supplier name *" aria-label="New supplier name" />
          <TextInput value={ns.contactPerson || ""} onChange={(e) => setNs({ contactPerson: e.target.value })} placeholder="Contact person" aria-label="Contact person" />
          <TextInput value={ns.phone || ""} onChange={(e) => setNs({ phone: e.target.value })} placeholder="Phone" aria-label="Phone" inputMode="tel" />
          <TextInput value={ns.email || ""} onChange={(e) => setNs({ email: e.target.value })} placeholder="Email" aria-label="Email" type="email" />
          <TextInput value={ns.gstin || ""} onChange={(e) => setNs({ gstin: e.target.value.toUpperCase() })} placeholder="GSTIN" aria-label="GSTIN" maxLength={15} />
          <TextInput value={ns.city || ""} onChange={(e) => setNs({ city: e.target.value })} placeholder="City" aria-label="City" />
          <TextInput value={ns.state || ""} onChange={(e) => setNs({ state: e.target.value })} placeholder="State (or from GSTIN)" aria-label="State" />
        </div>
      )}
    </div>
  );
}

function SheetCard({ s, idx, reference, suppliers, update }) {
  const set = (patch) => update(idx, (x) => ({ ...x, ...patch }));
  const setV = (key, patch) => update(idx, (x) => ({ ...x, vendors: x.vendors.map((v) => (v.key === key ? { ...v, ...patch } : v)) }));
  const setL = (i, fn) => update(idx, (x) => ({ ...x, lines: x.lines.map((l, j) => (j === i ? fn(l) : l)) }));
  const kept = s.vendors.filter((v) => v.action !== "SKIP");
  const liveLines = s.lines.filter((l) => l.action !== "SKIP");
  const totals = computeTotals({ vendors: kept, lines: liveLines, gstPct: s.gstPct });
  const lineL1 = computeTotals({ vendors: kept, lines: s.lines, gstPct: s.gstPct }).lineL1;
  const problems = problemsOf(s);
  const newItems = s.lines.filter((l) => l.action === "NEW").length;
  const newSup = s.vendors.filter((v) => v.action === "NEW").length;
  const groups = reference.groups.map((g) => ({ value: g._id, label: `${g.code} — ${g.name}` }));
  const uoms = reference.uoms.map((u) => ({ value: u._id, label: u.code }));
  const taxes = reference.taxes.map((t) => ({ value: t._id, label: `${t.code}${t.rate != null ? ` (${t.rate}%)` : ""}` }));

  return (
    <section className={`cmp-sheet${s.include ? "" : " is-off"}`} aria-labelledby={`sh-${idx}`}>
      <header className="cmp-sheet__head">
        <label className="cmp-include"><input type="checkbox" checked={s.include} disabled={Boolean(s.alreadyImported)} onChange={(e) => set({ include: e.target.checked })} /> Import</label>
        <h2 id={`sh-${idx}`}><FileSpreadsheet size={16} aria-hidden="true" /> {s.sheetName}</h2>
        <span className="twr-small twr-muted">{s.vendors.length} supplier(s) · {s.lines.length} line(s){s.date ? ` · ${fmtDate(s.date)}` : ""}</span>
        {s.alreadyImported && <StatusPill value={`Already imported as ${s.alreadyImported.number}`} tone="warn" />}
        {s.include && (newSup > 0 || newItems > 0) && <span className="twr-small">Creates {newSup} supplier(s), {newItems} item(s)</span>}
        <button type="button" className="btn btn--sm btn--ghost cmp-sheet__toggle" aria-expanded={s.open} onClick={() => set({ open: !s.open })}>{s.open ? "Hide" : "Show"}</button>
      </header>
      {s.alreadyImported && <p className="twr-small twr-muted" style={{ margin: "0 14px 10px" }}>The same figures are already <Link to={`/purchase/comparisons/${s.alreadyImported._id}`}>{s.alreadyImported.number}</Link>{s.alreadyImported.fileName ? ` (from ${s.alreadyImported.fileName}, sheet "${s.alreadyImported.sheetName}")` : ""} — edit it there, or cancel it to import the sheet again.</p>}
      {s.open && s.include && (
        <div className="cmp-sheet__body">
          <div className="cmp-grid4">
            <Field label="Title"><TextInput value={s.title || ""} onChange={(e) => set({ title: e.target.value })} /></Field>
            <Field label="GST % on the sheet" hint={s.gstPct == null ? "Not found on the sheet" : undefined}><TextInput numeric type="number" min="0" max="100" step="0.01" value={s.gstPct ?? ""} onChange={(e) => set({ gstPct: e.target.value === "" ? null : Number(e.target.value) })} /></Field>
            <Field label="Prepared by"><TextInput value={s.preparedBy || ""} onChange={(e) => set({ preparedBy: e.target.value })} /></Field>
            <ComparisonApproverNames value={s.approvedByNames} onChange={names => set({ approvedByNames: names })} />
          </div>
          {s.warnings?.length > 0 && <ul className="cmp-warn">{s.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}

          <h3 className="cmp-h"><Building2 size={15} aria-hidden="true" /> Suppliers</h3>
          <div className="table-wrap">
            <table className="twr-table cmp-table">
              <thead><tr><th>On the sheet</th><th>Supplier master</th><th>Terms</th><th className="num">Basic</th><th className="num">With GST</th></tr></thead>
              <tbody>{s.vendors.map((v) => {
                const t = totals.vendors[v.key];
                return (
                  <tr key={v.key} className={v.action === "SKIP" ? "is-off" : ""}>
                    <td data-label="On the sheet"><b>{v.name}</b>{totals.l1 === v.key && <StatusPill value="L1" tone="ok" />}<div className="twr-small twr-muted">{[v.location, v.contactPerson, v.capacity].filter(Boolean).join(" · ") || "—"}</div></td>
                    <td data-label="Supplier master"><SupplierCell v={v} suppliers={suppliers} onChange={(p) => setV(v.key, p)} /></td>
                    <td data-label="Terms">
                      {v.action !== "SKIP" && (
                        <div className="cmp-mini">
                          <TextInput value={v.paymentTerms || ""} onChange={(e) => setV(v.key, { paymentTerms: e.target.value })} placeholder="Payment" aria-label={`${v.name}: payment terms`} />
                          <TextInput value={v.delivery || ""} onChange={(e) => setV(v.key, { delivery: e.target.value })} placeholder="Delivery" aria-label={`${v.name}: delivery`} />
                          <TextInput value={v.freight || ""} onChange={(e) => setV(v.key, { freight: e.target.value })} placeholder="Freight" aria-label={`${v.name}: freight`} />
                          <TextInput value={v.warranty || ""} onChange={(e) => setV(v.key, { warranty: e.target.value })} placeholder="Warranty" aria-label={`${v.name}: warranty`} />
                        </div>
                      )}
                    </td>
                    <td data-label="Basic" className="num">{t ? inr(t.basic) : "—"}{t && !t.complete && v.action !== "SKIP" && <div className="twr-small twr-muted">{t.quotedLines}/{liveLines.length} lines</div>}{v.sheetBasicTotal != null && t && Math.abs(v.sheetBasicTotal - t.basic) > 1 && <div className="twr-small cmp-diff">sheet says {inr(v.sheetBasicTotal)}</div>}</td>
                    <td data-label="With GST" className="num">{t ? inr(t.total) : "—"}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>

          <h3 className="cmp-h"><Package size={15} aria-hidden="true" /> Items</h3>
          <div className="cmp-defaults">
            <span className="twr-small twr-muted">New items take these unless set on the line:</span>
            <Field label="Material group *"><Select value={s.defaults.materialGroup} onChange={(e) => set({ defaults: { ...s.defaults, materialGroup: e.target.value } })} options={groups} placeholder="Choose…" /></Field>
            <Field label="Item type"><select className="select" value={s.defaults.type} onChange={(e) => set({ defaults: { ...s.defaults, type: e.target.value } })}>{reference.itemTypes.map((t) => <option key={t} value={t}>{t}</option>)}</select></Field>
            <Field label="GST"><Select value={s.defaults.tax} onChange={(e) => set({ defaults: { ...s.defaults, tax: e.target.value } })} options={taxes} placeholder="Later" /></Field>
            <Field label="HSN / SAC"><TextInput value={s.defaults.hsnSac} onChange={(e) => set({ defaults: { ...s.defaults, hsnSac: e.target.value } })} placeholder="Later" inputMode="numeric" /></Field>
          </div>
          <datalist id={`cmp-lots-${idx}`}>{groupComparisonLines(s.lines).filter(g => g.heading).map(g => <option key={g.heading} value={g.heading} />)}</datalist>
          <div className="table-wrap">
            <table className="twr-table cmp-table cmp-lines">
              <thead><tr><th>#</th><th>Description</th><th className="num">Qty</th><th>UOM</th><th>Item Master</th>{kept.map((v) => <th key={v.key} className="num">{v.name}</th>)}</tr></thead>
              <tbody>{s.lines.map((l, i) => (
                <tr key={i} className={l.action === "SKIP" ? "is-off" : ""}>
                  <td data-label="#">{l.sno || i + 1}</td>
                  <td data-label="Description"><div className="cmp-mini cmp-mini--col"><TextInput list={`cmp-lots-${idx}`} maxLength={160} value={l.lotHeading || ""} onChange={e => setL(i, x => ({ ...x, lotHeading: e.target.value }))} placeholder="Lot heading (optional)" aria-label={`Line ${i + 1} lot heading`} /><textarea className="textarea cmp-desc" rows={2} value={l.description} onChange={(e) => setL(i, (x) => ({ ...x, description: e.target.value }))} aria-label={`Line ${i + 1} description`} />
                    <TextInput maxLength={120} value={l.catalogueNo || ""} onChange={e => setL(i, x => ({ ...x, catalogueNo: e.target.value, catalogueReviewed: false, saveCatalogue: false }))} placeholder="Catalogue / part no." aria-label={`Line ${i + 1} catalogue number`} />
                    <TextInput maxLength={100} value={l.catalogueMake || ""} onChange={e => setL(i, x => ({ ...x, catalogueMake: e.target.value, catalogueReviewed: false, saveCatalogue: false }))} placeholder="Make / manufacturer (optional)" aria-label={`Line ${i + 1} catalogue make`} />
                    {needsCatalogueReview(l) && <div className="twr-small cmp-diff">{l.catalogueReview || "Catalogue values changed from the workbook."}<label style={{display:"block"}}><input type="checkbox" checked={Boolean(l.catalogueReviewed)} onChange={e => setL(i, x => ({ ...x, catalogueReviewed: e.target.checked }))} /> Verified against source row {l.row}</label></div>}
                  </div></td>
                  <td data-label="Qty" className="num"><TextInput numeric type="number" min="0" step="any" className="input num-input cmp-num" value={l.quantity ?? ""} onChange={(e) => setL(i, (x) => ({ ...x, quantity: e.target.value }))} aria-label={`Line ${i + 1} quantity`} /></td>
                  <td data-label="UOM">{l.uom || "—"}</td>
                  <td data-label="Item Master">
                    <div className="cmp-cell">
                      <div className="cmp-seg" role="radiogroup" aria-label={`Line ${i + 1}: item`}>
                        {Object.entries(ACTION).map(([k, label]) => (
                          <label key={k} className={l.action === k ? "is-on" : ""}><input type="radio" name={`it-${idx}-${i}`} checked={l.action === k} onChange={() => setL(i, (x) => ({ ...x, action: k }))} /> {label}</label>
                        ))}
                      </div>
                      {l.action === "EXISTING" && (
                        <>
                          <ItemPicker value={l.pick} onChange={(it) => setL(i, (x) => ({ ...x, pick: it || null, item: it?._id || null, saveCatalogue: false, saveHsn: Boolean(it && !it.hsnSac && x.hsnCheck?.suggestedHsn) }))} />
                          {l.pick?.catalogueNo && <span className="twr-small">Master Cat. no. {l.pick.catalogueNo}{l.pick.catalogueMake ? ` · ${l.pick.catalogueMake}` : ""}</span>}
                          {pickConflict(l) && <span className="twr-small cmp-diff">Catalogue identity conflicts with the selected master item.</span>}
                          {l.catalogueConflict && !l.pick && <span className="twr-small cmp-diff">{l.catalogueConflict}</span>}
                          {canFillCatalogue(l) && <label className="twr-small"><input type="checkbox" checked={Boolean(l.saveCatalogue)} onChange={e => setL(i, x => ({ ...x, saveCatalogue: e.target.checked }))} /> Fill blank catalogue fields in Item Master</label>}
                          {l.match && String(l.match._id) === String(l.item) && <span className="twr-small cmp-ok"><CheckCircle2 size={12} aria-hidden="true" /> {l.match.sku} found{l.match.how === "EXACT" ? "" : " (close match — check it)"}</span>}
                          {l.pick && l.hsnCheck?.status === "VERIFIED" && String(l.match?._id) === String(l.item) && (
                            <span className="cmp-hsn-badge cmp-hsn-badge--ok" title={l.hsnCheck.reason || ""}>
                              <Sparkles size={11} aria-hidden="true" /> HSN {l.hsnCheck.currentHsn} · AI verified
                            </span>
                          )}
                          {l.pick && l.hsnCheck?.status === "MISMATCH" && String(l.match?._id) === String(l.item) && (
                            <span className="cmp-hsn-badge cmp-hsn-badge--warn" title={l.hsnCheck.reason || ""}>
                              <Sparkles size={11} aria-hidden="true" /> Master HSN {l.hsnCheck.currentHsn} · AI suggests {l.hsnCheck.suggestedHsn}{l.hsnCheck.reason ? ` (${l.hsnCheck.reason})` : ""}
                            </span>
                          )}
                          {l.pick && !l.pick.hsnSac && l.hsnCheck?.suggestedHsn && (
                            <div className="cmp-mini cmp-mini--col" style={{ minWidth: 0 }}>
                              <label className="twr-small">
                                <input type="checkbox" checked={Boolean(l.saveHsn)} onChange={(e) => setL(i, (x) => ({ ...x, saveHsn: e.target.checked }))} /> Fill blank HSN in Item Master (AI)
                              </label>
                              {l.saveHsn && (
                                <TextInput value={l.hsnSac || ""} onChange={(e) => setL(i, (x) => ({ ...x, hsnSac: e.target.value }))} inputMode="numeric" maxLength={10} placeholder="HSN / SAC" aria-label={`Line ${i + 1}: fill HSN`} />
                              )}
                              {l.hsnCheck.reason && <span className="twr-small twr-muted">{l.hsnCheck.reason}</span>}
                            </div>
                          )}
                        </>
                      )}
                      {l.action === "NEW" && (
                        <div className="cmp-mini">
                          <TextInput value={l.newItem.name} onChange={(e) => setL(i, (x) => ({ ...x, newItem: { ...x.newItem, name: e.target.value } }))} placeholder="Item name *" aria-label={`Line ${i + 1}: new item name`} />
                          <Select value={l.newItem.uom || ""} onChange={(e) => setL(i, (x) => ({ ...x, newItem: { ...x.newItem, uom: e.target.value } }))} options={uoms} placeholder="Unit *" aria-label={`Line ${i + 1}: unit`} />
                          <Select value={l.newItem.materialGroup || ""} onChange={(e) => setL(i, (x) => ({ ...x, newItem: { ...x.newItem, materialGroup: e.target.value } }))} options={groups} placeholder="Group: sheet default" aria-label={`Line ${i + 1}: material group`} />
                          <TextInput value={l.newItem.hsnSac || ""} onChange={(e) => setL(i, (x) => ({ ...x, newItem: { ...x.newItem, hsnSac: e.target.value } }))} inputMode="numeric" maxLength={10} placeholder="HSN / SAC" aria-label={`Line ${i + 1}: HSN / SAC`} />
                          {l.hsnCheck?.suggestedHsn && (
                            <span className="cmp-hsn-badge cmp-hsn-badge--ai" style={{ gridColumn: "1 / -1" }} title={l.hsnCheck.reason || ""}>
                              <Sparkles size={11} aria-hidden="true" /> AI HSN {l.hsnCheck.suggestedHsn}{l.hsnCheck.reason ? ` · ${l.hsnCheck.reason}` : ""}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </td>
                  {kept.map((v) => {
                    const q = quoteOf(l, v.key);
                    return (
                      <td key={v.key} data-label={v.name} className={`num${lineL1[i] === v.key && l.action !== "SKIP" ? " cmp-l1" : ""}`}>
                        {q?.offer && <div className="twr-small">{q.offer}</div>}
                        <TextInput numeric type="number" min="0" step="any" className="input num-input cmp-num" value={q?.rate ?? ""} onChange={(e) => setL(i, (x) => withQuote(x, v.key, "rate", e.target.value))} aria-label={`${v.name} rate, line ${i + 1}`} />
                        {isZeroRate(q) && <div className="cmp-zero-tag">₹0 · Excluded from PO</div>}
                        {q?.listPrice != null && <div className="twr-small twr-muted">LP {inr(q.listPrice)}</div>}
                      </td>
                    );
                  })}
                </tr>
              ))}</tbody>
            </table>
          </div>
          {problems.length > 0 && <ul className="cmp-problems" role="alert">{problems.slice(0, 8).map((p, i) => <li key={i}>{p}</li>)}{problems.length > 8 && <li>…and {problems.length - 8} more</li>}</ul>}
        </div>
      )}
    </section>
  );
}

export default function ComparisonImport() {
  const navigate = useNavigate();
  const fileRef = useRef(null);
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [sheets, setSheets] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);

  const update = (i, fn) => setSheets((xs) => xs.map((s, j) => (j === i ? fn(s) : s)));
  const chosen = sheets.filter((s) => s.include);
  const problems = chosen.flatMap(problemsOf);

  const read = async () => {
    if (!file) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const fd = new FormData(); fd.append("file", file);
      const [{ data }, ref] = await Promise.all([
        post("/procurement/comparisons/import/preview", fd, { silent: true, headers: { "Content-Type": "multipart/form-data" } }),
        get("/procurement/comparisons/reference", undefined, { silent: true }).catch(() => null),
      ]);
      setPreview(data);
      setSheets(prepare(data));
      setSuppliers(ref?.data?.suppliers || []);
    } catch (e) { setError(e.message || "The workbook could not be read."); setPreview(null); } finally { setBusy(false); }
  };

  const commit = async () => {
    setBusy(true); setError(null);
    try {
      const payload = {
        sheets: sheets.map((s) => ({
          sheetName: s.sheetName, include: s.include, title: s.title, date: s.date, gstPct: s.gstPct, notes: s.notes, defaults: s.defaults, preparedBy: s.preparedBy, approvedByNames: s.approvedByNames.filter(x => x.trim()),
          vendors: s.vendors.map((v) => ({ key: v.key, name: v.name, action: v.action, supplier: v.supplier, newSupplier: v.newSupplier, location: v.location, contactPerson: v.contactPerson, capacity: v.capacity, gstPct: v.gstPct, freight: v.freight, delivery: v.delivery, warranty: v.warranty, paymentTerms: v.paymentTerms, sheetBasicTotal: v.sheetBasicTotal, sheetGst: v.sheetGst, sheetGrandTotal: v.sheetGrandTotal })),
          lines: s.lines.map((l) => ({ row: l.row, sno: l.sno, lotHeading: l.lotHeading || "", catalogueNo: l.catalogueNo || "", catalogueMake: l.catalogueMake || "", catalogueReviewed: Boolean(l.catalogueReviewed), saveCatalogue: Boolean(l.saveCatalogue), saveHsn: Boolean(l.saveHsn), hsnSac: l.hsnSac || "", description: l.description, quantity: l.quantity, uom: l.uom, action: l.action, item: l.item, newItem: l.newItem, quotes: (l.quotes || []).filter((q) => q.rate !== "" && q.rate != null) })),
        })),
      };
      const fd = new FormData(); fd.append("file", file); fd.append("payload", JSON.stringify(payload));
      const { data } = await post("/procurement/comparisons/import", fd, { headers: { "Content-Type": "multipart/form-data" }, notify: "Comparison imported" });
      setResult(data);
      if (data.comparisons.length === 1) navigate(`/purchase/comparisons/${data.comparisons[0]._id}`, { state: { imported: data } });
    } catch (e) { setError(e.message || "The import did not complete — nothing was created."); } finally { setBusy(false); }
  };

  const hsnSummary = preview?.hsnSummary;

  return (
    <>
      <PageHeader eyebrow={<Link to="/purchase/comparisons" className="dsk-back"><ArrowLeft size={13} /> Comparison sheets</Link>} title="Upload a comparison sheet"
        subtitle="Each sheet of the workbook becomes a comparison. Suppliers and items not on the masters are added as you choose here, HSN codes are checked automatically via Groq AI, and zero-rate lines stay on record without entering the PO." />

      <Panel title="1 · The workbook">
        <div className="cmp-upload">
          <input ref={fileRef} type="file" accept=".xlsx,.xlsm,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only" id="cmp-file"
            onChange={(e) => { setFile(e.target.files?.[0] || null); setPreview(null); setSheets([]); setResult(null); setError(null); }} />
          <label htmlFor="cmp-file" className="cmp-drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) { setFile(f); setPreview(null); setSheets([]); setResult(null); setError(null); } }}>
            <Upload size={20} aria-hidden="true" />
            <span><b>{file ? file.name : "Choose the Excel file"}</b>{file ? ` · ${(file.size / 1024).toFixed(0)} KB` : " or drop it here (.xlsx, up to 15 MB)"}</span>
          </label>
          <button className="btn btn--primary" disabled={!file || busy} onClick={read}>{busy && !preview ? "Reading & checking HSN…" : preview ? "Read again" : "Read the workbook"}</button>
        </div>
        <p className="twr-small twr-muted" style={{ marginBottom: 0 }}>Read from each sheet: S.No, Description, Qty, UOM and optional common Cat. No. / Make / HSN columns (format catalogue numbers as Excel text to preserve zeros); each supplier's name above its LP / Quoted price / Total columns; and below the items, GST %, Freight, Delivery, Warranty, Payment terms, Prepared by and Approved by. Sheets without a comparison are listed and left out.</p>
        {error && <div className="o2c-note" role="alert" style={{ marginTop: 10 }}><CircleAlert size={14} aria-hidden="true" /> {error}</div>}
      </Panel>

      {preview && (
        <>
          {preview.skipped?.length > 0 && <div className="o2c-note" role="note">Not read: {preview.skipped.map((s) => `${s.sheetName} (${s.reason})`).join("; ")}.</div>}
          {hsnSummary?.enabled && (
            <div className="cmp-ai-bar" role="status">
              <Sparkles size={14} aria-hidden="true" />
              <b>Groq AI HSN Check:</b>
              {hsnSummary.error ? (
                <span>{hsnSummary.error} (upload continues normally)</span>
              ) : (
                <span>
                  {hsnSummary.checked} item(s) checked
                  {hsnSummary.verified > 0 ? ` · ${hsnSummary.verified} verified` : ""}
                  {hsnSummary.suggested > 0 ? ` · ${hsnSummary.suggested} auto-filled` : ""}
                  {hsnSummary.mismatches > 0 ? ` · ${hsnSummary.mismatches} mismatch(es) to review` : ""}
                </span>
              )}
            </div>
          )}
          <h2 className="cmp-step">2 · Check each sheet</h2>
          {sheets.map((s, i) => <SheetCard key={s.sheetName} s={s} idx={i} reference={preview.reference} suppliers={suppliers} update={update} />)}
          <div className="cmp-bar" role="region" aria-label="Import">
            <span>{chosen.length} sheet(s) · creates {chosen.reduce((n, s) => n + s.vendors.filter((v) => v.action === "NEW").length, 0)} supplier(s) and {chosen.reduce((n, s) => n + s.lines.filter((l) => l.action === "NEW").length, 0)} item(s)</span>
            {problems.length > 0 && <span className="cmp-diff">{problems.length} thing(s) to settle above</span>}
            <button className="btn btn--primary" disabled={busy || !chosen.length || problems.length > 0} onClick={commit}>{busy ? "Importing…" : "3 · Import"}</button>
          </div>
        </>
      )}

      {result && result.comparisons.length !== 1 && (
        <Panel title="Imported">
          <ul className="o2c-list">{result.comparisons.map((c) => <li key={c._id}><Link to={`/purchase/comparisons/${c._id}`}><b>{c.number}</b></Link> — {c.title}</li>)}</ul>
          <p className="twr-small">Supplier approvals added to the Item Master: {result.approvals?.added ?? 0}{result.approvals?.refreshed ? ` (${result.approvals.refreshed} already approved, quote brought up to date)` : ""} · New suppliers: {result.suppliers.map((x) => `${x.name} (${x.code})`).join(", ") || "none"} · New items: {result.items.map((x) => x.sku).join(", ") || "none"}{result.hsnUpdates?.length ? ` · Blank HSN filled: ${result.hsnUpdates.map((x) => `${x.sku} (${x.hsnSac})`).join(", ")}` : ""}{result.reused.items.length || result.reused.suppliers.length ? ` · already on the masters, used: ${[...result.reused.suppliers.map((x) => x.name), ...result.reused.items.map((x) => x.sku)].join(", ")}` : ""}</p>
        </Panel>
      )}
    </>
  );
}


