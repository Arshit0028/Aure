import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, CircleAlert, ClipboardList, Send, ShoppingCart, Truck, XCircle, Plus, Trash2, Layers, Calculator, Pencil, PackageSearch } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { get, post, put } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, StatusPill, Modal, Field, TextInput, TextArea, Drawer, fmtDate, fmtDateTime, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import BusinessDocuments from "../../components/BusinessDocuments.jsx";
import DocumentExchange from "../../components/DocumentExchange.jsx";
import InquiryCoordination from "../../components/InquiryCoordination.jsx";
import ProductPicker from "../../components/ProductPicker.jsx";
import { useRunner, TextDialog } from "../o2c/common.jsx";
import { DesignWorkPanel } from "../design/designWork.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";

/**
 * An order inquiry (/sales/inquiries/:id, and /design/inquiries/:id for Design) — the customer's
 * requirement worked with Design before there is an order:
 *
 *   Sales writes it and sends it to Design → the Design Head assigns an engineer → the engineer
 *   settles each line's product and BOM and has it costed → drawings / GTP go to the customer
 *   through Sales, revised until approved → Sales converts it into the sales order in one click.
 *
 * Sales sees each line's approved price and floor, never the cost. Every rule is the server's
 * (services/orderInquiry.js, services/designWork.js); this screen shows what it allows.
 */

export const STATUS_TONE = { DRAFT: "neutral", WITH_DESIGN: "signal", IN_DESIGN: "info", CUSTOMER_REVIEW: "signal", REVISION: "warn", APPROVED: "ok", CONVERTED: "ok", LOST: "neutral", CANCELLED: "neutral" };
const PRIORITY_TONE = { NORMAL: "neutral", HIGH: "warn", URGENT: "alert" };
const LINES = [
  { key: "TRANSFORMER", label: "Transformer" }, { key: "CSS", label: "CSS (Compact Sub-Station)" }, { key: "HT_PANEL", label: "HT Panel" },
  { key: "LT_PANEL", label: "LT Panel" }, { key: "BUS_DUCT", label: "Bus Duct" }, { key: "MEDICAL", label: "Medical Equipment" },
  { key: "POWDER_COATING", label: "Powder Coating" }, { key: "OTHER", label: "Other" },
];
const blankLine = () => ({ key: Math.random().toString(36).slice(2), description: "", quantity: 1, uom: "NOS", specification: "", product: null });

/* ------------------------------------------------------------------ the form */

