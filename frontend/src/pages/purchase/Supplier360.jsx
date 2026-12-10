import { useEffect, useState, useRef } from "react";
import { useLive } from "../../api/hooks.js";
import { api, post, getWorkingPlant } from "../../api/client.js";
import { Link, useParams } from "react-router-dom";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, CircleAlert, Eye, EyeOff, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { RecordDrawer } from "../ResourcePage.jsx";
import { RESOURCES } from "../../config/resources.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { PageHeader, Panel, Field, TextInput, TextArea, Modal, EmptyState, TableSkeleton, StatusPill, fmtDate, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { P2P, MATCH_LABEL, errText } from "./p2p.js";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";
import "../../styles/supplierImport.css";

/**
 * Purchase › Supplier 360.
 *
 * One supplier, from its own records: the items it is approved for, every PO
 * (from requisitions or manual), receipts, cancelled balances, bills, payments.
 *
 * The money position keeps three things apart:
 *   open PO commitment   still to be delivered on issued POs (not a liability)
 *   received, not billed goods in, invoice not yet booked
 *   unpaid bills         posted bills not yet paid — the payable
 * "Ledger" is the supplier's running balance on the books, shown for checking.
 */
const TABS = [["items", "Items"], ["pos", "Purchase orders"], ["receipts", "Receipts"], ["cancel", "Cancelled balances"], ["bills", "Bills"], ["payments", "Payments"]];

