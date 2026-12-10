import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { cn } from "../../lib/cn.js";

/**
 * Round 124 — how Design's work is presented, in one place.
 *
 * The eight steps a sales order goes through in Design, with the same keys and order as the
 * server's design desk (backend services/o2c/queues.js DESIGN_TABS), and one plain line each so a
 * new engineer can read the workflow off the screen. Presentation only: which step an order is at,
 * and what may be done there, is decided and enforced by the server — nothing here changes it.
 */
export const DESIGN_STEPS = [
  { key: "NEW", label: "New from Sales", hint: "Receive the order Sales handed over" },
  { key: "REVIEW", label: "Technical review", hint: "Check the customer PO and specification" },
  { key: "BOM", label: "BOM", hint: "Attach the bill of materials" },
  { key: "DRAWINGS", label: "Drawings", hint: "Attach the drawings for approval" },
  { key: "COSTING", label: "Finalise cost", hint: "Finalise the cost and submit it" },
  { key: "APPROVAL", label: "Awaiting approval", hint: "Management approves the cost" },
  { key: "FREEZE", label: "Freeze", hint: "Freeze the BOM and drawings" },
  { key: "HANDOVER", label: "Hand over", hint: "Hand the order to Production" },
];
export const DONE_STEP = { key: "DONE", label: "Handed to Production", hint: "Released to Production (last 60 days)" };

/** 0-based position of a step; DONE is past the last one; anything unknown is -1. */
export const stepIndex = (key) => (key === "DONE" ? DESIGN_STEPS.length : DESIGN_STEPS.findIndex((s) => s.key === key));

/** The server's label for a step where it sent one (the desk's `tabs`), else ours. */
export const stepLabel = (key, tabs = []) =>
  tabs.find((t) => t.key === key)?.label || [...DESIGN_STEPS, DONE_STEP].find((s) => s.key === key)?.label || key;

/**
 * Open orders by step, summed from the desk's counts. The counts also carry UNASSIGNED — orders
 * without an engineer, which are already counted at their step — so it is left out here; adding it
 * is what made the desk read "Open work (17)" for nine orders.
 */
export const openCount = (counts = {}) => DESIGN_STEPS.reduce((t, s) => t + (Number(counts[s.key]) || 0), 0);

/** A thin eight-part bar: done steps, the current one, the rest. */
export function StepTrack({ step, tabs, attention = false, className }) {
  const at = stepIndex(step);
  const finished = step === "DONE";
  const label = finished ? stepLabel("DONE", tabs) : at >= 0 ? `Step ${at + 1} of ${DESIGN_STEPS.length} · ${stepLabel(step, tabs)}` : stepLabel(step, tabs);
  return (
    <div className={cn("dz-track", className)} role="img" aria-label={`Design progress: ${label}`}>
      <div className="dz-track__bar" aria-hidden="true">
        {DESIGN_STEPS.map((s, i) => (
          <span key={s.key} title={s.label} className={cn("dz-track__seg", (finished || i < at) && "is-done", i === at && (attention ? "is-attention" : "is-current"))} />
        ))}
      </div>
      <span className="dz-track__label" aria-hidden="true">{label}</span>
    </div>
  );
}

/**
 * The steps as a row of filters (the desk) or links (Design home), each with how many orders are
 * there. `value` is the selected step ("" = every open order); `hrefFor` makes them links instead.
 * `compact` leaves the one-line explanations out of the cards (they stay as the hover text) — the
 * desk uses it, so the filter stays short above the orders. Every step is always on screen: one
 * row where there is room, otherwise wrapped into equal rows (never cut off at the edge).
 */
function StageItem({ k, no, name, hint, compact, n, extra, on, href, onChange }) {
  const body = (
    <>
      <span className="dz-stage__top"><span className="dz-stage__no">{no}</span><span className="dz-stage__n">{n}</span></span>
      <span className="dz-stage__name">{name}</span>
      {hint && !compact && <span className="dz-stage__hint">{hint}</span>}
    </>
  );
  const cls = cn("dz-stage", on && "is-on", !n && "is-empty", extra);
  const tip = compact ? hint : undefined;
  if (href) return <li><Link className={cls} to={href} title={tip} aria-label={`${name}: ${n}`}>{body}</Link></li>;
  return <li><button type="button" className={cls} title={tip} aria-pressed={on} aria-label={`${name}: ${n}`} onClick={() => onChange?.(k)}>{body}</button></li>;
}

export function StepPipeline({ counts = {}, tabs, value, onChange, hrefFor, showAll = true, showDone = true, compact = false, label = "Orders by Design step" }) {
  const steps = [...DESIGN_STEPS, ...(showDone ? [DONE_STEP] : [])];
  const common = (k) => ({ k, on: value === k, href: hrefFor?.(k), onChange, compact });
  const cells = steps.length + (showAll ? 1 : 0);
  return (
    <div className="dz-flowbox">
      <ol className={cn("dz-flow", `dz-flow--n${cells}`, compact && "dz-flow--compact", showAll && "dz-flow--all")} aria-label={label}>
        {showAll && <StageItem {...common("")} no="All" name="All open work" hint="Every step, 1 to 8" n={openCount(counts)} extra="dz-stage--all" />}
        {steps.map((s, i) => (
          <StageItem key={s.key} {...common(s.key)} no={s.key === "DONE" ? "Done" : `Step ${i + 1}`} name={stepLabel(s.key, tabs)} hint={s.hint} n={Number(counts[s.key]) || 0} extra={s.key === "DONE" ? "dz-stage--done" : undefined} />
        ))}
      </ol>
    </div>
  );
}

/** A section heading with a line of explanation and an optional link on the right. */
export function SectionHead({ title, note, to, linkLabel }) {
  return (
    <div className="dz-section">
      <div>
        <h2>{title}</h2>
        {note && <p>{note}</p>}
      </div>
      {to && <Link className="dz-section__link" to={to}>{linkLabel} <ArrowRight size={13} aria-hidden="true" /></Link>}
    </div>
  );
}
