import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowLeft, CircleAlert, FileText, Link2, Percent, Plus, Search, ShieldCheck, Trash2, X } from "lucide-react";
import { get } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useDebounced } from "../../api/hooks.js";
import ItemPicker from "../../components/ItemPicker.jsx";
import { PageHeader, Panel, Field, TextInput, TextArea, Modal, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import {useProjectPoLink,ProjectPoLink} from "./ProjectPoLink.jsx";
import { P2P, errText } from "./p2p.js";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";

/**
 * Purchase › New service PO.
 *
 * A service PO buys work, not goods — job work, machining, plating, installation, testing,
 * calibration, transport. It follows the manual PO procedure: supplier, lines from the items the
 * supplier is approved for (here only Item Master items of type Service), the reason, GST from the
 * Item Master, saved as a draft and approved like any PO.
 *
 * What differs:
 *   terms        the Service PO terms from Setup › Terms templates › Service purchase order are
 *                copied onto the order when it is raised (shown below); material POs keep theirs.
 *   for          optionally the sales order / work order the service is for, so its cost lands
 *                on that order's costing and profit.
 *   receiving    none at the gate: the work is recorded as completed on the PO page, then billed
 *                and paid as usual. Nothing goes into stock.
 *
 * The server re-checks every rule; a second click cannot raise it twice.
 */
const newKey = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `spo-${Date.now()}-${Math.random().toString(36).slice(2)}`);

