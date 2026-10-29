import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Calculator, CheckCircle2, Plus, Search, X } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { fetchReference } from "../../api/salesApi.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtMoney } from "../../components/primitives.jsx";
import ProductPicker from "../../components/ProductPicker.jsx";
import "../../styles/costing.css";

/**
 * Costing & pricing — the requests between Sales and the costing desk.
 *
 * Sales raises a request (product, quantity, customer, by when, target price)
 * and attaches what the customer sent; the costing desk takes it, prepares the
 * cost sheet and sends back a recommended and a floor price. The quotation
 * line then quotes from it, and the costing number travels to the sales order.
 */

export const COSTING_STATUS = {
  SUBMITTED: ["New", "cr-pill--new"],
  IN_PROGRESS: ["Being costed", "cr-pill--work"],
  REVISION_REQUESTED: ["Revision asked", "cr-pill--warn"],
  COSTED: ["Costed — with sales", "cr-pill--done"],
  ACCEPTED: ["Quoted", "cr-pill--done"],
  REJECTED: ["Rejected", "cr-pill--bad"],
  CANCELLED: ["Cancelled", "cr-pill--muted"],
};
export const CostingPill = ({ status }) => <span className={`cr-pill ${COSTING_STATUS[status]?.[1] || ""}`}>{COSTING_STATUS[status]?.[0] || status}</span>;
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");

const VIEWS = [
  { key: "OPEN", label: "Open" },
  { key: "DONE", label: "Costed" },
  { key: "CLOSED", label: "Rejected / cancelled" },
  { key: "ALL", label: "All" },
];
/* The same requests seen from Sales: sent, being costed, received back. */
const SALES_VIEWS = [
  { key: "ALL", label: "All" },
  { key: "OPEN", label: "With the costing desk" },
  { key: "DONE", label: "Received back" },
  { key: "CLOSED", label: "Rejected / cancelled" },
];

/** Where a request opens: Sales keeps its own screens under /sales; the costing desk (Design) works them under /costing. */
export const costingBase = (side) => (side === "sales" ? "/sales/costing-requests" : "/costing/requests");

export default function CostingRequests({ side = "desk" }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { can } = useAuth();
  const sales = side === "sales";
  const base = costingBase(side);
  const [view, setView] = useState(sales ? "ALL" : "OPEN");
  const [mine, setMine] = useState(false);
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(params.get("new") === "1");
  const { data, loading, reload } = useResource("/costing/requests", { status: view, mine: mine ? "1" : undefined, q: q || undefined });
  const rows = Array.isArray(data) ? data : [];
  const back = rows.filter((r) => r.status === "COSTED");

  return (
    <>
      <PageHeader
        eyebrow={sales ? "Sales" : "Costing & pricing"}
        title="Costing requests"
        subtitle={sales
          ? "Send a product to the costing desk, follow it while it is costed, and quote from the price that comes back."
          : "Sales asks what a product will cost and sell for; the costing desk answers with a cost sheet, a recommended price and a floor."}
        actions={can("costing.create") && (
          <button className="btn btn--primary" onClick={() => setCreating(true)}><Plus size={14} /> New request</button>
        )}
      />
      {sales && back.length > 0 && (
        <div className="cr-answer" role="status">
          <CheckCircle2 size={18} aria-hidden="true" />
          <div>
            <strong>{back.length === 1 ? `${back[0].number} has come back costed` : `${back.length} costings have come back`}</strong> — ready to quote.
            <div className="muted cr-small">On the quotation line choose the product, then <strong>Costing</strong> → use the request number.</div>
          </div>
        </div>
      )}
      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            {(sales ? SALES_VIEWS : VIEWS).map((v) => (
              <button key={v.key} className={`chip${view === v.key ? " is-on" : ""}`} onClick={() => setView(v.key)} aria-pressed={view === v.key}>{v.label}</button>
            ))}
            <button className={`chip${mine ? " is-on" : ""}`} onClick={() => setMine((m) => !m)} aria-pressed={mine}>Mine</button>
          </div>
          <div className="queue-search">
            <Search size={14} aria-hidden="true" />
            <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Number, product or customer" aria-label="Search costing requests" />
          </div>
        </div>
        {loading && !data && <div className="stack" style={{ padding: 16 }}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} height={40} />)}</div>}
        {data && !rows.length && <EmptyState title="No costing requests here" body={sales && view === "ALL" ? "Use New request to ask the costing desk for a price." : view === "OPEN" ? "Nothing waiting for the costing desk." : "Try another view."} />}
        {rows.length > 0 && (
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Request</th><th>Product</th><th className="right">Qty</th><th>Customer</th><th>Needed by</th>
                  <th className="right">Target</th><th className="right">Costed price</th><th className="right">Floor</th><th>Status</th><th>Used on</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id} className="is-clickable" onClick={() => navigate(`${base}/${r._id}`)}>
                    <td>
                      <div className="mono-xs">{r.number}</div>
                      <div className="muted cr-small">{r.requestedByName} · {day(r.createdAt)}{r.priority === "URGENT" ? " · " : ""}{r.priority === "URGENT" && <strong className="cr-urgent">Urgent</strong>}</div>
                    </td>
                    <td><div>{r.productName}</div>{r.productCode && <div className="mono-xs">{r.productCode}</div>}</td>
                    <td className="right cell-num">{r.quantity} {r.uom}</td>
                    <td className="muted">{r.customerName || "—"}</td>
                    <td className={r.requiredBy && new Date(r.requiredBy) < new Date() && ["SUBMITTED", "IN_PROGRESS", "REVISION_REQUESTED"].includes(r.status) ? "cr-late" : "muted"}>{day(r.requiredBy)}</td>
                    <td className="right cell-num">{r.targetPrice ? fmtMoney(r.targetPrice) : "—"}</td>
                    <td className="right cell-num">{r.sent ? fmtMoney(r.sent.unitPrice) : "—"}</td>
                    <td className="right cell-num muted">{r.sent ? fmtMoney(r.sent.minimumPrice) : "—"}</td>
                    <td><CostingPill status={r.status} />{r.assignedToName && <div className="muted cr-small">{r.assignedToName}</div>}</td>
                    <td className="muted cr-small">{r.used.orders ? `${r.used.orders} order(s)` : r.used.quotations ? `${r.used.quotations} quotation(s)` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {creating && (
        <NewRequest
          prefill={{ product: params.get("product"), productLabel: params.get("productLabel"), customer: params.get("customer"), quantity: params.get("qty") }}
          onClose={() => { setCreating(false); if (params.get("new")) setParams({}); }}
          onCreated={(doc) => { reload(); navigate(`${base}/${doc._id}`); }}
        />
      )}
    </>
  );
}