function InquiryForm({ initial = {}, linesEditable = true, busy, onSubmit, onCancel, submitLabels }) {
  const { data: customers } = useResource("/masters/customers", { limit: 500 });
  const [f, setF] = useState(() => ({
    title: initial.title || "", customer: initial.customer?._id || "", customerName: initial.customerName || "", contactName: initial.contactName || "", contactPhone: initial.contactPhone || "",
    productLine: initial.productLine?.key || "", priority: initial.priority || "NORMAL", requiredBy: initial.requiredBy ? String(initial.requiredBy).slice(0, 10) : "",
    requirements: initial.requirements || "", specifications: initial.specifications || "", technicalHeader:initial.technicalHeader||{},
  }));
  const [lines, setLines] = useState(() => (initial.lines?.length ? initial.lines.map((l) => ({ key: l._id, _id: l._id, description: l.description, quantity: l.quantity, uom: l.uom || "NOS", specification: l.specification || "", product: l.product })) : [blankLine()]));
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));
  const setLine = (i, patch) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  /* Product Master only (round 67): every line is a product chosen from the master; the description is optional. */
  const valid = f.title.trim().length >= 3 && (f.customer || f.customerName.trim()) && lines.every((l) => l.product && Number(l.quantity) > 0);
  const payload = (send) => ({
    ...f, customer: f.customer || null, customerName: f.customer ? undefined : f.customerName, requiredBy: f.requiredBy || null, productLine: f.productLine || null,
    ...(linesEditable ? { lines: lines.map((l) => ({ _id: l._id, description: l.description, quantity: Number(l.quantity), uom: l.uom, specification: l.specification, product: l.product?._id || null })) } : {}),
    sendToDesign: send || undefined,
  });
  return (
    <div className="inq-form">
      <div className="inq-grid">
        <Field label="What the customer asks for *"><TextInput value={f.title} maxLength={200} onChange={set("title")} placeholder="e.g. 2 × 630 kVA transformers for a solar park" /></Field>
        <Field label="Customer" hint={f.customer ? undefined : "From the Customer Master — or type the name below until they are on it"}>
          <select className="input" value={f.customer} onChange={set("customer")}>
            <option value="">Not on the Customer Master yet</option>
            {(customers || []).map((c) => <option key={c._id} value={c._id}>{c.name}{c.code ? ` (${c.code})` : ""}</option>)}
          </select>
        </Field>
        {!f.customer && <Field label="Customer name"><TextInput value={f.customerName} onChange={set("customerName")} /></Field>}
        <Field label="Product line" hint="Routes it to the right Design engineers; taken from the products once Design chooses them">
          <select className="input" value={f.productLine} onChange={set("productLine")}>
            <option value="">Choose…</option>
            {LINES.map((l) => <option key={l.key} value={l.key}>{l.label}</option>)}
          </select>
        </Field>
        <Field label="Priority"><select className="input" value={f.priority} onChange={set("priority")}>{["NORMAL", "HIGH", "URGENT"].map((p) => <option key={p} value={p}>{p[0] + p.slice(1).toLowerCase()}</option>)}</select></Field>
        <Field label="Customer needs it by"><TextInput type="date" value={f.requiredBy} onChange={set("requiredBy")} /></Field>
        <Field label="Contact person"><TextInput value={f.contactName} onChange={set("contactName")} /></Field>
        <Field label="Contact phone"><TextInput value={f.contactPhone} onChange={set("contactPhone")} /></Field>
      </div>
      <div className="inq-grid">{[["rating","kVA rating"],["voltageRatio","Voltage ratio"],["vectorGroup","Vector group"],["cooling","Cooling"],["tapChanger","Tap changer"],["standard","Standard (IS / IEC)"],["losses","Losses"],["impedance","Impedance"]].map(([k,label])=><Field key={k} label={label+" *"}><TextInput value={f.technicalHeader[k]||""} onChange={e=>setF(s=>({...s,technicalHeader:{...s.technicalHeader,[k]:e.target.value}}))}/></Field>)}</div><p className="twr-small muted">For non-applicable specifications, enter N/A with the reason; do not invent ratings.</p>
      <Field label="Requirement" hint="What the customer wants, in their words: ratings, standards, site conditions, delivery"><TextArea rows={4} value={f.requirements} onChange={set("requirements")} /></Field>
      <Field label="Technical specification"><TextArea rows={3} value={f.specifications} onChange={set("specifications")} /></Field>
      <div className="twr-sub">Lines</div>
      {!linesEditable ? <p className="twr-muted twr-small">Lines change while the inquiry is a draft, or when the customer asked for changes.</p> : (
        <div className="inq-lines">
          {lines.map((l, i) => (
            <div key={l.key} className="inq-line">
              <Field label={`Line ${i + 1} — product *`} hint={l.product ? undefined : "From the Product Master — a line cannot be typed in"}>
                <div className="inq-pick">
                  {l.product ? <span className="inq-chip">{l.product.sku || ""} {l.product.name || ""}<button type="button" className="btn btn--ghost btn--sm" onClick={() => setLine(i, { product: null })} aria-label={`Change the product of line ${i + 1}`}>×</button></span> : <ProductPicker label="Choose the product…" onPick={(p) => setLine(i, { product: p, description: l.description || p.name, uom: p.uom?.code || l.uom, specification:l.specification||p.specifications||"" })} />}
                </div>
              </Field>
              <Field label="Quantity *"><TextInput numeric inputMode="decimal" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} aria-label={`Line ${i + 1} quantity`} /></Field>
              <Field label="Unit"><TextInput value={l.uom} maxLength={20} onChange={(e) => setLine(i, { uom: e.target.value })} /></Field>
              <Field label="Description on the inquiry" hint="Optional — the product's name if left blank"><TextInput value={l.description} maxLength={300} onChange={(e) => setLine(i, { description: e.target.value })} placeholder={l.product ? l.product.name : ""} /></Field>
              <Field label="Line specification"><TextInput value={l.specification} onChange={(e) => setLine(i, { specification: e.target.value })} /></Field>
              {lines.length > 1 && <button type="button" className="btn btn--ghost btn--sm inq-line__del" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label={`Remove line ${i + 1}`}><Trash2 size={14} /></button>}
            </div>
          ))}
          <button type="button" className="btn btn--sm" onClick={() => setLines((ls) => [...ls, blankLine()])}><Plus size={14} /> Add a line</button>
        </div>
      )}
      <div className="inq-form__bar">
        {onCancel && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
        <button type="button" className="btn" disabled={busy || !valid} onClick={() => onSubmit(payload(false))}>{submitLabels?.[0] || "Save"}</button>
        {submitLabels?.[1] && <button type="button" className="btn btn--primary" disabled={busy || !valid || !f.requiredBy || !["rating","voltageRatio","vectorGroup","cooling","tapChanger","standard","losses","impedance"].every(k=>String(f.technicalHeader[k]||"").trim())} onClick={() => onSubmit(payload(true))}><Send size={14} /> {submitLabels[1]}</button>}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ dialogs */

function LineDesignDialog({ inquiryId, line, busy, onClose, onDone }) {
  const [bomList, setBomList] = useState(null);
  const [mode, setMode] = useState(line.bom ? "BOM" : line.noBomReason ? "NONE" : "BOM");
  const [bom, setBom] = useState(line.bom?._id || "");
  const [reason, setReason] = useState(line.noBomReason || "");
  const [product, setProduct] = useState(line.product);
  const [saving, setSaving] = useState(false);
  const base = `/design/inquiries/${inquiryId}/lines/${line._id}`;
  const loadBoms = () => get(`${base}/boms`, null, { silent: true }).then((r) => setBomList(r.data || [])).catch(() => setBomList([]));
  useEffect(() => { if (line.product) loadBoms(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const pickProduct = async (p) => {
    setSaving(true);
    try { await put(base, { product: p._id }, { notify: `${p.sku} chosen for the line` }); setProduct(p); setBom(""); await loadBoms(); onDone(false); } catch { /* toast shown */ } finally { setSaving(false); }
  };
  const save = async () => {
    setSaving(true);
    try { await put(base, mode === "BOM" ? { bom } : { bom: null, noBomReason: reason.trim() }, { notify: mode === "BOM" ? "BOM set for the line" : "Recorded: no BOM" }); onDone(true); } catch { /* toast shown */ } finally { setSaving(false); }
  };
  const ok = mode === "BOM" ? Boolean(bom) : reason.trim().length >= 5;
  return (
    <Modal open onClose={onClose} title={`Product and BOM — ${line.description}`}
      footer={<><button className="btn" onClick={onClose}>Close</button><button className="btn btn--primary" disabled={busy || saving || !product || !ok} onClick={save}>{saving ? "Saving…" : "Save"}</button></>}>
      <Field label="Product Master product">
        <div className="inq-pick">
          {product ? <span className="inq-chip">{product.sku} {product.name}</span> : <span className="o2c-muted">Not chosen yet</span>}
          <ProductPicker scope="bom" master label={product ? "Change…" : "Choose the product…"} onPick={pickProduct} />
        </div>
      </Field>
      {product && (
        <>
          <div className="dw-choice" role="radiogroup" aria-label="BOM">
            <label className={mode === "BOM" ? "is-on" : ""}><input type="radio" checked={mode === "BOM"} onChange={() => setMode("BOM")} /> Built to a BOM</label>
            <label className={mode === "NONE" ? "is-on" : ""}><input type="radio" checked={mode === "NONE"} onChange={() => setMode("NONE")} /> No BOM (bought out, service…)</label>
          </div>
          {mode === "BOM" ? (
            <Field label="BOM" hint="Only an approved BOM lets the inquiry become an order; a draft can be chosen while you design">
              {bomList == null ? <p className="o2c-muted">Loading BOMs…</p> : !bomList.length ? <div className="o2c-note">This product has no BOM yet — create it under Design › Bills of material, then choose it here.</div> : (
                <select className="input" value={bom} onChange={(e) => setBom(e.target.value)}>
                  <option value="">Choose…</option>
                  {bomList.map((b) => <option key={b._id} value={b._id}>{b.code} v{b.version} — {b.status.toLowerCase().replace("_", " ")}{b.isDefault ? " · default" : ""}</option>)}
                </select>
              )}
            </Field>
          ) : <Field label="Why there is no BOM *"><TextInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Bought out from the OEM; service; …" /></Field>}
        </>
      )}
    </Modal>
  );
}

function BomLinesDrawer({ inquiryId, line, onClose }) {
  const { data, loading, error } = useResource(`/sales/inquiries/${inquiryId}/lines/${line._id}/bom`);
  return (
    <Drawer open onClose={onClose} title={`BOM — ${line.description}`} subtitle={data?.bom ? `${data.bom.code} v${data.bom.version} · ${data.bom.status.toLowerCase()} · per ${data.bom.perQuantity} unit` : undefined}>
      {loading && !data ? <Skeleton height={160} /> : error ? <div className="o2c-note">{error.message}</div> : !data?.bom ? <p className="o2c-muted">{data?.noBomReason ? `No BOM: ${data.noBomReason}` : "Design has not set a BOM for this line yet."}</p> : (
        <table className="twr-table">
          <thead><tr><th>Component</th><th className="num">Quantity</th><th>Unit</th><th className="num">Scrap %</th></tr></thead>
          <tbody>{data.components.map((c, i) => (
            <tr key={i}><td data-label="Component"><b>{c.sku}</b><div className="twr-small">{c.name}</div></td><td data-label="Quantity" className="num">{fmtNum(c.quantity, 3)}</td><td data-label="Unit">{c.uom || "—"}</td><td data-label="Scrap %" className="num">{fmtNum(c.scrapPct, 1)}</td></tr>
          ))}</tbody>
        </table>
      )}
      <p className="twr-muted twr-small">Components and quantities only — material rates and costs stay with Design's costing.</p>
    </Drawer>
  );
}

function PricesDialog({ title, intro, inquiry, direct, busy, onClose, onSubmit }) {
  const [rows, setRows] = useState(() => inquiry.lines.map((l) => ({ lineId: l._id, rate: l.costing?.approvedPrice ?? "", discountPercent: "" })));
  const [po, setPo] = useState({ customerPoNumber: "", customerPoDate: "", deliveryDate: inquiry.requiredBy ? String(inquiry.requiredBy).slice(0, 10) : "" });
  const [reason, setReason] = useState("");
  const value = rows.reduce((t, r, i) => t + Number(r.rate || 0) * (1 - Number(r.discountPercent || 0) / 100) * Number(inquiry.lines[i].quantity || 0), 0);
  const problems = rows.map((r, i) => {
    const l = inquiry.lines[i];
    const net = Number(r.rate || 0) * (1 - Number(r.discountPercent || 0) / 100);
    if (!(Number(r.rate) > 0)) return "Give the rate";
    if (l.costing?.minimumPrice != null && net < l.costing.minimumPrice) return `Below the floor of ${fmtMoney(l.costing.minimumPrice)}`;
    return null;
  });
  const ok = problems.every((p) => !p) && (!direct || reason.trim().length >= 10);
  return (
    <Modal open onClose={onClose} title={title} width={760}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className={`btn ${direct ? "btn--danger" : "btn--primary"}`} disabled={busy || !ok} onClick={() => onSubmit({ lines: rows.map((r) => ({ lineId: r.lineId, rate: r.rate === "" ? undefined : Number(r.rate), discountPercent: r.discountPercent === "" ? undefined : Number(r.discountPercent) })), ...po, reason: reason.trim() || undefined })}>{busy ? "Working…" : direct ? "Forward to Production" : "Create the sales order"}</button></>}>
      {intro && <p className="o2c-muted" style={{ marginTop: 0 }}>{intro}</p>}
      <table className="twr-table">
        <thead><tr><th>Line</th><th className="num">Qty</th><th className="num">Approved price</th><th className="num">Rate</th><th className="num">Disc. %</th></tr></thead>
        <tbody>{inquiry.lines.map((l, i) => (
          <tr key={l._id}>
            <td data-label="Line"><b>{l.product?.sku || "—"}</b><div className="twr-small">{l.description}</div>{problems[i] && <div className="dw-why">{problems[i]}</div>}</td>
            <td data-label="Qty" className="num">{fmtNum(l.quantity, 2)} {l.uom}</td>
            <td data-label="Approved price" className="num">{l.costing?.approvedPrice != null ? <>{fmtMoney(l.costing.approvedPrice)}<div className="twr-muted twr-small">floor {fmtMoney(l.costing.minimumPrice)}</div></> : <span className="twr-muted">not costed</span>}</td>
            <td data-label="Rate" className="num"><input className="input inq-num" inputMode="decimal" value={rows[i].rate} onChange={(e) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, rate: e.target.value } : r)))} aria-label={`Rate for ${l.description}`} /></td>
            <td data-label="Disc. %" className="num"><input className="input inq-num" inputMode="decimal" value={rows[i].discountPercent} onChange={(e) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, discountPercent: e.target.value } : r)))} aria-label={`Discount for ${l.description}`} /></td>
          </tr>
        ))}</tbody>
      </table>
      <p className="inq-total">Order value before tax: <b>{fmtMoney(value)}</b></p>
      <div className="inq-grid">
        <Field label="Customer PO number" hint="Optional now — the PO is filed and reviewed on the order before it is confirmed"><TextInput value={po.customerPoNumber} onChange={(e) => setPo((s) => ({ ...s, customerPoNumber: e.target.value }))} /></Field>
        <Field label="PO date"><TextInput type="date" value={po.customerPoDate} onChange={(e) => setPo((s) => ({ ...s, customerPoDate: e.target.value }))} /></Field>
        <Field label="Delivery date"><TextInput type="date" value={po.deliveryDate} onChange={(e) => setPo((s) => ({ ...s, deliveryDate: e.target.value }))} /></Field>
      </div>
      {direct && <Field label="Why Design is skipped *" hint="At least 10 characters — kept on the order, in its history and in the audit log"><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>}
    </Modal>
  );
}