export default function ServicePoNew() {
  const navigate = useNavigate();
  const [params]=useSearchParams();const projectLink=useProjectPoLink(params.get("project")||"");
  const toast = useToast();
  const { can } = useAuth();
  const mayOverride = can("purchase.approve", "admin.update");

  const [suppliers, setSuppliers] = useState([]);
  const [head, setHead] = useState({ supplier: "", expectedDate: "", paymentTermDays: "", remarks: "", manualReason: "" });
  const [lines, setLines] = useState([]); // [{ key, item, quantity, rate, discountPct, mappedTo }]
  const [overrides, setOverrides] = useState({});
  const [overrideFor, setOverrideFor] = useState(null);
  const [target, setTarget] = useState(null); // { salesOrder?: {_id, number}, workOrder?: {_id, number} }
  useEffect(()=>{if(projectLink.id)setTarget(null)},[projectLink.id]);
  const [terms, setTerms] = useState(undefined); // undefined loading · null none set up
  const [preview, setPreview] = useState(null);
  const [previewErr, setPreviewErr] = useState(null);
  const [saveErr, setSaveErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const requestKey = useRef(newKey());

  useEffect(() => {
    get("/masters/suppliers", { limit: 500 }, { silent: true }).then((r) => setSuppliers((r.data || []).filter((s) => s.isActive !== false))).catch(() => {});
    P2P.serviceTerms().then((r) => setTerms(r.data || null)).catch(() => setTerms(null));
  }, []);

  const supplier = suppliers.find((s) => s._id === head.supplier);
  const chosen = lines.filter((l) => l.item);
  const dupItems = useMemo(() => {
    const seen = new Map();
    for (const l of chosen) seen.set(l.item._id, (seen.get(l.item._id) || 0) + 1);
    return [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  }, [chosen]);

  const problems = [
    !projectLink.ready && "Choose an accessible National project.",
    projectLink.id && target && "Clear the separate sales/work order cost target before linking a project.",
    !head.supplier && "Choose the supplier.",
    !chosen.length && "Add at least one service line.",
    chosen.some((l) => l.mappedTo !== head.supplier) && "A line was picked for another supplier — pick the service again or remove the line.",
    chosen.some((l) => !(Number(l.quantity) > 0)) && "Every line needs a quantity above zero.",
    chosen.some((l) => !(Number(l.rate) > 0)) && "Every line needs a rate above zero.",
    dupItems.length > 0 && "A service is on two lines — keep it on one.",
    head.manualReason.trim().length < 5 && "Say why the service is needed (at least 5 characters) — it is recorded on the PO.",
  ].filter(Boolean);

  const payloadLines = chosen.map((l) => ({ item: l.item._id, quantity: Number(l.quantity) || 0, rate: Number(l.rate) || 0, discountPct: Number(l.discountPct) || 0, taxOverride: overrides[l.item._id] }));

  /* Server-side tax preview, debounced. */
  useEffect(() => {
    if (!head.supplier || !payloadLines.length || payloadLines.some((l) => !(l.quantity > 0))) { setPreview(null); setPreviewErr(null); return undefined; }
    const t = setTimeout(() => {
      P2P.taxPreview({ supplier: head.supplier, freight: 0, lines: payloadLines })
        .then((r) => { setPreview(r.data); setPreviewErr(null); }).catch((e) => { setPreview(null); setPreviewErr(errText(e)); });
    }, 350);
    return () => clearTimeout(t);
  }, [head.supplier, JSON.stringify(payloadLines)]); // eslint-disable-line react-hooks/exhaustive-deps

  const setLine = (key, patch) => setLines((xs) => xs.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  const save = async () => {
    setBusy(true); setSaveErr(null);
    try {
      const { data } = await P2P.createPo({
        poType: "SERVICE", ...projectLink.payload,
        supplier: head.supplier, expectedDate: head.expectedDate || undefined,
        paymentTermDays: head.paymentTermDays ? Number(head.paymentTermDays) : undefined,
        remarks: head.remarks || undefined, manualReason: head.manualReason.trim(),
        salesOrder: target?.salesOrder?._id || undefined, workOrder: target?.workOrder?._id || undefined,
        requestKey: requestKey.current,
        lines: payloadLines,
      });
      toast.success(`${data.number} raised as a draft service PO — submit it for approval from the order.`);
      navigate(`/purchase/orders/${data._id}`);
    } catch (e) {
      setSaveErr(errText(e));
      requestKey.current = newKey();
    } finally { setBusy(false); }
  };

  const pvLine = (itemId) => preview?.lines?.find((l) => String(l.item?._id ?? l.item) === itemId);

  return (
    <>
      <Link to="/purchase/service-orders" className="dsk-back muted"><ArrowLeft size={14} /> Service purchase orders</Link>
      <PageHeader eyebrow="Purchase" title="New service PO"
        subtitle="Buy work, not goods — job work, installation, testing, transport. Same procedure as a manual PO: supplier, its approved service items, the reason, GST from the Item Master. The Service PO terms are applied automatically." />

      <div className="pc-grid">
        <div className="stack">
          <ProjectPoLink link={projectLink}/>
          <Panel title="Supplier and timing">
            <div className="dsk-form-grid">
              <Field label="Supplier *">
                <select className="select" aria-label="Supplier" aria-required="true" value={head.supplier}
                  onChange={(e) => setHead({ ...head, supplier: e.target.value })}>
                  <option value="">Choose…</option>
                  {suppliers.map((s) => <option key={s._id} value={s._id}>{s.code} — {s.name}{s.gstin ? "" : " (no GSTIN)"}</option>)}
                </select>
              </Field>
              <Field label="Work to be done by"><TextInput type="date" value={head.expectedDate} onChange={(e) => setHead({ ...head, expectedDate: e.target.value })} /></Field>
              <Field label="Payment terms (days)" hint={supplier ? `Supplier default ${supplier.paymentTermDays ?? 30}` : undefined}>
                <TextInput type="number" min="0" inputMode="numeric" value={head.paymentTermDays} onChange={(e) => setHead({ ...head, paymentTermDays: e.target.value })} />
              </Field>
            </div>
            {supplier && !supplier.gstin && !supplier.stateCode && (
              <div className="pc-inline-err"><CircleAlert size={15} /> {supplier.name} has no GSTIN or state — CGST/SGST vs IGST cannot be decided. Fix the supplier master first.</div>
            )}
          </Panel>

          {!projectLink.id&&<TargetPanel value={target} onChange={setTarget} />}

          <Panel title="Service lines" actions={<button className="btn btn--sm" disabled={!head.supplier} title={head.supplier ? undefined : "Choose the supplier first"} onClick={() => setLines((m) => [...m, { key: newKey(), item: null, quantity: "", rate: "", discountPct: "" }])}><Plus size={13} /> Add line</button>}>
            {!lines.length && <p className="muted" style={{ margin: 0 }}>{head.supplier ? `Lines list only the services (Item Master type Service) ${supplier?.name || "the supplier"} is approved for.` : "Choose the supplier first: a line lists only the services that supplier is approved for."}</p>}
            {lines.map((m, i) => (
              <div key={m.key} className="dsk-form-grid" style={{ alignItems: "end", borderTop: i ? "1px solid var(--border, #e5e7eb)" : 0, paddingTop: i ? 8 : 0 }}>
                <Field label="Service *" hint={m.item && m.mappedTo !== head.supplier ? `Not approved for ${supplier?.name || "this supplier"} — pick again` : m.item?.uom?.code ? `Unit: ${m.item.uom.code}` : undefined}>
                  <ItemPicker supplier={supplier ? { _id: supplier._id, name: supplier.name } : null} itemType="SERVICE" value={m.item}
                    onChange={(it) => setLine(m.key, { item: it, mappedTo: it ? head.supplier : undefined, rate: m.rate || String(it?.mapping?.lastRate || "") })}
                    invalid={Boolean(m.item && (dupItems.includes(m.item._id) || m.mappedTo !== head.supplier))} />
                </Field>
                <Field label="Quantity *"><TextInput type="number" min="0" step="any" inputMode="decimal" aria-label={`Quantity, line ${i + 1}`} value={m.quantity} onChange={(e) => setLine(m.key, { quantity: e.target.value })} /></Field>
                <Field label="Rate (₹) *"><TextInput type="number" min="0" step="any" inputMode="decimal" aria-label={`Rate, line ${i + 1}`} value={m.rate} onChange={(e) => setLine(m.key, { rate: e.target.value })} /></Field>
                <Field label="Discount %"><TextInput type="number" min="0" max="100" step="any" inputMode="decimal" value={m.discountPct} onChange={(e) => setLine(m.key, { discountPct: e.target.value })} /></Field>
                <div className="field"><button className="btn btn--ghost btn--sm" onClick={() => setLines((xs) => xs.filter((x) => x.key !== m.key))} aria-label={`Remove line ${i + 1}`}><Trash2 size={14} /> Remove</button></div>
              </div>
            ))}
            <Field label="Why is this service needed? *" hint="Recorded on the PO and in the audit log, as for a manual PO.">
              <TextArea rows={2} aria-label="Reason" value={head.manualReason} onChange={(e) => setHead({ ...head, manualReason: e.target.value })} />
            </Field>
          </Panel>

          <Panel title={<span><FileText size={15} style={{ verticalAlign: -2 }} /> Service PO terms</span>}>
            {terms === undefined && <p className="muted" style={{ margin: 0 }}>Loading…</p>}
            {terms === null && (
              <div className="pc-inline-err" style={{ background: "var(--amber-50, #fffbeb)", color: "var(--amber-800, #92400e)" }}>
                <CircleAlert size={15} />
                <span>No Service PO terms are set up, so this order will carry none. {can("admin.update") ? <Link to="/admin/terms-templates?module=SERVICE_PURCHASE_ORDER">Set them up in Setup › Terms templates › Service purchase order</Link> : "Ask an administrator to set them up in Setup › Terms templates › Service purchase order"}.</span>
              </div>
            )}
            {terms && (
              <>
                <p className="muted" style={{ marginTop: 0 }}><b>{terms.title}</b> · {terms.code} v{terms.version} — copied onto this order when it is raised. Later edits in Setup change future service POs only.</p>
                <ol className="spo-terms">
                  {terms.clauses.map((c, i) => <li key={i}>{c.heading ? <b>{c.heading}. </b> : null}{c.text}</li>)}
                </ol>
              </>
            )}
          </Panel>

          <Panel title="Remarks"><TextArea rows={2} value={head.remarks} onChange={(e) => setHead({ ...head, remarks: e.target.value })} /></Panel>
        </div>

        <div className="pc-sticky stack">
          <Panel title="Lines and GST" padded={false}>
            {!chosen.length && <p className="muted" style={{ padding: "10px 14px", margin: 0 }}>Add service lines to see the order.</p>}
            {chosen.length > 0 && (
              <div className="table-wrap"><table className="grid-table dsk-table">
                <thead><tr><th>Service</th><th className="num">Qty × rate</th><th className="num">GST</th><th className="num">Line total</th></tr></thead>
                <tbody>{chosen.map((l) => {
                  const pv = pvLine(l.item._id);
                  return (
                    <tr key={l.key}>
                      <td data-label="Service">{l.item.name} — {l.item.sku}</td>
                      <td data-label="Qty × rate" className="num">{fmtNum(Number(l.quantity) || 0)} × {fmtMoney(Number(l.rate) || 0)}</td>
                      <td data-label="GST" className="num">
                        {pv ? <>{pv.taxRate}%{pv.taxSource === "OVERRIDE" && <span className="pc-tag pc-tag--warn" style={{ marginLeft: 4 }}>override</span>}</> : "—"}
                        {mayOverride && <button className="btn btn--ghost btn--sm" onClick={() => setOverrideFor({ item: l.item._id, _label: `${l.item.name} — ${l.item.sku}` })} aria-label={`Override GST for ${l.item.sku}`}><Percent size={12} /></button>}
                      </td>
                      <td data-label="Line total" className="num">{pv ? fmtMoney(pv.lineTotal) : "—"}</td>
                    </tr>
                  );
                })}</tbody>
              </table></div>
            )}
            <div style={{ padding: "10px 14px" }}>
              {previewErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {previewErr}</div>}
              {preview && (
                <dl className="pc-sum">
                  <dt>Supply</dt><dd>{preview.supplyType === "INTRA" ? "Within the state" : "Inter-state"} ({preview.supplierStateCode} → {preview.deliveryStateCode})</dd>
                  <dt>Taxable value</dt><dd>{fmtMoney(preview.subTotal)}</dd>
                  {preview.supplyType === "INTRA" ? (<><dt>CGST</dt><dd>{fmtMoney(preview.cgstTotal)}</dd><dt>SGST</dt><dd>{fmtMoney(preview.sgstTotal)}</dd></>) : (<><dt>IGST</dt><dd>{fmtMoney(preview.igstTotal)}</dd></>)}
                  <dt>Round off</dt><dd>{fmtMoney(preview.roundOff)}</dd>
                  <dt className="is-total">Order total</dt><dd className="is-total">{fmtMoney(preview.grandTotal)}</dd>
                </dl>
              )}
              {target && <p className="muted cr-small" style={{ margin: "8px 0 0" }}><Link2 size={12} style={{ verticalAlign: -1 }} /> Cost goes to {[target.salesOrder?.number, target.workOrder?.number].filter(Boolean).join(" / ")}</p>}
              {problems.length > 0 && chosen.length > 0 && <ul className="pc-issues">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
              {saveErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {saveErr}</div>}
              <button className="btn btn-signal" style={{ width: "100%", marginTop: 12, minHeight: 44 }} disabled={busy || problems.length > 0 || Boolean(previewErr)} onClick={save}>
                {busy ? "Raising…" : "Raise service PO (draft)"}
              </button>
              <p className="hint">Saved as a draft; submit it for approval from the order page. When the work is done, record it as completed there — no gate entry, nothing into stock.</p>
            </div>
          </Panel>
        </div>
      </div>

      <OverrideModal line={overrideFor} current={overrideFor ? overrides[overrideFor.item] : null} itemRate={overrideFor ? pvLine(overrideFor.item)?.itemTaxRate : null}
        onClose={() => setOverrideFor(null)}
        onSave={(v) => { setOverrides((o) => { const { [overrideFor.item]: _x, ...rest } = o; return v ? { ...rest, [overrideFor.item]: v } : rest; }); setOverrideFor(null); }} />
    </>
  );
}

/** The sales order / work order the service is for (optional): search by number, customer or product. */
function TargetPanel({ value, onChange }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState(null);
  const [err, setErr] = useState(null);
  const search = useDebounced(q, 300);
  useEffect(() => {
    if (value) return;
    let live = true;
    P2P.serviceTargets(search).then((r) => { if (live) { setFound(r.data); setErr(null); } }).catch((e) => { if (live) { setFound(null); setErr(errText(e)); } });
    return () => { live = false; };
  }, [search, value]);

  return (
    <Panel title={<span><Link2 size={15} style={{ verticalAlign: -2 }} /> For an order (optional)</span>}>
      {value ? (
        <div className="spo-target">
          <span>Service cost goes to {value.salesOrder && <b className="mono">{value.salesOrder.number}</b>}{value.salesOrder && value.workOrder ? " / " : ""}{value.workOrder && <b className="mono">{value.workOrder.number}</b>} — it shows on that order's costing and profit.</span>
          <button className="btn btn--ghost btn--sm" onClick={() => onChange(null)} aria-label="Unlink the order"><X size={13} /> Unlink</button>
        </div>
      ) : (
        <>
          <p className="muted" style={{ marginTop: 0 }}>Link the sales order or work order the service is for — e.g. job work on a WO's parts, or installation for an SO — so its cost is counted in that order's profit. Leave it empty for general services.</p>
          <label className="spo-search">
            <Search size={14} aria-hidden="true" />
            <input className="input" aria-label="Search sales or work orders" placeholder="SO / WO number, customer or product…" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
          {found && (
            <div className="spo-results">
              {found.workOrders.map((w) => (
                <button type="button" key={w._id} className="spo-result" onClick={() => onChange({ workOrder: { _id: w._id, number: w.number }, salesOrder: w.salesOrder || undefined })}>
                  <span className="pc-tag">WO</span><b className="mono">{w.number}</b>
                  <span className="muted">{w.item ? `${w.item.name} × ${fmtNum(w.quantity)}` : ""}{w.salesOrder ? ` · ${w.salesOrder.number}` : ""} · {String(w.status).toLowerCase().replace(/_/g, " ")}</span>
                </button>
              ))}
              {found.salesOrders.map((o) => (
                <button type="button" key={o._id} className="spo-result" onClick={() => onChange({ salesOrder: { _id: o._id, number: o.number } })}>
                  <span className="pc-tag">SO</span><b className="mono">{o.number}</b>
                  <span className="muted">{o.customer || ""} · {String(o.status).toLowerCase().replace(/_/g, " ")}</span>
                </button>
              ))}
              {!found.workOrders.length && !found.salesOrders.length && <p className="muted" style={{ margin: 0 }}>No open sales or work order matches “{q}”.</p>}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

function OverrideModal({ line, current, itemRate, onClose, onSave }) {
  const [rate, setRate] = useState("");
  const [reason, setReason] = useState("");
  useEffect(() => { setRate(current?.rate != null ? String(current.rate) : ""); setReason(current?.reason || ""); }, [line]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = Number(rate);
  const ok = rate !== "" && n >= 0 && n <= 40 && reason.trim().length >= 5;
  return (
    <Modal open={Boolean(line)} onClose={onClose} title={<span><ShieldCheck size={16} style={{ verticalAlign: -3 }} /> Override GST</span>}
      footer={<>
        {current && <button className="btn btn--ghost" onClick={() => onSave(null)}>Use the Item Master rate</button>}
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-signal" disabled={!ok} onClick={() => onSave({ rate: n, reason: reason.trim() })}>Apply override</button>
      </>}>
      <p className="muted" style={{ marginTop: 0 }}>{line?._label}. Item Master rate: <b>{itemRate != null ? `${itemRate}%` : "not set"}</b>. The override, its reason and who made it are stored on the PO line and in the audit log.</p>
      <Field label="GST rate on this order (%) *"><TextInput type="number" min="0" max="40" step="any" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} /></Field>
      <Field label="Reason *" hint="At least 5 characters — e.g. concessional rate certificate number."><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  );
}

