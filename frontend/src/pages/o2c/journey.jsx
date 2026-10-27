import { Check, CircleAlert, Clock, Minus } from "lucide-react";
import { fmtDate } from "../../components/primitives.jsx";
import "../../styles/tower.css";

/**
 * The sales order's journey in eight stages (backend services/o2c/journey.js):
 * SO received → Design → Production → Quality → Dispatch → Invoice → Payment → Closed.
 */

export const JOURNEY_STATUS = {
  DONE: "Done", IN_PROGRESS: "In progress", ATTENTION: "Needs attention", WAITING: "Not started", SKIPPED: "Not recorded",
};
const ICON = { DONE: Check, IN_PROGRESS: Clock, ATTENTION: CircleAlert, WAITING: null, SKIPPED: Minus };

/** The eight stages with their status, department, the person on it and the date. */
export function JourneyStepper({ journey = [], current }) {
  return (
    <ol className="twr-journey" aria-label="Sales order journey">
      {journey.map((j, i) => {
        const Icon = ICON[j.status];
        const on = j.key === current;
        return (
          <li key={j.key} className={`twr-step is-${j.status}${on ? " is-current" : ""}`} aria-current={on ? "step" : undefined}>
            <div className="twr-step__top">
              <span className="twr-step__dot" aria-hidden="true">{Icon ? <Icon size={13} /> : <span className="twr-small">{i + 1}</span>}</span>
              <span className="twr-step__label">{j.label}</span>
            </div>
            <div className="twr-step__meta">
              <span className="twr-step__status">{JOURNEY_STATUS[j.status] || j.status}</span>
              {j.total > 0 && j.status !== "DONE" ? ` · ${j.done}/${j.total}` : ""}
              <br />{j.department}{j.person ? ` · ${j.person}` : ""}
              {(j.completedAt || j.startedAt) && <><br />{j.completedAt ? `Done ${fmtDate(j.completedAt)}` : `Since ${fmtDate(j.startedAt)}`}</>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** Eight short bars for a table row. */
export function JourneyDots({ journey }) {
  const stages = journey?.stages || [];
  return (
    <div className="twr-dots" role="img" aria-label={stages.map((s) => `${s.label}: ${JOURNEY_STATUS[s.status] || s.status}`).join("; ")}>
      {stages.map((s) => <span key={s.key} title={`${s.label} — ${JOURNEY_STATUS[s.status] || s.status}`} className={`is-${s.status}${s.key === journey.current ? " is-current" : ""}`} />)}
    </div>
  );
}

/** A label / value list. Empty values show a dash. */
export function Facts({ rows }) {
  return (
    <dl className="twr-facts">
      {rows.filter(Boolean).map(([k, v]) => (
        <div key={k} className="twr-fact"><dt>{k}</dt><dd>{v == null || v === "" ? "—" : v}</dd></div>
      ))}
    </dl>
  );
}