/* ------------------------------------------------------------------ the page */

export default function InquiryDetail({ side = "sales", create = false }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const seesCost = can("costing.update") || can("costing.approve") || can("profit.read");
  const designSide = side === "design";
  const [params]=useSearchParams();const leadId=create?params.get("lead"):null;
  const {data:leadContext,loading:leadLoading,error:leadError}=useResource(leadId?`/sales/inquiries/by-lead/${leadId}`:null);
  const url = designSide ? `/design/inquiries/${id}` : `/sales/inquiries/${id}`;
  const { data: d, loading, error, reload } = useResource(create ? null : url, null, { skip: create, live: ["OrderInquiry"] });
  const { busy, run } = useRunner(reload);
  const [dlg, setDlg] = useState(null);
  const back = designSide ? <Link to="/design/workspace" className="dsk-back"><ArrowLeft size={13} /> Design inquiries</Link> : <Link to="/sales/inquiries" className="dsk-back"><ArrowLeft size={13} /> Order inquiries</Link>;

  if (create) {
    if(!leadId)return <Panel title="Start from a Sales lead"><p>Create a single Design inquiry from the customer lead, or open an existing inquiry from the tracking list.</p><Link className="btn btn--primary" to="/sales/leads">Open leads</Link> <Link className="btn" to="/sales/inquiries">Existing inquiries</Link></Panel>;
    if(leadLoading&&!leadContext)return <Skeleton height={220}/>;
    if(leadError||!leadContext)return <Panel title="Lead unavailable"><p role="alert">{leadError?.message||"Could not read the lead."}</p><Link to="/sales/leads">Back to leads</Link></Panel>;
    if(leadContext.rows.length)return <Panel title="Existing Design inquiry"><p>Continue the existing request instead of creating a duplicate.</p>{leadContext.rows.map(r=><p key={r._id}><Link to={`/sales/inquiries/${r._id}`}>{r.number} · {r.title}</Link> · {r.status}</p>)}<Link to={`/sales/leads/${leadId}`}>Back to lead</Link></Panel>;
    const source=leadContext.lead;
    return (
      <>
        <PageHeader eyebrow={back} title="New Design inquiry" subtitle={`From lead ${source.number} · add requirements, request costing and documents in one place.`} />
        <Panel title="The requirement">
          <InquiryForm key={leadId} initial={{title:source.title||source.companyName||"",customer:source.customer,customerName:source.companyName||"",contactName:source.contactName,contactPhone:source.phone||source.mobile}} busy={busy} submitLabels={["Save as draft", "Save and send to Design"]} onCancel={() => navigate(`/sales/leads/${leadId}`)}
            onSubmit={(body) => run(async () => { const { data } = await post("/sales/inquiries", {...body,lead:leadId}, { notify: body.sendToDesign ? "Inquiry sent to Design" : "Inquiry saved" }); navigate(`/sales/inquiries/${data._id}`); })} />
        </Panel>
      </>
    );
  }
  if (loading && !d) return <Skeleton height={360} />;
  if (error && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This inquiry could not be loaded."}</div>;
  if (!d) return null;

  const act = (u, body, notify) => run(() => post(u, body, { notify }), { close: () => setDlg(null) });
  const sales = `/sales/inquiries/${id}`;
  const design = `/design/inquiries/${id}`;
  const open = !["CONVERTED", "LOST", "CANCELLED"].includes(d.status);
  const canRequestCosting = d.can.work && d.lines.some((l) => !l.costing || ["REJECTED", "CANCELLED"].includes(l.costing.status));

  return (
    <>
      <PageHeader eyebrow={back}
        title={<>{d.number}<span className="o2c-head-pills"><StatusPill value={d.statusLabel} tone={STATUS_TONE[d.status]} />{d.priority !== "NORMAL" && <StatusPill value={d.priority.toLowerCase()} tone={PRIORITY_TONE[d.priority]} />}</span></>}
        subtitle={`${d.title} · ${d.customerName || "customer not set"}${d.productLine ? ` · ${d.productLine.label}` : ""}${d.owner ? ` · ${d.owner.name}` : ""}${d.requiredBy ? ` · needed by ${fmtDate(d.requiredBy)}` : ""}`}
        actions={<>
          {d.salesOrder && <Link className="btn btn--primary" to={`/sales/orders/${d.salesOrder._id}`}><ShoppingCart size={14} aria-hidden="true" /> {d.salesOrder.number}</Link>}
          {!designSide && d.can.sendToDesign && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "send" })}><Send size={14} aria-hidden="true" /> Request costing / design</button>}
          {!designSide && d.can.convert && !d.quotation && <button className="btn btn--primary" disabled={busy || d.readiness.length > 0} title={d.readiness.length ? "See what is still needed" : undefined} onClick={() => setDlg({ k: "convert" })}><ShoppingCart size={14} aria-hidden="true" /> Convert to sales order</button>}
          {d.can.directForward && !d.quotation && <button className="btn btn--ghost" disabled={busy} onClick={() => setDlg({ k: "forward" })}><Truck size={14} aria-hidden="true" /> Forward to Production…</button>}
          {!designSide && d.can.close && <button className="btn btn--ghost" disabled={busy} onClick={() => setDlg({ k: "close" })}><XCircle size={14} aria-hidden="true" /> Lost / cancel…</button>}
        </>} />

      {d.directForward && <div className="o2c-note" role="note"><b>Forwarded straight to Production by {d.directForward.byName}</b> ({fmtDate(d.directForward.at)}): {d.directForward.reason}</div>}
      {d.closedReason && <div className="o2c-note" role="note"><b>{d.statusLabel}:</b> {d.closedReason}</div>}
      {open && d.status !== "DRAFT" && d.readiness.length > 0 && (
        <div className="inq-ready" role="note">
          <b>Before it becomes an order</b>
          <ul>{d.readiness.map((b, i) => <li key={i}>{b.message}</li>)}</ul>
        </div>
      )}
      {open && d.status === "APPROVED" && d.readiness.length === 0 && !designSide && <div className="inq-ready is-ok" role="note"><b>Ready.</b> The customer approved the design and every line has its approved price — convert it into the sales order.</div>}

      <div className="twr-grid">
        <Panel title="The requirement" actions={!designSide && d.can.edit ? <button className="btn btn--sm" onClick={() => setDlg({ k: "edit" })}><Pencil size={13} /> Edit</button> : null}>
          <dl className="twr-facts">
            <div className="twr-fact"><dt>Customer</dt><dd>{d.customer ? d.customer.name : d.customerName || "—"}{!d.customer && d.customerName ? <span className="o2c-muted"> (not on the Customer Master yet)</span> : null}</dd></div>
            <div className="twr-fact"><dt>Contact</dt><dd>{[d.contactName, d.contactPhone].filter(Boolean).join(" · ") || "—"}</dd></div>
            <div className="twr-fact"><dt>Division</dt><dd>{d.division || "—"}</dd></div>
            <div className="twr-fact"><dt>With Design since</dt><dd>{d.sentToDesign ? `${fmtDate(d.sentToDesign.at)} · ${d.sentToDesign.byName || ""}` : "Not sent yet"}</dd></div>
          </dl>
          {d.requirements && <><div className="twr-sub">Requirement</div><p className="inq-text">{d.requirements}</p></>}
          {d.specifications && <><div className="twr-sub">Specification</div><p className="inq-text">{d.specifications}</p></>}
        </Panel>

        <div className="inq-wide"><Panel title="Lines — product, BOM and price" actions={<>
          {designSide && seesCost && d.lines.some((l) => l.costing) && <Link className="btn btn--sm btn--ghost" to={`/costing/inquiries/${id}`}><ClipboardList size={13} /> Costing summary</Link>}
          {canRequestCosting && <button className="btn btn--sm" disabled={busy} onClick={() => run(() => post(`${design}/costing`, {}, { notify: "Sent to the costing desk" }))}><Calculator size={13} /> Have it costed</button>}
        </>}>
          <table className="twr-table">
            <thead><tr><th>Line</th><th className="num">Qty</th><th>Product</th><th>BOM</th><th className="num">Approved price</th><th /></tr></thead>
            <tbody>{d.lines.map((l) => (
              <tr key={l._id}>
                <td data-label="Line"><b>{l.description}</b>{l.specification && <div className="twr-small twr-muted">{l.specification}</div>}</td>
                <td data-label="Qty" className="num">{fmtNum(l.quantity, 2)} {l.uom}</td>
                <td data-label="Product">{l.product ? <>{l.product.sku}<div className="twr-small twr-muted">{l.product.name}</div></> : <span className="twr-muted">Design chooses</span>}</td>
                <td data-label="BOM">{l.bom ? `${l.bom.code} v${l.bom.version}` : l.noBomReason ? <span className="twr-muted">None — {l.noBomReason}</span> : <span className="twr-muted">—</span>}</td>
                <td data-label="Approved price" className="num">{l.costing?.approvedPrice != null ? <>{fmtMoney(l.costing.approvedPrice)}<div className="twr-small twr-muted">floor {fmtMoney(l.costing.minimumPrice)} · {l.costing.number}</div></> : l.costing ? <span className="twr-muted">{l.costing.number} · {String(l.costing.status || "").toLowerCase().replace("_", " ")}</span> : <span className="twr-muted">not costed</span>}</td>
                <td data-label="">
                  <div className="twr-links">
                    {d.can.work && <button className="btn btn--sm" disabled={busy} onClick={() => setDlg({ k: "line", line: l })}><PackageSearch size={13} /> Product &amp; BOM</button>}
                    {!designSide && l.bom && <button className="btn btn--sm btn--ghost" onClick={() => setDlg({ k: "bom", line: l })}><Layers size={13} /> BOM lines</button>}
                    {designSide && l.costing?._id && can("costing.read") && <Link className="btn btn--sm btn--ghost" to={`/costing/requests/${l.costing._id}`}>Costing</Link>}
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table>
          {d.lines.length > 0 && d.lines.every((l) => l.costing?.approvedPrice != null) && <p className="inq-total">Value at approved prices: <b>{fmtMoney(d.lines.reduce((t, l) => t + l.costing.approvedPrice * l.quantity, 0))}</b> before tax</p>}
          {!designSide && <p className="twr-muted twr-small">Prices come from Design's costing desk once approved — the price and the floor you may not go below; costs stay with Design.</p>}
        </Panel></div>

        <DesignWorkPanel kind="inquiry" id={id} work={d.design} approval={d.approval} busy={busy} run={run}
          can={{ assign: d.can.assign, work: d.can.work, decide: d.can.decide && !designSide, waive: d.can.waive }}
          urls={{ assign: `${design}/assign`, start: `${design}/start`, send: `${design}/send-for-approval`, decide: `${sales}/customer-decision`, waive: `${design}/waive` }} />

        <InquiryCoordination inquiry={d} designSide={designSide} busy={busy} run={run} />

        <BusinessDocuments entityType="OrderInquiry" entityId={id} title="Enquiry, specification, drawings and GTP" onChanged={reload} />

        <DocumentExchange entityType="OrderInquiry" entityId={id} side={designSide ? "DESIGN" : "SALES"} />

        <Panel title="History">
          {!d.history.length ? <p className="twr-empty">Nothing recorded yet.</p> : (
            <ol className="twr-history">{d.history.map((h, i) => <li key={i}>{h.action.toLowerCase().replace(/_/g, " ")}{h.note ? ` — ${h.note}` : ""}<div className="twr-muted twr-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></li>)}</ol>
          )}
        </Panel>
      </div>

      {dlg?.k === "edit" && (
        <Modal open onClose={() => setDlg(null)} title={`Edit ${d.number}`} width={860}>
          <InquiryForm initial={d} linesEditable={d.can.editLines} busy={busy} submitLabels={["Save"]} onCancel={() => setDlg(null)}
            onSubmit={(body) => run(() => put(sales, { ...body, sendToDesign: undefined }, { notify: "Inquiry saved" }), { close: () => setDlg(null) })} />
        </Modal>
      )}
      {dlg?.k === "send" && <TextDialog title="Send to Design" intro="The Design Head is told and assigns an engineer. Attach the customer's enquiry and specification first if you have them." label="Note for Design" busy={busy} onClose={() => setDlg(null)} confirmLabel="Send to Design" onSubmit={(v) => act(`${sales}/send-to-design`, { note: v || undefined }, "Sent to Design")} />}
      {dlg?.k === "line" && <LineDesignDialog inquiryId={id} line={dlg.line} busy={busy} onClose={() => setDlg(null)} onDone={(close) => { reload(); if (close) setDlg(null); }} />}
      {dlg?.k === "bom" && <BomLinesDrawer inquiryId={id} line={dlg.line} onClose={() => setDlg(null)} />}
      {dlg?.k === "convert" && <PricesDialog title={`Convert ${d.number} into a sales order`} intro="Customer, lines, approved prices with their costing, the BOM per line, the documents with the customer's approval and the design history go with it. The order then follows the usual review and confirmation." inquiry={d} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => run(async () => { const { data } = await post(`${sales}/convert`, b, { notify: "Sales order created" }); navigate(`/sales/orders/${data.order._id}`); }, { close: () => setDlg(null) })} />}
      {dlg?.k === "forward" && <PricesDialog direct title={`Forward ${d.number} straight to Production`} intro="For when Design is not available: the inquiry becomes a sales order without the design steps and goes to Production as soon as Sales confirms it. Give the rate for each line." inquiry={d} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => run(async () => { const { data } = await post(`${sales}/direct-forward`, b, { notify: "Order created — it goes to Production on confirmation" }); navigate(`/sales/orders/${data.order._id}`); }, { close: () => setDlg(null) })} />}
      {dlg?.k === "close" && <CloseDialog busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${sales}/close`, b, b.mode === "LOST" ? "Inquiry marked lost" : "Inquiry cancelled")} />}
    </>
  );
}

function CloseDialog({ busy, onClose, onSubmit }) {
  const [mode, setMode] = useState("LOST");
  const [reason, setReason] = useState("");
  return (
    <Modal open onClose={onClose} title="Close the inquiry"
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--danger" disabled={busy || reason.trim().length < 5} onClick={() => onSubmit({ mode, reason: reason.trim() })}>{mode === "LOST" ? "Mark lost" : "Cancel it"}</button></>}>
      <div className="dw-choice" role="radiogroup" aria-label="How">
        <label className={mode === "LOST" ? "is-on" : ""}><input type="radio" checked={mode === "LOST"} onChange={() => setMode("LOST")} /> Lost to a competitor / no order</label>
        <label className={mode === "CANCELLED" ? "is-on" : ""}><input type="radio" checked={mode === "CANCELLED"} onChange={() => setMode("CANCELLED")} /> Cancelled</label>
      </div>
      <Field label="Reason *" hint="At least 5 characters. Costing not yet sent for it is withdrawn."><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  );
}
