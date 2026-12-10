import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, Crown, UserCheck, X } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, EmptyState, Skeleton, StatusPill, fmtDate } from "../../components/primitives.jsx";
import { APPROVAL_WORD, APPROVAL_TONE } from "./designWork.jsx";
import { cn } from "../../lib/cn.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import "../../styles/design-workspace.css";

/**
 * The design workbench (GET /api/design/workbench?view=head|me).
 *
 *   head  the Design Head: what came in unassigned, each engineer's load, what is with the customer,
 *         revisions asked for, overdue and due this week, and what went to Production
 *   me    the engineer: the inquiries and orders assigned to them, most urgent first
 *
 * Every number is a count of live records (inquiries and orders); nothing here is typed.
 */
const TILES = [
  ["unassigned", "To assign", "head"], ["notStarted", "Not started"], ["inProgress", "In progress"], ["withCustomer", "With the customer"],
  ["revisions", "Revisions asked"], ["overdue", "Overdue"], ["dueThisWeek", "Due this week"], ["toConvert", "Approved — Sales to convert"], ["handedOver30d", "To Production (30 days)"],
];

/*
 * Round 124: a figure opens the rows behind it. `focus` (in the address, so Design home can link
 * straight to "overdue") keeps only the open rows with that flag — a filter over the rows already
 * loaded, the same flags the server counted; nothing is asked of the server and nothing is changed.
 */
const FOCUS = {
  unassigned: { label: "To assign", test: (i) => i.flags.unassigned },
  notStarted: { label: "Not started", test: (i) => i.flags.notStarted },
  inProgress: { label: "In progress", test: (i) => Boolean(i.engineer && i.startedAt && !i.flags.withCustomer) },
  withCustomer: { label: "With the customer", test: (i) => i.flags.withCustomer },
  revision: { label: "Revisions asked", test: (i) => i.flags.revision },
  overdue: { label: "Overdue", test: (i) => i.flags.overdue },
  dueSoon: { label: "Due this week", test: (i) => i.flags.dueSoon },
};
const FOCUS_OF_TILE = { unassigned: "unassigned", notStarted: "notStarted", inProgress: "inProgress", withCustomer: "withCustomer", revisions: "revision", overdue: "overdue", dueThisWeek: "dueSoon" };

