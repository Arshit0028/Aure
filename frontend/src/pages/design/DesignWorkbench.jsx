import { Link } from "react-router-dom";
import { CircleAlert, Crown, UserCheck } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, EmptyState, Skeleton, StatusPill, fmtDate } from "../../components/primitives.jsx";
import { APPROVAL_WORD, APPROVAL_TONE } from "./designWork.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";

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

export default function DesignWorkbench({ view = "me" }) {
  const head = view === "head";
  const { data: d, loading, error, reload } = useResource("/design/workbench", { view }, { live: ["OrderInquiry", "SalesOrder", "WorkOrder"] });
  if (loading && !d) return <Skeleton height={360} />;
  if (error && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The workbench could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>;
  if (!d) return null;
  const items = d.items.filter((i) => !i.flags.finished);
  const finished = d.items.filter((i) => i.flags.finished);
  return (
    <>
      <PageHeader eyebrow="Design" title={<>{head ? <Crown size={20} style={{ verticalAlign: -3 }} /> : <UserCheck size={20} style={{ verticalAlign: -3 }} />} {head ? "Design Head dashboard" : "My design work"}</>}
        subtitle={head ? `Allocation, workload, customer approvals, deadlines and handovers${d.scope.lines ? ` — ${d.scope.lines.join(", ")}` : " — every product line"}.` : "The inquiries and orders the Design Head assigned to you, most urgent first."} />
      <div className="inq-tiles" role="list">
        {TILES.filter(([, , only]) => !only || head).map(([k, label]) => (
          <div key={k} role="listitem" className={`inq-tile${k === "overdue" && d.kpis[k] ? " is-alert" : ""}${k === "unassigned" && d.kpis[k] ? " is-warn" : ""}`}><span className="inq-tile__n">{d.kpis[k] ?? 0}</span><span className="inq-tile__l">{label}</span></div>
        ))}
      </div>

      <div className="twr-grid">
        <div className="inq-wide"><Panel title={head ? "Open design work" : "My open work"}>
          {!items.length ? <EmptyState title="Nothing open" body={head ? "No inquiry or order is waiting on Design." : "Nothing is assigned to you right now."} /> : (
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