/** Sales: what is to be costed, for whom, by when. Documents are attached on the next screen. */
export function NewRequest({ prefill = {}, onClose, onCreated }) {
  const toast = useToast();
  const [customers, setCustomers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [f, setF] = useState({
    product: prefill.product || "", productLabel: prefill.productLabel || "", productName: "", specifications: "",
    quantity: prefill.quantity || "1", customer: prefill.customer || "", requiredBy: "", targetPrice: "", priority: "NORMAL", notes: "",
  });
  useEffect(() => { fetchReference("customers", "?limit=200").then((c) => setCustomers(Array.isArray(c) ? c : [])).catch(() => {}); }, []);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const submit = async () => {
    setBusy(true); setError(null);
    try {
      const res = await api.post("/costing/requests", {
        product: f.product || undefined, productName: f.product ? undefined : f.productName, specifications: f.specifications,
        quantity: Number(f.quantity), customer: f.customer || undefined, requiredBy: f.requiredBy || undefined,
        targetPrice: f.targetPrice === "" ? undefined : Number(f.targetPrice), priority: f.priority, notes: f.notes,
      });
      const doc = res.data?.data ?? res.data;
      toast.success(`${doc.number} sent to the costing desk — attach the customer's documents on the request`);
      onCreated?.(doc);
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message);
    } finally { setBusy(false); }
  };

  return (
    <div className="cr-modal" role="dialog" aria-modal="true" aria-label="New costing request">
      <div className="cr-modal__box">
        <div className="cr-modal__head"><strong><Calculator size={15} /> New costing request</strong><button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button></div>
        <div className="cr-grid">
          <label className="cr-field cr-field--wide"><span>Product from the Product Master</span>
            <ProductPicker value={f.productLabel} onPick={(p) => setF((x) => ({ ...x, product: p._id, productLabel: p.name ? `${p.name} — ${p.sku}` : p.sku }))} label="Choose a product… (or describe a new one below)" />
          </label>
          {!f.product && (
            <label className="cr-field cr-field--wide"><span>…or describe a product that is not in the master yet</span>
              <input className="input" maxLength={200} value={f.productName} onChange={set("productName")} placeholder="e.g. 800 kVA furnace duty transformer, 33/0.69 kV" />
            </label>
          )}
          {f.product && <button className="btn btn--ghost btn--sm" onClick={() => setF((x) => ({ ...x, product: "", productLabel: "" }))}>Not in the master? Describe it instead</button>}
          <label className="cr-field"><span>Quantity</span><input className="input" inputMode="decimal" value={f.quantity} onChange={set("quantity")} /></label>
          <label className="cr-field"><span>Customer</span>
            <select className="input" value={f.customer} onChange={set("customer")}>
              <option value="">—</option>
              {customers.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
            </select>
          </label>
          <label className="cr-field"><span>Needed by</span><input className="input" type="date" value={f.requiredBy} onChange={set("requiredBy")} /></label>
          <label className="cr-field"><span>Customer's target price per unit (optional)</span><input className="input" inputMode="decimal" value={f.targetPrice} onChange={set("targetPrice")} /></label>
          <label className="cr-field"><span>Priority</span>
            <select className="input" value={f.priority} onChange={set("priority")}><option value="NORMAL">Normal</option><option value="URGENT">Urgent</option></select>
          </label>
          <label className="cr-field cr-field--wide"><span>Specification / what the customer asked for</span><textarea className="input" rows={3} maxLength={4000} value={f.specifications} onChange={set("specifications")} /></label>
          <label className="cr-field cr-field--wide"><span>Notes for the costing desk</span><textarea className="input" rows={2} maxLength={2000} value={f.notes} onChange={set("notes")} /></label>
        </div>
        {error && <div className="banner banner--warn" role="alert">{error}</div>}
        <div className="cr-modal__actions">
          <button className="btn btn--ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn--primary" disabled={busy || (!f.product && !f.productName.trim()) || !(Number(f.quantity) > 0)} onClick={submit}>{busy ? "Sending…" : "Send to costing"}</button>
        </div>
      </div>
    </div>
  );
}