export default function Supplier360() {
  const { id } = useParams();
  const { can, user } = useAuth();
  const toast = useToast();
  const reduce = useReducedMotion();
  const mayMap = can("purchase.update", "purchase.approve", "inventory.update");
  const [d, setD] = useState(null);
  const [err, setErr] = useState(null);
  const [tab, setTab] = useState("items");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [editing, setEditing] = useState(false);
  const [regNote,setRegNote]=useState("");const [regBusy,setRegBusy]=useState(false);
  const regManager=(user?.roleCodes||[]).some(r=>["PURCHASE_MANAGER","ADMIN","MANAGEMENT"].includes(r))&&can("purchase.approve");
  const registration=async action=>{setRegBusy(true);try{await post("/masters/suppliers/"+id+"/registration",{action,note:regNote});setRegNote("");await load();}catch(e){toast.error(errText(e));}finally{setRegBusy(false);}};
  const mayEdit = can("purchase.update", "admin.update");
  const seq=useRef(0);
  const load=()=>{const n=++seq.current;return P2P.supplier360(id).then(r=>{if(n===seq.current){setD(r.data);setErr(null);}}).catch(e=>{if(n===seq.current)setErr(errText(e));});};
  const scope=String(getWorkingPlant()||"all");
  useEffect(()=>{setD(null);load();return()=>{seq.current++;};},[id,scope]); // eslint-disable-line react-hooks/exhaustive-deps
  useLive(["Grn","PurchaseOrder","Item"],()=>{if(!adding&&!removing&&!editing)load();});

  if (err && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {err} <button className="btn btn--sm" onClick={load}>Retry</button></div>;
  if (!d) return <TableSkeleton rows={8} cols={5} />;
  const s = d.supplier; const p = d.position;
  const count = { items: d.items.length, pos: d.purchaseOrders.length, receipts: d.receipts.length, cancel: d.cancellations.length, bills: d.bills.length, payments: d.payments.length };

  return (
    <>
      <Link to="/purchase/suppliers" className="dsk-back muted"><ArrowLeft size={14} /> Suppliers</Link>
      <PageHeader eyebrow="Supplier 360" title={s.name}
        subtitle={[s.code, s.gstin ? `GSTIN ${s.gstin}` : "no GSTIN", s.city, s.paymentTermDays != null ? `${s.paymentTermDays} days credit` : null].filter(Boolean).join(" · ")}
        actions={<>
          {s.isActive === false && <span className="pill pill--muted">Inactive</span>}
          {mayEdit && <button className="btn" onClick={() => setEditing(true)}><Pencil size={14} /> Edit details</button>}
        </>} />

      {err&&<div role="alert" className="dsk-error">Supplier data may be stale: {err} <button className="btn btn--sm" onClick={load}>Retry</button></div>}
      <SupplierProfile s={s} />
      <Panel title="Supplier registration" actions={<StatusPill value={s.registrationStatus||"LEGACY_REVIEW"}/>}><p className="muted">{d.registrationRequired ? "Registration approval is required before RFQ or PO." : "Registration is optional for RFQ and PO. Item–supplier mapping, active status and purchase approval rules still apply."} {d.orderingEligibility?.eligible===false && <strong>{d.orderingEligibility.reason}</strong>}</p><p>{s.registrationCategories||"Supply categories not recorded"} · {s.attachments?.length||0} attached document(s)</p>{mayEdit&&(!s.registrationStatus||s.registrationStatus==="DRAFT")&&<Field label="Registration evidence"><input type="file" accept=".pdf,.png,.jpg,.jpeg" disabled={regBusy} onChange={async e=>{const file=e.target.files?.[0];if(!file)return;setRegBusy(true);try{const data=new FormData();data.append("file",file);await api.post("/masters/suppliers/"+id+"/registration-document",data);await load();}catch(err){toast.error(errText(err));}finally{setRegBusy(false);}}}/></Field>}{(mayEdit||regManager)&&<><Field label="Review reference / reason"><TextInput value={regNote} onChange={e=>setRegNote(e.target.value)}/></Field><div className="stack">{((s.registrationStatus==="DRAFT"||!s.registrationStatus)&&mayEdit?["SUBMIT"]:s.registrationStatus==="SUBMITTED"&&regManager?["APPROVE","RETURN","BLOCK"]:s.registrationStatus==="APPROVED"&&regManager?["BLOCK"]:s.registrationStatus==="BLOCKED"&&regManager?["RETURN"]:[]).map(a=><button key={a} className="btn" disabled={regBusy||regNote.trim().length<5} onClick={()=>registration(a)}>{a}</button>)}</div></>}<details><summary>Registration history</summary>{(s.registrationHistory||[]).map((r,i)=><p key={i}>{fmtDate(r.at)} · {r.byName} · {r.from} → {r.to} — {r.note}</p>)}</details></Panel>
      <RecordDrawer
        open={editing}
        record={s}
        config={RESOURCES.suppliers}
        onClose={() => setEditing(false)}
        onSaved={() => { setEditing(false); load(); }}
      />

      <div className="pc-kpis">
        <Kpi label="Open PO commitment" value={p.openPoCommitment} hint="Still to be delivered, incl. GST — not owed yet" cls="is-commit" />
        <Kpi label="Received, not billed" value={p.receivedNotBilled} hint="Goods in, invoice not booked" />
        <Kpi label="Unpaid bills" value={p.unpaidBills} hint={p.overdueBills > 0 ? `${fmtMoney(p.overdueBills)} overdue` : "Nothing overdue"} cls="is-liability" />
        <Kpi label="On account (advances)" value={p.advancesUnallocated} hint="Paid, not yet allocated to a bill" />
        <Kpi label="Net payable" value={p.netPayable} hint={`Ledger balance ${fmtMoney(p.ledgerOutstanding)}`} cls="is-liability" />
        <Kpi label="Paid to date" value={p.paymentsMade} hint={p.cancelledValue ? `${fmtMoney(p.cancelledValue)} of PO balance cancelled` : undefined} />
      </div>

      <div className="dsk-tabs" role="tablist" aria-label="Supplier records">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`dsk-tab${tab === k ? " is-on" : ""}`} onClick={() => setTab(k)}>
            {l} <span className="muted">({count[k]})</span>
            {tab === k && <motion.span layoutId="s360-tab" className="dsk-tab__bar" transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 500, damping: 40 }} />}
          </button>
        ))}
      </div>

      <motion.div key={tab} initial={reduce ? false : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }}>
        {tab === "items" && (
          <Panel title="Approved items · supplier pricing" padded={false} actions={<><button className="btn btn--sm" onClick={load}>Refresh prices</button>{mayMap&&<button className="btn btn--sm" onClick={()=>setAdding(true)}><Plus size={13}/> Approve for an item</button>}</>}>
            {!d.items.length ? <EmptyState title="Not approved for any item" body="Enquiries go only to suppliers approved for the item. Approve this supplier for the items it supplies." /> : (
              <div className="table-wrap"><table className="grid-table dsk-table">
                <thead><tr><th>Item</th><th>Supplier item reference</th><th className="num">Lead time</th><th className="num">Last ordered (net)</th><th className="num">Last received rate</th><th>Last bought / posted</th><th>GST</th><th /></tr></thead>
                <tbody>{d.items.map((i) => (
                  <tr key={i._id}>
                    <td data-label="Item"><ItemCell name={i.name} sku={i.sku} />{i.isPreferred && <span className="pc-tag pc-tag--ok" style={{ marginLeft: 6 }}><Star size={10} /> preferred</span>}
                      <div className="muted cr-small">{{ MANUAL: "approved by hand", PO_HISTORY: "from purchase history", PREFERRED: "preferred supplier on the item" }[i.source] || ""}</div></td>
                    <td data-label="Supplier item reference" className="mono-xs">{i.supplierItemCode||"ERP-generated"}<div className="muted cr-small" style={{overflowWrap:"anywhere",maxWidth:220}} title="Stable ERP mapping reference, not the supplier's own part number">{i.internalSupplierItemCode}</div></td>
                    <td data-label="Lead time" className="num">{i.leadTimeDays!=null?`${i.leadTimeDays} d planned`:"Not set"}<div className="muted cr-small">{i.actualLeadTimeDays!=null?`${i.actualLeadTimeDays} d actual`:"No verified delivery"}</div></td>
                    <td data-label="Last ordered" className="num">{i.lastOrderedRate!=null?fmtMoney(i.lastOrderedRate):"—"}<div className="muted cr-small">{i.lastOrderNumber||"No approved PO"}</div></td>
                    <td data-label="Last received rate" className="num">{i.lastRate!=null?fmtMoney(i.lastRate):"—"}<div className="muted cr-small">{i.receiptHistoryUnverified?"Unit / source unverified":i.lastReceiptNumber||"No posted receipt"}</div></td>
                    <td data-label="Last bought / posted">{i.lastPurchasedAt?fmtDate(i.lastPurchasedAt):"Not received"}</td>
                    <td data-label="GST">{i.taxRate != null ? `${i.taxRate}%` : <span className="pc-tag pc-tag--bad">not set</span>}</td>
                    <td data-label="">{mayMap && <button className="btn btn--ghost btn--sm" onClick={() => setRemoving(i)} aria-label={`Remove ${i.sku}`}><Trash2 size={13} /></button>}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </Panel>
        )}
        {tab === "pos" && <Rows empty="No purchase orders" head={["Order", "Source", "Receipt", "Billing", "Total", "Status"]} rows={d.purchaseOrders.map((o) => [
          <Link key="n" className="mono-xs" to={`/purchase/orders/${o._id}`}><b>{o.number}</b><div className="muted cr-small">{fmtDate(o.date)}</div></Link>,
          o.manual ? <span className="pc-tag pc-tag--warn">manual</span> : <span className="pc-tag">from PR</span>,
          <StatusPill key="r" value={o.receiptStatus} />, <StatusPill key="b" value={o.billingStatus} />, fmtMoney(o.grandTotal), <StatusPill key="s" value={o.status} />,
        ])} num={[4]} />}
        {tab === "receipts" && <Rows empty="No goods receipts" head={["GRN", "Gate entry", "Accepted", "Rejected", "Status"]} rows={d.receipts.map((g) => [
          <Link key="n" className="mono-xs" to={`/inventory/grns/${g._id}`}><b>{g.number}</b><div className="muted cr-small">{fmtDate(g.date)}</div></Link>,
          <span key="g" className="mono-xs">{g.gateEntryNumber || "—"}</span>, fmtNum(g.accepted), fmtNum(g.rejected), <StatusPill key="s" value={g.status} />,
        ])} num={[2, 3]} />}
        {tab === "cancel" && <Rows empty="No undelivered quantity was cancelled" head={["PO", "What", "Qty", "Value", "Reason", "By"]} rows={d.cancellations.map((c) => [
          <span key="n" className="mono-xs">{c.poNumber}<div className="muted cr-small">{fmtDate(c.at)}</div></span>,
          c.type === "REOPEN" ? "Re-opened" : "Cancelled", fmtNum(c.qty), fmtMoney(Number(c.qty || 0) * Number(c.rate || 0)), c.reason, c.byName || "—",
        ])} num={[2, 3]} />}
        {tab === "bills" && <Rows empty="No bills" head={["Bill", "Supplier invoice", "Match", "Total", "Outstanding", "Status"]} rows={d.bills.map((b) => [
          <Link key="n" className="mono-xs" to={`/purchase/bills/${b._id}`}><b>{b.number}</b><div className="muted cr-small">{fmtDate(b.date)}{b.dueDate ? ` · due ${fmtDate(b.dueDate)}` : ""}</div></Link>,
          <span key="i" className="mono-xs">{b.supplierBillNo || "—"}</span>, MATCH_LABEL[b.match?.status] || "—", fmtMoney(b.grandTotal), fmtMoney(b.outstanding), <StatusPill key="s" value={b.status} />,
        ])} num={[3, 4]} />}
        {tab === "payments" && <Rows empty="No payments" head={["Payment", "Mode · reference", "Amount", "Allocated", "Status"]} rows={d.payments.map((x) => [
          <Link key="n" className="mono-xs" to={`/accounts/supplier-payments/${x._id}`}><b>{x.number}</b><div className="muted cr-small">{fmtDate(x.date)}</div></Link>,
          <span key="m" className="mono-xs">{x.mode}{x.referenceNo ? ` · ${x.referenceNo}` : ""}</span>, fmtMoney(x.amount),
          fmtMoney((x.allocations || []).reduce((t, a) => t + Number(a.amount || 0), 0)), <StatusPill key="s" value={x.status} />,
        ])} num={[2, 3]} />}
      </motion.div>

      <MapItem open={adding} supplierId={id} onClose={() => setAdding(false)} onDone={() => { setAdding(false); toast.success("Supplier approved for the item"); load(); }} />
      <UnmapItem item={removing} supplierId={id} onClose={() => setRemoving(null)} onDone={() => { setRemoving(null); toast.success("Removed from the approved list"); load(); }} />
    </>
  );
}

function Kpi({ label, value, hint, cls = "" }) {
  return <div className={`pc-kpi ${cls}`}><div className="pc-kpi__label">{label}</div><div className="pc-kpi__value">{fmtMoney(value)}</div>{hint && <div className="pc-kpi__hint">{hint}</div>}</div>;
}

function Rows({ head, rows, empty, num = [] }) {
  if (!rows.length) return <Panel><EmptyState title={empty} /></Panel>;
  return (
    <Panel padded={false}>
      <div className="table-wrap"><table className="grid-table dsk-table">
        <thead><tr>{head.map((h, i) => <th key={h} className={num.includes(i) ? "num" : undefined}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, k) => <tr key={k}>{r.map((c, i) => <td key={i} data-label={head[i]} className={num.includes(i) ? "num" : undefined}>{c}</td>)}</tr>)}</tbody>
      </table></div>
    </Panel>
  );
}

function MapItem({ open, supplierId, onClose, onDone }) {
  const [item, setItem] = useState(null);
  const [f, setF] = useState({ supplierItemCode: "", leadTimeDays: "", isPreferred: false });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setItem(null); setF({ supplierItemCode: "", leadTimeDays: "", isPreferred: false }); setErr(null); } }, [open]);
  const save = async () => {
    setBusy(true); setErr(null);
    try { await P2P.mapItem(supplierId, { item: item._id, supplierItemCode: f.supplierItemCode || undefined, leadTimeDays: f.leadTimeDays === "" ? undefined : Number(f.leadTimeDays), isPreferred: f.isPreferred }); onDone(); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal open={open} onClose={onClose} title="Approve for an item"
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-signal" disabled={!item || busy} onClick={save}>Approve</button></>}>
      <Field label="Item *"><ItemPicker value={item} onChange={setItem} autoFocus /></Field>
      <div className="dsk-form-grid">
        <Field label="Supplier’s own item code (optional)"><TextInput value={f.supplierItemCode} onChange={(e) => setF({ ...f, supplierItemCode: e.target.value })} /></Field>
        <Field label="Lead time (days)"><TextInput type="number" min="0" inputMode="numeric" value={f.leadTimeDays} onChange={(e) => setF({ ...f, leadTimeDays: e.target.value })} /></Field>
      </div>
      <label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 40 }}><input type="checkbox" checked={f.isPreferred} onChange={(e) => setF({ ...f, isPreferred: e.target.checked })} /> Preferred supplier for this item</label>
      {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
    </Modal>
  );
}

