import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { CircleAlert, RadioTower, RefreshCw, AlarmClock, Hourglass, CalendarX2, ShieldAlert, Building2, Gavel, IndianRupee, Percent } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { get } from "../../api/client.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { JourneyDots } from "./journey.jsx";
import "../../styles/tower.css";
import "../../styles/control-tower.css";

/**
 * SO control tower — management's one screen across every open sales order (round 99).
 *
 * At the top, the portfolio: how many orders and how much value, how many are late against the date
 * promised to the customer, which department is holding how many (and for how long), what is waiting
 * on a decision, and — to those who may see them — planned margin and money outstanding. Below, every
 * order with its stage, holder, delay, progress, costing and order packages; a click opens its full
 * journey (/o2c/orders/:id). Read-only: each department works in its own module and this updates
 * from it. Filters live in the address (/o2c?delay=DELAYED&dept=Design) so a view can be shared.
 */
const JOURNEY = [
  ["SO_RECEIVED", "SO received"], ["DESIGN", "Design"], ["PRODUCTION", "Production"], ["QUALITY", "Quality"],
  ["DISPATCH", "Dispatch"], ["INVOICE", "Invoice"], ["PAYMENT", "Payment"], ["CLOSED", "Closed"],
];
const DELAY = {
  DELAYED: ["Late", "alert"], AT_RISK: ["Due soon", "warn"], ON_TRACK: ["On track", "ok"], NO_DATE: ["No date", "neutral"], SHIPPED: ["Shipped", "ok"],
};
const DECISION_LABEL = {
  "costing|OrderCosting": "Order costing & margin",
  "production|Bom": "BOM approvals",
  "design|DesignRevision": "Drawing approvals",
  "production|WorkOrder": "Work order release",
  "purchase|PurchaseOrder": "Purchase orders",
  "purchase|MaterialRequest": "Purchase requisitions",
  "sales|SalesOrder": "Sales orders",
  "sales|Quotation": "Quotations",
};
const pct = (v) => (v == null ? "—" : `${fmtNum(v, 1)}%`);

function Tile({ icon: Icon, label, value, sub, tone, onClick, active }) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag type={onClick ? "button" : undefined} className={`ct-tile${tone ? ` ct-tile--${tone}` : ""}${active ? " is-on" : ""}`} onClick={onClick}>
      <span className="ct-tile__label">{Icon && <Icon size={14} aria-hidden="true" />} {label}</span>
      <span className="ct-tile__value">{value}</span>
      {sub && <span className="ct-tile__sub">{sub}</span>}
    </Tag>
  );
}