export default function DesignWorkbench({ view = "me" }) {
  const head = view === "head";
  const [sp, setSp] = useSearchParams();
  const { data: d, loading, error, reload } = useResource("/design/workbench", { view }, { live: ["OrderInquiry", "SalesOrder", "WorkOrder"] });
  if (loading && !d) return <Skeleton height={360} />;
  if (error && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The workbench could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>;
  if (!d) return null;
  const focusKey = FOCUS[sp.get("focus")] && !(sp.get("focus") === "unassigned" && !head) ? sp.get("focus") : "";
  const setFocus = (f) => { const n = new URLSearchParams(sp); if (f && f !== focusKey) n.set("focus", f); else n.delete("focus"); setSp(n, { replace: true }); };
  const open = d.items.filter((i) => !i.flags.finished);
  const items = focusKey ? open.filter(FOCUS[focusKey].test) : open;
  const finished = d.items.filter((i) => i.flags.finished);
  return (
    <>
      <PageHeader eyebrow="Design" title={<>{head ? <Crown size={20} style={{ verticalAlign: -3 }} /> : <UserCheck size={20} style={{ verticalAlign: -3 }} />} {head ? "Design Head dashboard" : "My design work"}</>}
        subtitle={head ? `Allocation, workload, customer approvals, deadlines and handovers${d.scope.lines ? ` — ${d.scope.lines.join(", ")}` : " — every product line"}.` : "The inquiries and orders the Design Head assigned to you, most urgent first."} />
      <div className="dz-kpibox">
      <ul className="dz-kpis dz-kpis--5" aria-label={head ? "The department at a glance — click a figure to list its rows" : "Your work at a glance — click a figure to list its rows"}>
        {TILES.filter(([, , only]) => !only || head).map(([k, label]) => {
          const f = FOCUS_OF_TILE[k];
          const n = d.kpis[k] ?? 0;
          const tone = (k === "overdue" && n) ? "is-alert" : (k === "unassigned" && n) ? "is-warn" : null;
          return (
            <li key={k}>
              {f ? (
                <button type="button" className={cn("dz-kpi", tone, focusKey === f && "is-on")} aria-pressed={focusKey === f} onClick={() => setFocus(f)}>
                  <span className="dz-kpi__n">{n}</span><span className="dz-kpi__l">{label}</span>
                </button>
              ) : (
                <div className={cn("dz-kpi", tone)}><span className="dz-kpi__n">{n}</span><span className="dz-kpi__l">{label}</span></div>
              )}
            </li>
          );
        })}
      </ul>
      </div>
      {focusKey && (
        <div className="dz-filters" role="status">
          <span className="dz-chip">Showing only: {FOCUS[focusKey].label} ({items.length})
            <button type="button" aria-label="Show all open work" title="Show all open work" onClick={() => setFocus("")}><X size={13} aria-hidden="true" /></button>
          </span>
        </div>
      )}

      <div className="twr-grid">
        <div className="inq-wide"><Panel title={focusKey ? `${head ? "Open design work" : "My open work"} — ${FOCUS[focusKey].label.toLowerCase()}` : head ? "Open design work" : "My open work"}>
          {!items.length ? <EmptyState title="Nothing open" body={focusKey ? `No open work is “${FOCUS[focusKey].label.toLowerCase()}”.` : head ? "No inquiry or order is waiting on Design." : "Nothing is assigned to you right now."} /> : (
            <table className="twr-table">
              <thead><tr><th>Record</th><th>Customer</th><th>Line</th><th>Stage</th>{head && <th>Engineer</th>}<th>Due</th><th>Customer approval</th></tr></thead>
              <tbody>{items.map((i) => (
                <tr key={`${i.kind}:${i._id}`} className={i.flags.overdue ? "inq-row--late" : ""}>
                  <td data-label="Record"><Link to={i.link}><b>{i.number}</b></Link><div className="twr-small twr-muted">{i.kind === "inquiry" ? "Inquiry" : "Sales order"}{i.fromInquiry ? ` · from ${i.fromInquiry}` : ""}{i.title ? ` · ${i.title}` : ""}</div></td>
                  <td data-label="Customer">{i.customer || "—"}</td>
                  <td data-label="Line">{i.lines?.join(", ") || "—"}</td>
                  <td data-label="Stage">{i.stage}{i.flags.notStarted && <div className="twr-small twr-muted">not started</div>}</td>
                  {head && <td data-label="Engineer">{i.engineer?.name || <StatusPill value="To assign" tone="warn" />}</td>}
                  <td data-label="Due">{i.dueDate ? <span className={i.flags.overdue ? "dw-late" : ""}>{fmtDate(i.dueDate)}{i.flags.overdue ? " · overdue" : ""}</span> : "—"}</td>
                  <td data-label="Customer approval"><StatusPill value={APPROVAL_WORD[i.approvalStatus] || "—"} tone={APPROVAL_TONE[i.approvalStatus]} />{i.rounds ? <span className="twr-small twr-muted"> {i.rounds} round(s)</span> : null}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </Panel></div>

        {head && (
          <div className="inq-wide"><Panel title="Engineers' load">
            {!d.engineers.length ? <p className="twr-empty">No work is assigned yet.</p> : (
              <table className="twr-table">
                <thead><tr><th>Engineer</th><th className="num">Open</th><th className="num">Not started</th><th className="num">With customer</th><th className="num">Revisions</th><th className="num">Overdue</th><th className="num">Due this week</th><th className="num">To Production (30 d)</th></tr></thead>
                <tbody>{d.engineers.map((e) => (
                  <tr key={e._id}>
                    <td data-label="Engineer"><b>{e.name}</b></td>
                    <td data-label="Open" className="num">{e.open}</td><td data-label="Not started" className="num">{e.notStarted}</td><td data-label="With customer" className="num">{e.withCustomer}</td>
                    <td data-label="Revisions" className="num">{e.revisions}</td><td data-label="Overdue" className={`num${e.overdue ? " dw-late" : ""}`}>{e.overdue}</td><td data-label="Due this week" className="num">{e.dueThisWeek}</td><td data-label="To Production (30 d)" className="num">{e.handedOver30d}</td>
                  </tr>
                ))}</tbody>
              </table>
            )}
          </Panel></div>
        )}

        <Panel title="Handed to Production — last 30 days">
          {!d.handovers.length ? <p className="twr-empty">Nothing handed over in the last 30 days.</p> : (
            <ul className="o2c-list">{d.handovers.map((h) => (
              <li key={h._id}><div className="o2c-list__head"><Link to={h.link}><b>{h.number}</b></Link>{h.direct && <StatusPill value="Forwarded by management" tone="warn" />}</div>
                <div className="twr-small twr-muted">{fmtDate(h.at)} · {h.byName || "—"}{h.engineer ? ` · engineer ${h.engineer}` : ""}</div></li>
            ))}</ul>
          )}
        </Panel>

        {finished.length > 0 && (
          <Panel title="Approved inquiries — with Sales to convert">
            <ul className="o2c-list">{finished.map((i) => <li key={`${i.kind}:${i._id}`}><Link to={i.link}><b>{i.number}</b></Link> <span className="twr-small twr-muted">{i.customer || ""} · {i.stage}</span></li>)}</ul>
          </Panel>
        )}
      </div>
    </>
  );
}
