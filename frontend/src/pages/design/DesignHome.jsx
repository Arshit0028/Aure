import { Link } from "react-router-dom";
import { CircleAlert, MessageSquareText, PencilRuler, FileCheck2, UserCheck, Crown, Layers, Calculator, ChartNoAxesColumn, ArrowRight } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, StatusPill, fmtDate } from "../../components/primitives.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import "../../styles/exchange.css";

/**
 * The Design workspace (/design/home): the department's modules, each with what waits on it, and
 * the work that needs someone now. Reads the design workbench (GET /api/design/workbench — the
 * Design Head sees the department, an engineer their own work) and the document exchange inbox
 * (GET /api/document-exchange/inbox?side=DESIGN). Every figure is a count of live records.
 */
export default function DesignHome() {
  const { can } = useAuth();
  const head = can("design.approve", "approvals.approve");
  const { data: d, loading, error, reload } = useResource("/design/workbench", { view: head ? "head" : "me" }, { live: ["OrderInquiry", "SalesOrder", "WorkOrder"] });
  const { data: inbox, meta: inboxMeta } = useResource("/document-exchange/inbox", { side: "DESIGN", state: "pending" }, { live: ["DocumentTransmittal"], quiet: true });

  if (loading && !d) return <Skeleton height={360} />;
  if (error && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The Design workspace could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>;
  if (!d) return null;

  const open = d.items.filter((i) => !i.flags.finished);
  const inquiries = open.filter((i) => i.kind === "inquiry");
  const orders = open.filter((i) => i.kind === "order");
  const toAnswer = inboxMeta?.counts?.pending ?? (inbox || []).length;
  const k = d.kpis || {};

  const MODULES = [
    { to: "/design/inquiries", icon: MessageSquareText, title: "Order inquiries", body: "Requirements Sales sent before there is an order: product, BOM, costing and the customer's approval.", n: inquiries.length, nLabel: "open", show: can("design.read") },
    { to: "/design", icon: PencilRuler, title: "Sales orders", body: "Confirmed orders handed over by Sales: technical review, BOM, drawings, final cost, freeze and hand-over to Production.", n: orders.length, nLabel: "on the desk", show: can("design.read") },
    { to: "/design/documents", icon: FileCheck2, title: "Document exchange", body: "Documents from Sales to answer Accepted, Not accepted or On hold — and the answers to what Design sent.", n: toAnswer, nLabel: "to answer", alert: toAnswer > 0, show: can("design.read") },
    { to: "/design/my-work", icon: UserCheck, title: "My design work", body: "What the Design Head assigned to you, most urgent first.", n: head ? null : k.total, nLabel: "open", show: can("design.update") },
    { to: "/design/head", icon: Crown, title: "Design Head dashboard", body: "Allocation, each engineer's load, deadlines, customer approvals and hand-overs.", n: head ? k.unassigned : null, nLabel: "to assign", alert: head && k.unassigned > 0, show: head },
    { to: "/design/packages", icon: Layers, title: "Engineering", body: "Design packages and drawings, bills of material and BOM status by product.", show: can("design.read"), more: [["/production/boms", "Bills of material"], ["/production/boms/products", "BOM status by product"]] },
    { to: "/costing/requests", icon: Calculator, title: "Costing & pricing", body: "Costing requests, work order costing and product prices.", show: can("costing.read"), more: [["/costing/work-orders", "Work order costing"], ["/masters/products", "Product prices"]] },
    { to: "/dashboards/engineering", icon: ChartNoAxesColumn, title: "Reports", body: "The Design dashboard: throughput, approvals and turnaround.", show: can("design.read", "costing.read", "production.read") },
  ].filter((m) => m.show);

  const urgent = open.filter((i) => i.flags.overdue || i.flags.unassigned || i.flags.revision).slice(0, 8);
  const TILES = [["total", "Open work"], ["unassigned", "To assign", head], ["withCustomer", "With the customer"], ["revisions", "Revisions asked"], ["overdue", "Overdue"], ["dueThisWeek", "Due this week"], ["handedOver30d", "To Production (30 days)"]];

  return (
    <>
      <PageHeader eyebrow="Design" title="Design workspace"
        subtitle={`${head ? "The department" : "Your work"}${d.scope?.lines ? ` — ${d.scope.lines.join(", ")}` : ""}: Sales sends inquiries, orders and documents here; Design releases orders to Production.`} />
      <div className="inq-tiles" role="list" aria-label="Design at a glance">
        {TILES.filter(([, , only]) => only !== false).map(([key, label]) => (
          <div key={key} role="listitem" className={`inq-tile${key === "overdue" && k[key] ? " is-alert" : ""}${key === "unassigned" && k[key] ? " is-warn" : ""}`}><span className="inq-tile__n">{k[key] ?? 0}</span><span className="inq-tile__l">{label}</span></div>
        ))}
        <div role="listitem" className={`inq-tile${toAnswer ? " is-warn" : ""}`}><span className="inq-tile__n">{toAnswer}</span><span className="inq-tile__l">Documents to answer</span></div>
      </div>

      <nav className="dh-modules" aria-label="Design modules">
        {MODULES.map((m) => (
          <div key={m.to} className={`dh-mod${m.alert ? " is-alert" : ""}`}>
            <Link to={m.to} className="dh-mod__main">
              <span className="dh-mod__icon" aria-hidden="true"><m.icon size={18} /></span>
              <span className="dh-mod__title">{m.title}</span>
              {m.n != null && <span className="dh-mod__n"><b>{m.n}</b> {m.nLabel}</span>}
              <span className="dh-mod__body">{m.body}</span>
            </Link>
            {m.more && <span className="dh-mod__more">{m.more.map(([to, label]) => <Link key={to} to={to}>{label} <ArrowRight size={11} aria-hidden="true" /></Link>)}</span>}
          </div>
        ))}
      </nav>

      <div className="twr-grid" style={{ marginTop: 14 }}>
        <Panel title="Needs someone now">
          {!urgent.length ? <p className="twr-empty">Nothing overdue, unassigned or waiting on a revision.</p> : (
            <ul className="o2c-list">{urgent.map((i) => (
              <li key={`${i.kind}:${i._id}`}>
                <div className="o2c-list__head"><Link to={i.link}><b>{i.number}</b></Link>
                  <StatusPill value={i.flags.overdue ? "Overdue" : i.flags.unassigned ? "To assign" : "Revision asked"} tone={i.flags.overdue ? "alert" : "warn"} /></div>
                <div className="twr-small twr-muted">{i.kind === "inquiry" ? "Inquiry" : "Sales order"} · {i.customer || "—"} · {i.stage}{i.engineer ? ` · ${i.engineer.name}` : ""}{i.dueDate ? ` · due ${fmtDate(i.dueDate)}` : ""}</div>
              </li>
            ))}</ul>
          )}
        </Panel>
        <Panel title="Documents from Sales to answer" actions={<Link className="btn btn--sm btn--ghost" to="/design/documents">All</Link>}>
          {!(inbox || []).length ? <p className="twr-empty">Nothing waiting on Design.</p> : (
            <ul className="o2c-list">{inbox.slice(0, 6).map((t) => (
              <li key={t._id}>
                <div className="o2c-list__head"><Link to={t.link}><b>{t.entityNumber}</b></Link><span className="twr-small twr-muted">{t.number}</span></div>
                <div className="twr-small twr-muted">{t.items.length} document(s) · {t.purposeLabel} · {t.sentByName} · {fmtDate(t.sentAt)}</div>
              </li>
            ))}</ul>
          )}
        </Panel>
      </div>
    </>
  );
}