function UnmapItem({ item, supplierId, onClose, onDone }) {
  const [reason, setReason] = useState("");
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setReason(""); setErr(null); }, [item]);
  const save = async () => {
    setBusy(true); setErr(null);
    try { await P2P.unmapItem(supplierId, item._id, reason.trim()); onDone(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal open={Boolean(item)} onClose={onClose} title="Remove from the approved list"
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-danger" disabled={busy || reason.trim().length < 3} onClick={save}>Remove</button></>}>
      <p className="muted" style={{ marginTop: 0 }}>{item?.name} — {item?.sku}. The supplier will no longer be offered for enquiries on this item. Existing POs are not affected.</p>
      <Field label="Reason *"><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
    </Modal>
  );
}

/** Who the supplier is and how to pay them: contact, GST, MSME, TDS, terms and bank (masked). */
function SupplierProfile({ s }) {
  const [reveal, setReveal] = useState(false);
  const place = [s.city, s.state, s.pincode].filter(Boolean).join(", ");
  const terms = [s.paymentTerms, s.paymentTermDays != null && !/\d+\s*days/i.test(s.paymentTerms || "") ? `${s.paymentTermDays} days` : null, s.advancePercent ? `${s.advancePercent}% advance` : null].filter(Boolean).join(" · ");
  const items = [
    ["Contact", [s.contactPerson, s.phone, s.alternatePhone].filter(Boolean).join(" · ")],
    ["E-mail", s.email],
    ["Address", [s.billingAddress, place].filter(Boolean).join(", ")],
    ["GSTIN / PAN", [s.gstin || "Unregistered", s.pan].filter(Boolean).join(" · ")],
    ["MSME", [s.msmeCategory, s.udyamNumber].filter(Boolean).join(" · ")],
    ["TDS section", s.tdsSection],
    ["Payment terms", terms],
    ["Delivery time", s.deliveryLeadTime],
    ["Buyer", s.buyerName],
    ["Bank", s.bankAccountNumber || s.bankIfsc ? (
      <span className="s360-bank">
        {s.bankName || "Bank"} · <span className="mono-xs">{reveal ? s.bankAccountNumber : `•••• ${String(s.bankAccountNumber || "").slice(-4)}`}</span>{s.bankIfsc ? <> · <span className="mono-xs">{s.bankIfsc}</span></> : null}
        {s.bankAccountNumber && <button className="btn btn--ghost btn--sm" onClick={() => setReveal((v) => !v)} aria-label={reveal ? "Hide account number" : "Show account number"}>{reveal ? <EyeOff size={13} /> : <Eye size={13} />}</button>}
      </span>
    ) : null],
    ["Notes", s.notes],
  ].filter(([, v]) => v);
  if (!items.length) return null;
  return (
    <section className="s360-profile" aria-label="Supplier details">
      {items.map(([k, v]) => (
        <div key={k} className={k === "Address" || k === "Notes" ? "is-wide" : ""}>
          <dt>{k}</dt><dd>{v}</dd>
        </div>
      ))}
    </section>
  );
}
