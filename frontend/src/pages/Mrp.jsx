import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, ShoppingCart, Factory, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Info } from "lucide-react";
import { Link } from "react-router-dom";
import { get, post } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtMoney } from "../components/primitives.jsx";
import ItemCell from "../components/ItemCell.jsx";
import { numberFormat } from "../lib/intl.js";
import "../styles/mrp.css";

/**
 * MRP planner — what to buy and make, how much, by when.
 *
 * Demand: open work orders (components not yet issued) and sales orders with no
 * work order yet (exploded through the approved BOM). Supply: usable stock,
 * open purchase orders, incoming inspection, open requisitions. Every number
 * opens to the documents behind it. A planner turns lines into a requisition.
 */
const n = (v, d = 3) => numberFormat({ maximumFractionDigits: d }).format(Number(v) || 0);
const day = (d) => (d ? new Date(`${d}T00:00:00+05:30`).toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "—");
const TABS = [["BUY", "To buy"], ["MAKE", "To make"], ["ALL", "All requirements"]];

// Web Crypto randomUUID can be absent on an internal plant network.
const submissionKey = () => globalThis.crypto.randomUUID?.()
  || Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), v => v.toString(16).padStart(2, "0")).join("");

export default function Mrp() {
  const { can } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("BUY");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState({});
  const [picked, setPicked] = useState({});
  const [requiredBy, setRequiredBy] = useState("");
  const [msg, setMsg] = useState(null);

  const pending = useRef(null);
  const sequence = useRef(0);
  const load = async () => {
    const run = ++sequence.current;
    setBusy(true); setError(null);
    try {
      const { data: plan } = await get("/mrp/plan");
      if (run === sequence.current) { setData(plan); setPicked({}); }
    } catch (e) {
      if (run === sequence.current) { setError(e.message); setData(null); setPicked({}); }
    } finally { if (run === sequence.current) setBusy(false); }
  };
  useEffect(() => { load(); }, []);

  const rows = useMemo(() => {
    const list = data?.rows || [];
    const f = tab === "BUY" ? list.filter((r) => r.action === "BUY") : tab === "ALL" ? list : [];
    const t = q.trim().toLowerCase();
    return t ? f.filter((r) => `${r.item.sku} ${r.item.name}`.toLowerCase().includes(t)) : f;
  }, [data, tab, q]);
  const chosen = rows.filter((r) => picked[r.item._id]);
  const raise = async () => {
    if (busy || !chosen.length) return;
    setBusy(true); setMsg(null); setError(null);
    try {
      const body = {
        requiredBy: requiredBy || undefined,
        lines: chosen.map((r) => ({ item: r.item._id, quantity: r.suggested, free: r.onHand, shortage: r.net })),
      };
      const signature = JSON.stringify(body);
      if (pending.current?.signature !== signature) pending.current = { signature, key: submissionKey() };
      const { data: mr } = await post("/production/mrp/create-material-request", body, {
        headers: { "Idempotency-Key": pending.current.key },
      });
      pending.current = null;
      setMsg(`Requisition ${mr?.number || ""} raised for ${chosen.length} item(s). Purchasing takes it from there.`);
      await load();
    } catch (e) { setError(e.message + " Check the request register or retry the same selection."); } finally { setBusy(false); }
  };
  const s = data?.summary;

  return (
    <>
      <PageHeader
        eyebrow="Production"
        title="Supply coverage"
        subtitle="Material Requirements Planning: what the open work orders and sales orders still need, against stock and what is already ordered — and what to buy or make, by when."
        actions={<>
          <Link className="btn btn--ghost" to="/production/mrp">Back to MRP planner</Link>
          <button className="btn" onClick={load} disabled={busy}><RefreshCw size={14} /> {busy ? "Calculating…" : "Recalculate"}</button>
        </>}
      />
      <details className="mrp-explain">
        <summary><Info size={14} /> How the plan is worked out</summary>
        <ol>
          <li><strong>Demand</strong> — every open work order's components not yet issued (net of returns), plus sales orders that have no work order yet, exploded through the product's approved BOM.</li>
          <li><strong>Supply</strong> — stock in usable stores (not scrap or quarantine), open purchase orders (ordered − received), material in incoming inspection, and requisitions not yet ordered.</li>
          <li><strong>Net</strong> = demand − supply. The suggested quantity respects each item's reorder quantity; <em>order by</em> = first need − lead time. Items under their reorder level are listed even without demand.</li>
          <li>Nothing is created until you choose lines and raise a requisition.</li>
        </ol>
      </details>
      {error && <div role="alert" className="mrp-alert mrp-alert--bad"><AlertTriangle size={14} /> {error}</div>}
      {Boolean(data?.coverageReview?.length) && <div role="alert" className="mrp-alert mrp-alert--bad">
        <strong>Incomplete plan · verify order links</strong>
        <p>Job components are included. Additional demand on the affected product lines is excluded until the work orders can be matched.</p>
        {data.coverageReview.map((row, i) => <div key={i}>{row.order} · {row.job} · {n(row.quantity)} to assign</div>)}
      </div>}
      {!data && !error && <Skeleton height={240} />}
      {s && (
        <div className="mrp-kpis">
          <div className="mrp-kpi"><span>Items to buy</span><strong>{s.toBuy}</strong><small>{fmtMoney(s.buyValue)} at today's rates</small></div>
          <div className={`mrp-kpi${s.late ? " mrp-kpi--bad" : ""}`}><span>Late to order</span><strong>{s.late}</strong><small>order-by date already passed</small></div>
          <div className="mrp-kpi"><span>Products to make</span><strong>{s.toMake}</strong><small>{s.withoutBom ? `${s.withoutBom} without an approved BOM` : "sales orders without a work order"}</small></div>
          <div className="mrp-kpi mrp-kpi--ok"><span>Covered</span><strong>{s.covered}</strong><small>needed and covered by stock or orders</small></div>
          <div className="mrp-kpi"><span>Open demand</span><strong>{s.openWorkOrders} WO · {s.openSalesOrders} SO</strong><small>as of {new Date(data.generatedAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</small></div>
        </div>
      )}
      {data && (
        <Panel padded={false}>
          <div className="mrp-bar">
            <div className="mrp-tabs">{TABS.map(([k, l]) => <button key={k} className={`chip${tab === k ? " is-on" : ""}`} onClick={() => setTab(k)}>{l}{k === "BUY" ? ` (${s.toBuy})` : k === "MAKE" ? ` (${s.toMake})` : ""}</button>)}</div>
            <input className="input" placeholder="Item code or name" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {msg && <div className="mrp-alert"><CheckCircle2 size={14} /> {msg}</div>}

          {tab === "MAKE" ? (
            !data.make.length ? <EmptyState title={data.coverageReview?.length ? "Check order links" : "Nothing to make"} body="No additional covered lines to plan." /> : (
              <table className="grid-table mrp-table">
                <thead><tr><th>Product</th><th className="right">Sales demand</th><th className="right">From stock</th><th className="right">To make</th><th>BOM</th><th>For</th></tr></thead>
                <tbody>{data.make.map((m) => (
                  <tr key={m.product._id}>
                    <td><ItemCell item={m.product} /></td>
                    <td className="right cell-num">{n(m.demand)}</td><td className="right cell-num">{n(m.fromStock)}</td>
                    <td className="right cell-num"><strong>{n(m.make)}</strong></td>
                    <td>{m.bom ? <span className="mono-xs">{m.bom.number} v{m.bom.version}</span> : m.make > 0 ? <span className="mrp-bad">no approved BOM — components not planned</span> : "—"}</td>
                    <td className="muted">{m.pegs.map((p) => `${p.number} · line ${p.line} (${n(p.qty)})`).join(", ")}</td>
                  </tr>))}</tbody>
              </table>
            )
          ) : !rows.length ? (
            <EmptyState title={data.coverageReview?.length ? "Review unassigned demand" : tab === "BUY" ? "Nothing to buy" : "No open requirements"} body={data.coverageReview?.length ? "See order links above." : tab === "BUY" ? "No suggestions match the current plan and search." : "There are no open work orders or uncovered sales orders."} />
          ) : (
            <div className="table-wrap">
              <table className="grid-table mrp-table">
                <thead><tr>
                  {tab === "BUY" && can("inventory.create", "inventory.update") && <th style={{ width: 30 }} />}
                  <th style={{ width: 24 }} /><th>Item</th><th className="right">Needed</th><th className="right">In stock</th><th className="right">On order</th><th className="right">In QC</th><th className="right">Requested</th>
                  <th className="right">Short</th><th className="right">Suggest</th><th>Need by</th><th>Order by</th><th>Supplier</th>
                </tr></thead>
                <tbody>{rows.map((r) => (
                  <Fragment key={r.item._id}>
                    <tr className={r.late ? "mrp-late" : ""}>
                      {tab === "BUY" && can("inventory.create", "inventory.update") && <td><input type="checkbox" checked={Boolean(picked[r.item._id])} onChange={(e) => setPicked({ ...picked, [r.item._id]: e.target.checked })} aria-label={`Select ${r.item.sku}`} /></td>}
                      <td><button className="mrp-twisty" onClick={() => setOpen({ ...open, [r.item._id]: !open[r.item._id] })} aria-expanded={Boolean(open[r.item._id])} aria-label={"Show sources for " + r.item.sku}>{open[r.item._id] ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button></td>
                      <td><ItemCell item={r.item} />{r.belowReorder && <div className="mrp-warn">below reorder level of {n(r.reorderLevel)}</div>}</td>
                      <td className="right cell-num">{n(r.demand)} <span className="muted">{r.item.uom}</span></td>
                      <td className="right cell-num">{n(r.onHand)}{r.reserved ? <div className="muted mono-xs">{n(r.reserved)} reserved</div> : null}</td>
                      <td className="right cell-num">{n(r.onOrder) || "—"}</td><td className="right cell-num">{n(r.inQc) || "—"}</td><td className="right cell-num">{n(r.requested) || "—"}</td>
                      <td className={`right cell-num${(r.shortBy ?? r.net) > 0 ? " mrp-bad" : ""}`}>{(r.shortBy ?? r.net) > 0 ? n(r.shortBy ?? r.net) : "—"}</td>
                      <td className="right cell-num"><strong>{r.suggested ? n(r.suggested) : "—"}</strong>{r.value ? <div className="muted mono-xs">{fmtMoney(r.value)}</div> : null}</td>
                      <td>{day(r.needBy)}</td><td className={r.late ? "mrp-bad" : ""}>{day(r.orderBy)}{r.leadTimeDays ? <div className="muted mono-xs">{r.leadTimeDays} d lead</div> : null}</td>
                      <td className="muted">{r.preferredSupplier || "—"}</td>
                    </tr>
                    {open[r.item._id] && (
                      <tr className="mrp-peg"><td colSpan={13}>
                        <p><strong>{n(r.unreserved)} unreserved</strong> · {n(r.reserved)} reserved · {n(r.onOrder + r.inQc + r.requested)} expected or requested. Check batch availability before issue.</p>
                        {r.reorderQty > 0 && <p>Minimum order quantity {n(r.reorderQty)}</p>}
                        {r.pegs.adjustments?.map(p => <p key={p.id + "-" + p.line}>
                          {p.number} · line {p.line} · {n(p.closed)} short-closed · {n(p.reopened)} reopened · {n(p.netClosed)} excluded from supply
                        </p>)}
                        <div className="mrp-peg__grid">
                          <div><strong>Needed by</strong>{r.pegs.demand.length ? r.pegs.demand.map((p, i) => <div key={i}>{p.type === "PLANNED" ? "Sales (no WO)" : p.type} {p.number}{p.order && " · " + p.order}{p.line && " · line " + p.line}{p.version != null && " · BOM v" + p.version} — {n(p.qty)}{p.date ? ` · ${day(p.date)}` : ""}{p.note ? ` · ${p.note}` : ""}</div>) : <div className="muted">reorder level only</div>}</div>
                          <div><strong>On order</strong>{r.pegs.onOrder.length ? r.pegs.onOrder.map((p, i) => <div key={i}>{p.number}{p.line && " · line " + p.line} — {n(p.qty)}{p.supplier ? ` · ${p.supplier}` : ""}{p.date ? ` · due ${day(p.date)}` : ""}</div>) : <div className="muted">none</div>}</div>
                          <div><strong>In QC / requested</strong>{[...r.pegs.inQc, ...r.pegs.requested].length ? [...r.pegs.inQc, ...r.pegs.requested].map((p, i) => <div key={i}>{p.type} {p.number} — {n(p.qty)}</div>) : <div className="muted">none</div>}</div>
                        </div>
                      </td></tr>
                    )}
                  </Fragment>
                ))}</tbody>
              </table>
            </div>
          )}
          {tab === "BUY" && can("inventory.create", "inventory.update") && rows.length > 0 && (
            <div className="mrp-actions">
              <span className="muted">{chosen.length} selected</span>
              <label>Required by <input className="input" type="date" value={requiredBy} onChange={(e) => setRequiredBy(e.target.value)} /></label>
              <button className="btn" onClick={() => setPicked(Object.fromEntries(rows.map((r) => [r.item._id, true])))}>Select all</button>
              <button className="btn btn--primary" disabled={busy || !chosen.length} onClick={raise}><ShoppingCart size={14} /> Raise requisition</button>
            </div>
          )}
        </Panel>
      )}
      {data && tab === "MAKE" && data.make.some((m) => m.make > 0) && <p className="muted mrp-foot"><Factory size={13} /> Products to make become work orders from the sales order (Plant flow › Confirmed orders); their components are already counted in "To buy".</p>}
    </>
  );
}
