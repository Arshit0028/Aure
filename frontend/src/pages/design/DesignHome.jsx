import { Link } from "react-router-dom";
import { CircleAlert, MessageSquareText, FileCheck2, Calculator, ChartNoAxesColumn, ArrowRight, Boxes, Library, ClipboardList } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, StatusPill, fmtDate } from "../../components/primitives.jsx";
import { DESIGN_STEPS, StepPipeline, SectionHead, openCount } from "./designSteps.jsx";
import { cn } from "../../lib/cn.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import "../../styles/exchange.css";
import "../../styles/design-workspace.css";

/**
 * Design home (/design/home): what waits on Design today, how an order moves through Design, and
 * what each Design screen is for.
 *
 * Reads exactly what it read before round 124 — the design workbench (GET /api/design/workbench:
 * the Design Head sees the department, an engineer their own work) and the document exchange inbox
 * (GET /api/document-exchange/inbox?side=DESIGN). Every figure is a count of live records. Round 124
 * changed the presentation only: each figure now opens the list behind it, the orders are shown by
 * workflow step, and every Design screen is listed with a plain sentence about what it does.
 */
export default function DesignHome() {
  const { can, roleCodes } = useAuth();
  const head = can("design.approve", "approvals.approve", "admin.update") || (roleCodes.includes("DESIGN_COORDINATOR") && can("design.read"));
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

  /* Orders at each step — the same steps, in the same order, as the work desk. */
  const byStep = Object.fromEntries(DESIGN_STEPS.map((s) => [s.key, orders.filter((o) => o.step === s.key).length]));
  /* A step opens the work desk filtered to it; an engineer's home counts their own orders, so their link does too. */
  const deskAt = (step) => `/design/workspace?view=orders${step ? `&tab=${step}` : ""}${head ? "" : "&engineer=me"}`;
  const work = `/design/workspace?view=${head ? "team" : "my"}`;

  const TILES = [
    { key: "total", label: "Open work", hint: "Orders and pre-sales requests", to: work },
    head && { key: "unassigned", label: "To assign", hint: "No engineer yet", to: `${work}&focus=unassigned`, tone: k.unassigned ? "warn" : null },
    { key: "overdue", label: "Overdue", hint: "Past the due date", to: `${work}&focus=overdue`, tone: k.overdue ? "alert" : null },
    { key: "dueThisWeek", label: "Due this week", hint: "Due in the next 7 days", to: `${work}&focus=dueSoon` },
    { key: "withCustomer", label: "With the customer", hint: "Drawings out for approval", to: `${work}&focus=withCustomer` },
    { key: "revisions", label: "Revisions asked", hint: "The customer asked for changes", to: `${work}&focus=revision`, tone: k.revisions ? "warn" : null },
    { key: "handedOver30d", label: "To Production (30 days)", hint: "Handed over in the last 30 days", to: work },
    { key: "documents", label: "Documents to answer", hint: "Sent by Sales", to: "/design/documents", value: toAnswer, tone: toAnswer ? "warn" : null },
  ].filter(Boolean);

  const TOOLS = [
    { to: "/design/workspace?view=orders", icon: MessageSquareText, title: "Design work desk", n: orders.length, nLabel: "orders open", show: can("design.read"),
      body: "Every sales order with Design, step by step: receive it, review the PO, attach the BOM and drawings, finalise the cost, freeze and hand over to Production." },
    { to: "/design/workspace?view=requests", icon: ClipboardList, title: "Pre-sales requests", n: inquiries.length, nLabel: "open", show: can("design.read"),
      body: "Inquiries from Sales before there is an order: settle the product and BOM, have each line costed, and take the drawings to the customer." },
    { to: "/engineering/packages", icon: Boxes, title: "Order packages", show: can("production.read", "design.read"),
      body: "One folder per order line: the BOM and drawings it is built to, and the work order that builds it." },
    { to: "/design/documents", icon: FileCheck2, title: "Document exchange", n: toAnswer, nLabel: "to answer", show: can("design.read"),
      body: "Documents Sales sends for Design to answer — Accepted, Not accepted or On hold — and what Design sent back." },
    { to: "/design/library", icon: Library, title: "Design Product Library", show: can("design.read"),
      body: "Every Product Master product with its specifications, photos, GTP, drawings and controlled BOM revisions." },
    { to: "/costing/workspace", icon: Calculator, title: "Costing", show: can("costing.read"),
      body: "Costing requests from Sales, inquiry estimates, and the actual cost of each work order." },
    { to: "/dashboards/engineering", icon: ChartNoAxesColumn, title: "Design dashboard", show: can("design.read", "costing.read", "production.read"),
      body: "Charts of workload, customer approvals and handovers over time." },
  ].filter((t) => t.show);

  const urgent = open.filter((i) => i.flags.overdue || i.flags.unassigned || i.flags.revision).slice(0, 8);

  return (
    <div className="dz">
      <PageHeader eyebrow="Design" title="Design home"
        subtitle={`${head ? "The department" : "Your work"}${d.scope?.lines ? ` — ${d.scope.lines.join(", ")}` : ""}. Sales sends inquiries, orders and documents to Design; Design prepares the BOM, drawings and cost, then hands each order to Production.`}
        actions={can("design.read") ? <Link className="btn btn--primary" to="/design/workspace?view=orders">Open the work desk <ArrowRight size={14} aria-hidden="true" /></Link> : null} />

      <SectionHead title="At a glance" note="Click a figure to open the work behind it." />
      <div className="dz-kpibox">
      <ul className="dz-kpis" aria-label="Design at a glance">
        {TILES.map((t) => {
          const value = t.value ?? k[t.key] ?? 0;
          return (
            <li key={t.key}>
              <Link to={t.to} className={cn("dz-kpi", t.tone && `is-${t.tone}`)} aria-label={`${t.label}: ${value}`}>
                <span className="dz-kpi__n">{value}</span>
                <span className="dz-kpi__l">{t.label}</span>
                <span className="dz-kpi__h">{t.hint}</span>
              </Link>
            </li>
          );
        })}
      </ul>
      </div>

      <SectionHead title={head ? "Sales orders by step" : "Your sales orders by step"}
        note="Every order goes through these eight steps, in this order. Click a step to see its orders on the work desk."
        to={deskAt("")} linkLabel={`All open orders (${openCount(byStep)})`} />
      <StepPipeline counts={byStep} hrefFor={deskAt} showAll={false} showDone={false} label={head ? "Sales orders by Design step" : "Your sales orders by Design step"} />

      <div className="twr-grid dz-panels">
        <Panel title="Needs someone now" actions={<Link className="btn btn--sm btn--ghost" to={work}>All work</Link>}>
          {!urgent.length ? <p className="twr-empty">Nothing overdue, unassigned or waiting on a revision.</p> : (
            <ul className="o2c-list">{urgent.map((i) => (
              <li key={`${i.kind}:${i._id}`}>
                <div className="o2c-list__head"><Link to={i.link}><b>{i.number}</b></Link>
                  <StatusPill value={i.flags.overdue ? "Overdue" : i.flags.unassigned ? "To assign" : "Revision asked"} tone={i.flags.overdue ? "alert" : "warn"} /></div>
                <div className="twr-small twr-muted">{i.kind === "inquiry" ? "Pre-sales request" : "Sales order"} · {i.customer || "—"} · {i.stage}{i.engineer ? ` · ${i.engineer.name}` : ""}{i.dueDate ? ` · due ${fmtDate(i.dueDate)}` : ""}</div>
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

      <SectionHead title="Everything in Design" note="What each Design screen is for. The same screens are in the Design menu on the left." />
      <nav className="dz-tools" aria-label="Design screens">
        {TOOLS.map((t) => (
          <Link key={t.to} to={t.to} className="dz-tool">
            <span className="dz-tool__icon" aria-hidden="true"><t.icon size={18} /></span>
            <span className="dz-tool__title">{t.title}</span>
            {t.n != null ? <span className={cn("dz-tool__n", t.n > 0 && "is-on")}>{t.n} {t.nLabel}</span> : <span />}
            <span className="dz-tool__body">{t.body}</span>
            <span className="dz-tool__go" aria-hidden="true">Open <ArrowRight size={12} /></span>
          </Link>
        ))}
      </nav>
    </div>
  );
}
