import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ShoppingCart, Search, FilePlus2, ChevronDown, CircleAlert } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, EmptyState, TableSkeleton, fmtDate } from "../../components/primitives.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import "../../styles/dispatch.css";

/**
 * Work-order shortage list: every open work order's approved BOM against
 * stock — required, issued, free, already on request and short.
 *
 * One row per work order (its BOM): how many lines are short and by how much.
 * Open a row to see its shortage lines, and all its BOM lines if wanted.
 * Free stock counts every batch in the work order's store (or any usable
 * store); an item on several BOM lines shares one pool of free stock, so the
 * same units are never counted twice. Tick work orders and raise purchase
 * requisitions for their shortfalls; a shortfall already on request is never
 * requisitioned twice.
 */
export default function Shortages() {
  const { can } = useAuth();
  const reduce = useReducedMotion();
  const [search, setSearch] = useState("");
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState({});       // woId → expanded
  const [fullBom, setFullBom] = useState({}); // woId → show every BOM line
  const [picked, setPicked] = useState({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const { data, loading, error, reload } = useResource("/store/shortages", { search: search || undefined, all: all ? "true" : undefined }, { live: ["inventory", "purchase", "production"] });
  const wos = data?.workOrders || [];
  const chosen = useMemo(() => Object.keys(picked).filter((k) => picked[k]), [picked]);
  const mayRaise = can("inventory.create", "inventory.update"); /* PRs are the store's to raise */
  const allOpen = wos.length > 0 && wos.every((w) => open[w.workOrder._id]);

  /* send: each requisition is raised and sent to the purchase desk in the same act. As a draft it
     stays with the store — and "raised" used to be all this screen said either way. */
  const raise = async (send = true) => {
    setBusy(true);
    try {
      const { data: out } = await post("/store/shortages/requisitions", { workOrderIds: chosen, send }, { silent: true });
      setResult(out);
      setPicked({});
      reload();
    } catch { /* toast shown */ } finally { setBusy(false); }
  };
  /* Drafts in the result: send them from here, without opening each one. */
  const drafts = (result?.results || []).filter((r) => r.ok && !r.sent && r.requisition?.status !== "PENDING_APPROVAL");
  const sendDrafts = async () => {
    setBusy(true);
    try {
      const { data: out } = await post("/workflow/requisitions/send", { ids: drafts.map((r) => r.requisition._id) }, { silent: true });
      const done = new Map(out.results.map((x) => [String(x._id), x]));
      setResult((cur) => ({ ...cur, results: cur.results.map((r) => { const x = r.requisition && done.get(String(r.requisition._id)); return x ? { ...r, sent: x.ok, reason: x.ok ? undefined : x.reason, requisition: { ...r.requisition, status: x.status || r.requisition.status } } : r; }) }));
      reload();
    } catch { /* toast shown */ } finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader eyebrow="Store" title="Material shortages" subtitle="Open work orders' BOMs against free stock and what is already on request. Open a work order to see its lines."
        actions={mayRaise && <div className="btn-row">
          <Link className="btn btn--ghost" to="/inventory/purchase-requisitions?new=1" title="Material that is not on a work order's BOM"><FilePlus2 size={14} /> Manual PR</Link>
          <button className="btn btn--ghost" disabled={!chosen.length || busy} onClick={() => raise(false)} title="Keep them with the store for now — purchase will not see them until they are sent">Raise as draft{chosen.length > 1 ? "s" : ""}</button>
          <button className="btn btn-primary" disabled={!chosen.length || busy} onClick={() => raise(true)}><ShoppingCart size={14} /> {busy ? "Raising…" : `Raise and send to purchase${chosen.length ? ` (${chosen.length})` : ""}`}</button>
        </div>} />
      {result && (
        <div className={`notice ${drafts.length ? "notice--warn" : "notice--info"}`} role="status">
          {result.results.map((r) => (
            <div key={r.workOrder}>
              {!r.ok ? <>Not raised: {r.reason}</>
                : r.sent || r.requisition.status === "PENDING_APPROVAL"
                  ? <><Link to={`/inventory/purchase-requisitions/${r.requisition._id}`}>{r.requisition.number}</Link> raised and sent to purchase ({r.requisition.lines} line{r.requisition.lines === 1 ? "" : "s"})</>
                  : <><Link to={`/inventory/purchase-requisitions/${r.requisition._id}`}>{r.requisition.number}</Link> raised as a <b>draft</b> — purchase does not have it yet{r.reason ? `: ${r.reason}` : ""}</>}
            </div>
          ))}
          {drafts.length > 0 && mayRaise && <div style={{ marginTop: 8 }}><button className="btn btn-primary btn--sm" disabled={busy} onClick={sendDrafts}>Send {drafts.length === 1 ? "it" : `these ${drafts.length}`} to purchase</button></div>}
        </div>
      )}
      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            <button className={`chip${!all ? " is-on" : ""}`} onClick={() => setAll(false)}>With shortages</button>
            <button className={`chip${all ? " is-on" : ""}`} onClick={() => setAll(true)}>All work orders</button>
            {data && <span className="muted cr-small">{data.totals.workOrders} work order(s), {data.totals.shortLines} short line(s)</span>}
            {wos.length > 0 && <button className="btn btn--ghost btn--sm" onClick={() => setOpen(allOpen ? {} : Object.fromEntries(wos.map((w) => [w.workOrder._id, true])))}>{allOpen ? "Collapse all" : "Expand all"}</button>}
          </div>
          <label className="queue-search"><Search size={14} aria-hidden="true" /><span className="sr-only">Search</span><input className="input" placeholder="Work order or sales order" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        </div>
        {loading && !data && <TableSkeleton rows={6} cols={7} />}
        {error && !data && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></div>}
        {data && !wos.length && <EmptyState title={all ? "No open work orders with a BOM" : "Nothing is short"} body={all ? "" : "Every open work order is covered by free stock or an open request."} />}
        <ul className="dsk-orders">
          {wos.map((w) => {
            const id = w.workOrder._id;
            const isOpen = Boolean(open[id]);
            const showAll = Boolean(fullBom[id]) || w.shortLines === 0;
            const rows = showAll ? w.rows : w.rows.filter((r) => r.shortageQty > 0);
            return (
              <li key={id} className="dsk-order">
                <div className="dsk-order__head">
                  <span style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    {mayRaise && w.shortLines > 0 && <input type="checkbox" aria-label={`Select ${w.workOrder.number}`} checked={Boolean(picked[id])} onChange={(e) => setPicked((p) => ({ ...p, [id]: e.target.checked }))} />}
                    <button type="button" className="dsk-order__toggle" aria-expanded={isOpen} aria-controls={`sh-${id}`} onClick={() => setOpen((o) => ({ ...o, [id]: !o[id] }))}>
                      <ChevronDown size={16} className={`dsk-chev${isOpen ? " is-open" : ""}`} aria-hidden="true" />
                      <span>
                        <b className="mono-xs">{w.workOrder.number}</b>{" "}
                        <span className="dsk-order__cust">{w.workOrder.item?.name || w.workOrder.item?.sku}{w.workOrder.bom ? ` · BOM ${w.workOrder.bom.code}${w.workOrder.bom.version ? ` v${w.workOrder.bom.version}` : ""}` : ""}</span>
                        <div className="muted cr-small">{w.workOrder.salesOrderNumber || "no order"}{w.workOrder.requiredBy ? ` · needed ${fmtDate(w.workOrder.requiredBy)}` : ""}{w.workOrder.store ? ` · draws from ${w.workOrder.store.code}` : " · draws from any store"}</div>
                      </span>
                    </button>
                  </span>
                  <span className="dsk-order__meta">
                    {w.workOrder.priority === "URGENT" && <span className="bell__prio is-urgent">Urgent</span>}
                    <span className="muted">{w.lines} BOM line{w.lines === 1 ? "" : "s"}</span>
                    {w.shortLines > 0
                      ? <span className="pill pill--bad">{w.shortLines} short · {w.shortQty} units</span>
                      : <span className="pill pill--ok">All covered</span>}
                  </span>
                </div>
                <AnimatePresence initial={false}>
                  {isOpen && (
                    <motion.div id={`sh-${id}`} className="dsk-lines" initial={reduce ? false : { height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={reduce ? undefined : { height: 0, opacity: 0 }} transition={{ duration: 0.2 }}>
                      <div className="table-wrap"><table className="grid-table compact dsk-table">
                        <thead><tr><th>Item</th><th className="num">Required</th><th className="num">Issued</th><th className="num">Free stock</th><th className="num">On request</th><th className="num">Short</th><th>Lead time</th></tr></thead>
                        <tbody>{rows.map((r) => (
                          <tr key={r.componentId}>
                            <td data-label="Item"><ItemCell item={r.item} /></td>
                            <td data-label="Required" className="num">{r.requiredQty} {r.uom}</td>
                            <td data-label="Issued" className="num">{r.issuedQty}</td>
                            <td data-label="Free stock" className="num">{r.freeQty}{r.freeElsewhere?.length > 0 && <div className="cr-small" style={{ color: "var(--amber-800, #92400e)" }} title="Free in another store — move it with a stock transfer instead of buying">{r.freeElsewhere.map((x) => `${x.free} in ${x.code}`).join(", ")}</div>}</td>
                            <td data-label="On request" className="num">{r.onRequestQty || 0}</td>
                            <td data-label="Short" className={`num${r.shortageQty > 0 ? " cr-late" : ""}`}><strong>{r.shortageQty}</strong></td>
                            <td data-label="Lead time" className="muted cr-small">{r.leadTimeDays ? `${r.leadTimeDays} d` : "—"}{r.preferredSupplier ? ` · ${r.preferredSupplier}` : ""}</td>
                          </tr>
                        ))}</tbody>
                      </table></div>
                      {w.shortLines > 0 && w.lines > w.shortLines && (
                        <button type="button" className="btn btn--ghost btn--sm" style={{ margin: "6px 0" }} onClick={() => setFullBom((f) => ({ ...f, [id]: !f[id] }))}>
                          {fullBom[id] ? `Show shortage lines only (${w.shortLines})` : `Show all BOM lines (${w.lines})`}
                        </button>
                      )}
                      <p className="muted cr-small" style={{ margin: "4px 0 6px" }}>Free stock is shared: when an item is on several lines, each line shows what the lines above it left. <Link to={`/workflow/work-orders/${id}/material`}>Open the work order's material check</Link></p>
                    </motion.div>
                  )}
                </AnimatePresence>
              </li>
            );
          })}
        </ul>
        {data?.skipped?.length > 0 && <div className="muted cr-small" style={{ padding: 12 }}>Not checked: {data.skipped.map((s) => `${s.workOrder} (${s.reason})`).join("; ")}</div>}
      </Panel>
    </>
  );
}