export default function O2cBoard() {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const include = sp.get("include") === "closed" ? "closed" : undefined;
  const { data, meta, loading, error, reload, refreshing } = useResource("/o2c/overview", { include, limit: 200 }, { live: ["SalesOrder", "Shipment", "WorkOrder", "SalesInvoice", "OrderLifecycle"] });
  const rows = data || [];
  const sees = meta?.sees || {};
  const summary = meta?.summary;
  const setParam = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const f = { search: (sp.get("search") || "").toLowerCase(), journey: sp.get("journey") || "", attention: sp.get("attention") === "true", delay: sp.get("delay") || "", dept: sp.get("dept") || "", stuck: sp.get("stuck") === "true", costing: sp.get("costing") || "" };

  /* Actual cost and margin, filled in after the table has drawn (it is the slow part). */
  const [profit, setProfit] = useState({});
  useEffect(() => {
    if (!sees.profit || !rows.length) return;
    let gone = false;
    const ids = rows.slice(0, 40).map((r) => r.order._id).join(",");
    get("/o2c/overview/profit", { ids }, { silent: true }).then(({ data: p }) => { if (!gone) setProfit(p || {}); }).catch(() => {});
    return () => { gone = true; };
  }, [sees.profit, rows.map((r) => r.order._id).join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => rows.filter((r) => {
    if (f.journey && r.journey.current !== f.journey) return false;
    if (f.attention && !r.attention) return false;
    if (f.delay && r.delay.state !== f.delay) return false;
    if (f.dept && (r.current.department || "Unassigned") !== f.dept) return false;
    if (f.stuck && !((r.atStepDays ?? 0) >= 7)) return false;
    if (f.costing === "AWAITING" && r.costing?.status !== "SUBMITTED") return false;
    if (f.costing === "NONE" && r.costing && r.costing.status !== "NOT_SUBMITTED") return false;
    if (f.costing === "LOW" && !(r.costing?.basis === "APPROVED" && Number(r.costing.marginPct) < (summary?.costing?.floorPct ?? 10))) return false;
    if (f.search) {
      const hay = [r.order.number, r.order.customer?.name, r.order.customer?.code, r.order.customerPoNumber, ...(r.packages || []).map((p) => p.ref)].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(f.search)) return false;
    }
    return true;
  }), [rows, sp.toString(), summary]); // eslint-disable-line react-hooks/exhaustive-deps

  const anyFilter = Boolean(f.journey || f.attention || f.delay || f.dept || f.stuck || f.costing || f.search);
  const toggle = (k, v) => setParam(k, sp.get(k) === v ? "" : v);

  return (
    <>
      <PageHeader eyebrow="Order to cash" title={<><RadioTower size={20} style={{ verticalAlign: -3 }} /> SO control tower</>}
        subtitle="Every open sales order on one screen: where it is, who has it, how late it is, what it waits on, and what it is worth. Departments work in their own modules; this view reads what they record."
        actions={<button type="button" className="btn btn--ghost" onClick={() => reload({ fresh: true })} disabled={refreshing}><RefreshCw size={14} className={refreshing ? "ct-spin" : ""} /> Refresh</button>} />

      {error && !rows.length ? (
        <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The control tower could not be loaded."} <button className="btn btn--sm" onClick={() => reload()}>Retry</button></div>
      ) : null}

      {summary && (
        <div className="ct-tiles" aria-label="Portfolio">
          <Tile icon={Building2} label={include === "closed" ? "Orders (with closed)" : "Open orders"} value={fmtNum(summary.orders, 0)} sub={fmtMoney(summary.value)} />
          <Tile icon={AlarmClock} label="Late" tone={summary.delayed.count ? "alert" : "ok"} value={fmtNum(summary.delayed.count, 0)}
            sub={summary.delayed.count ? `${fmtMoney(summary.delayed.value)} · worst ${summary.delayed.worstDays} day(s)` : "against the promised date"}
            onClick={() => toggle("delay", "DELAYED")} active={f.delay === "DELAYED"} />
          <Tile icon={Hourglass} label="Due within 7 days" tone={summary.atRisk ? "warn" : undefined} value={fmtNum(summary.atRisk, 0)} sub="not yet at dispatch" onClick={() => toggle("delay", "AT_RISK")} active={f.delay === "AT_RISK"} />
          <Tile icon={CalendarX2} label="No promised date" tone={summary.noDate ? "warn" : undefined} value={fmtNum(summary.noDate, 0)} sub="cannot be tracked for delay" onClick={() => toggle("delay", "NO_DATE")} active={f.delay === "NO_DATE"} />
          <Tile icon={ShieldAlert} label="Need attention" tone={summary.attention ? "alert" : undefined} value={fmtNum(summary.attention, 0)} sub={`${summary.stuck} at one step 7+ days`} onClick={() => setParam("attention", f.attention ? "" : "true")} active={f.attention} />
          {summary.costing && (
            <>
              <Tile icon={Gavel} label="Costing to approve" tone={summary.costing.awaitingApproval ? "warn" : undefined} value={fmtNum(summary.costing.awaitingApproval, 0)} sub={`${summary.costing.notCosted} not costed yet`} onClick={() => toggle("costing", "AWAITING")} active={f.costing === "AWAITING"} />
              <Tile icon={Percent} label="Planned margin" value={pct(summary.costing.plannedMarginPct)} sub={`${summary.costing.approved} costed · ${summary.costing.belowFloor} below ${summary.costing.floorPct}%`} tone={summary.costing.belowFloor ? "warn" : undefined} onClick={() => toggle("costing", "LOW")} active={f.costing === "LOW"} />
            </>
          )}
          {summary.money && (
            <Tile icon={IndianRupee} label="Outstanding" tone={summary.money.overdue > 0 ? "alert" : undefined} value={fmtMoney(summary.money.outstanding)} sub={`${fmtMoney(summary.money.overdue)} overdue · ${fmtMoney(summary.money.received)} received`} />
          )}
        </div>
      )}

      {summary && (
        <div className="ct-split">
          <Panel title="Who is holding the orders" padded={false}>
            {!meta?.departments?.length ? <p className="ct-pad muted">No open order.</p> : (
              <table className="twr-table ct-dept">
                <thead><tr><th>Department</th><th className="num">Orders</th><th className="num">Late</th><th className="num">Attention</th><th className="num">Longest at a step</th></tr></thead>
                <tbody>
                  {meta.departments.map((d) => (
                    <tr key={d.department} className={`ct-click${f.dept === d.department ? " is-on" : ""}`} tabIndex={0} onClick={() => toggle("dept", d.department)} onKeyDown={(e) => { if (e.key === "Enter") toggle("dept", d.department); }}>
                      <td data-label="Department"><b>{d.department}</b><div className="o2c-muted o2c-small">{fmtMoney(d.value)}</div></td>
                      <td data-label="Orders" className="num">{d.orders}</td>
                      <td data-label="Late" className={`num${d.delayed ? " ct-bad" : ""}`}>{d.delayed}</td>
                      <td data-label="Attention" className={`num${d.attention ? " ct-bad" : ""}`}>{d.attention}</td>
                      <td data-label="Longest at a step" className={`num${d.longestAtStepDays >= 7 ? " ct-warn" : ""}`}>{d.longestAtStepDays} day(s)</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
          <Panel title="Waiting on a decision" padded={false} actions={<Link className="btn btn--sm btn--ghost" to="/approvals">Approvals</Link>}>
            {!meta?.decisions?.length ? <p className="ct-pad muted">Nothing is waiting for approval.</p> : (
              <table className="twr-table">
                <thead><tr><th>What</th><th className="num">Waiting</th><th>Oldest</th></tr></thead>
                <tbody>
                  {meta.decisions.map((d) => (
                    <tr key={`${d.module}|${d.entityType}`}>
                      <td data-label="What"><b>{DECISION_LABEL[`${d.module}|${d.entityType}`] || `${d.module} · ${d.entityType}`}</b>
                        <div className="o2c-muted o2c-small">{d.items.map((x) => x.number).filter(Boolean).join(", ")}</div></td>
                      <td data-label="Waiting" className="num">{d.count}</td>
                      <td data-label="Oldest">{d.oldest ? fmtDate(d.oldest) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </div>
      )}

      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Order, customer, PO or package…" defaultValue={sp.get("search") || ""}
          onChange={(e) => setParam("search", e.target.value.trim())} aria-label="Search orders" />
        <label className="ct-check">
          <input type="checkbox" checked={f.stuck} onChange={(e) => setParam("stuck", e.target.checked ? "true" : "")} /> At one step 7+ days
        </label>
        <label className="ct-check">
          <input type="checkbox" checked={include === "closed"} onChange={(e) => setParam("include", e.target.checked ? "closed" : "")} /> Include closed
        </label>
        {anyFilter && <button type="button" className="btn btn--sm btn--ghost" onClick={() => setSp(new URLSearchParams(include ? { include } : {}), { replace: true })}>Clear filters</button>}
      </div>
      <div className="twr-tabs" role="tablist" aria-label="Orders by journey stage">
        <button type="button" role="tab" aria-selected={!f.journey} className={`twr-tab${!f.journey ? " is-on" : ""}`} onClick={() => setParam("journey", "")}>All</button>
        {JOURNEY.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={f.journey === k} className={`twr-tab${f.journey === k ? " is-on" : ""}`} onClick={() => toggle("journey", k)}>
            {label}<b>{meta?.journeys?.[k] ?? 0}</b>
          </button>
        ))}
      </div>

      <Panel padded={false}>
        {loading && !rows.length ? <TableSkeleton rows={8} cols={7} /> : !shown.length ? (
          <EmptyState title="Nothing here" body={anyFilter ? "No order matches these filters." : "Sales orders appear here once they are punched."} />
        ) : (
          <div className="table-wrap">
            <table className="grid-table grid-table--stack o2c-table ct-table">
              <thead>
                <tr>
                  <th>Order</th><th>Where it is</th><th>Promised</th><th>Made · shipped</th>
                  {sees.designCost && <th className="num" title="Planned: the approved costing. Actual: cost booked so far against the order.">Margin</th>}
                  {sees.profit && <th className="num">Outstanding</th>}
                  <th className="num">Value</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const [dl, tone] = DELAY[r.delay.state] || ["—", "neutral"];
                  const p = profit[r.order._id];
                  const st = r.journey.stages.find((s) => s.key === r.journey.current);
                  const dept = r.current.department && r.current.department !== st?.label ? ` · ${r.current.department}` : "";
                  return (
                    <tr key={r.order._id} className="o2c-row" tabIndex={0} onClick={() => navigate(`/o2c/orders/${r.order._id}`)}
                      onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === "Enter") navigate(`/o2c/orders/${r.order._id}`); }}>
                      <td data-label="Order" className="ct-order">
                        <Link to={`/o2c/orders/${r.order._id}`} onClick={(e) => e.stopPropagation()}><b>{r.order.number}</b></Link>
                        <div className="o2c-small ct-ellipsis" title={r.order.customer?.name || ""}>{r.order.customer?.name || "—"}</div>
                        {(r.packages || []).length > 0 && <div className="ct-refs ct-refs-compact">
                          {r.packages.length === 1 ? <Link to={`/engineering/packages/${r.packages[0]._id}`} onClick={e=>e.stopPropagation()} className="mono">{r.packages[0].ref}</Link> :
                            <details className="ct-package-details" onClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}><summary>{r.packages.length} packages</summary><div className="ct-package-list">{r.packages.map(pk=><Link key={pk._id} to={`/engineering/packages/${pk._id}`} className="mono">{pk.ref}</Link>)}</div></details>}
                        </div>}
                      </td>
                      <td data-label="Where it is" className="ct-stage">
                        <div><b>{st?.label || "—"}</b><span className="o2c-muted">{dept}</span>
                          {r.atStepDays != null && <span className={`o2c-small ${r.atStepDays >= 7 ? "ct-warn" : "o2c-muted"}`}> · {r.atStepDays}d at this step</span>}
                          {r.attention > 0 && <> <StatusPill value={`${r.attention} to look at`} tone="alert" /></>}
                        </div>
                        <div className="o2c-muted o2c-small ct-ellipsis" title={`${r.current.code} ${r.current.name}`}><span className="o2c-code">{r.current.code}</span> {r.current.name}</div>
                        {r.attentionItems?.length > 0 && <div className="o2c-small ct-bad ct-ellipsis">{r.attentionItems.join(" · ")}</div>}
                        <JourneyDots journey={r.journey} />
                      </td>
                      <td data-label="Promised" className="ct-nowrap">
                        {r.due ? fmtDate(r.due) : <span className="o2c-muted">—</span>}
                        <div><StatusPill value={r.delay.state === "DELAYED" ? `${dl} ${r.delay.days}d` : r.delay.state === "AT_RISK" ? `${dl} · ${r.delay.days}d` : dl} tone={tone} /></div>
                      </td>
                      <td data-label="Made · shipped" className="ct-nowrap">
                        <span title={`Ordered ${r.progress.ordered} · on work orders ${r.progress.planned} · made ${r.progress.produced} · shipped ${r.progress.dispatched}`}>
                          <b>{fmtNum(r.progress.produced, 0)}</b>/{fmtNum(r.progress.ordered, 0)} made · <b>{fmtNum(r.progress.dispatched, 0)}</b> shipped
                        </span>
                        <div className="o2c-muted o2c-small">{r.progress.workOrders} WO{r.progress.workOrders === 1 ? "" : "s"}{r.progress.planned < r.progress.ordered ? ` · ${fmtNum(r.progress.ordered - r.progress.planned, 0)} not planned` : ""}</div>
                      </td>
                      {sees.designCost && (
                        <td data-label="Margin" className="num ct-nowrap">
                          {r.costing?.marginPct != null
                            ? <span className={Number(r.costing.marginPct) < (summary?.costing?.floorPct ?? 10) ? "ct-warn" : ""} title={r.costing.basis === "APPROVED" ? "Planned (approved costing)" : "Planned (submitted, not yet approved)"}>{pct(r.costing.marginPct)}<span className="o2c-muted o2c-small"> {r.costing.basis === "APPROVED" ? "plan" : "subm."}</span></span>
                            : <span className="o2c-muted" title="Not costed yet">—</span>}
                          {sees.profit && p?.costStarted && (
                            <div className={`o2c-small ${p.costVariancePct > 0 ? "ct-bad" : ""}`} title={p.costVariancePct != null ? `Cost so far ${p.costVariancePct > 0 ? "+" : ""}${fmtNum(p.costVariancePct, 1)}% against the plan` : "Cost booked so far"}>{pct(p.marginPct)} actual</div>
                          )}
                        </td>
                      )}
                      {sees.profit && (
                        <td data-label="Outstanding" className="num ct-nowrap">
                          {r.money?.outstanding ? fmtMoney(r.money.outstanding) : <span className="o2c-muted">—</span>}
                          {r.money?.overdue > 0 && <div className="o2c-small ct-bad">{fmtMoney(r.money.overdue)} overdue</div>}
                        </td>
                      )}
                      <td data-label="Value" className="num ct-nowrap">{fmtMoney(r.order.grandTotal)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="o2c-muted o2c-small">{shown.length} of {rows.length} order(s) shown.{sees.designCost ? "" : " Costing and money are shown to management, finance and the costing desk."}</p>
    </>
  );
}
