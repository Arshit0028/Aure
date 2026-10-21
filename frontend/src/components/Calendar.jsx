import { useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronLeft, ChevronRight } from "lucide-react";
import "../styles/calendar.css";

/**
 * A month / week / day calendar for dated things — holidays, follow-ups.
 *
 * Events: { id, start, end?, allDay?, title, meta?, tone? } where `start` is a
 * Date, an ISO timestamp, or a plain "YYYY-MM-DD" day (read as that local day,
 * never shifted by the time zone). Weeks start on Monday.
 *
 * Controlled through `date` / `view` + `onNavigate(date, view)`, or left to
 * keep its own. `onSlot(date)` is called for a click on an empty day or hour
 * (to schedule something there); `onEvent(event)` for a click on an event.
 */

const DAY_MS = 864e5;
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** A plain "YYYY-MM-DD" is that local calendar day; anything else is a moment. */
export function toDate(v) {
  if (v instanceof Date) return v;
  const s = String(v || "");
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(s);
}
export const dayKey = (d) => {
  const x = toDate(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};
export const startOfDay = (d) => { const x = toDate(d); return new Date(x.getFullYear(), x.getMonth(), x.getDate()); };
export const addDays = (d, n) => { const x = startOfDay(d); x.setDate(x.getDate() + n); return x; };
export const startOfWeek = (d) => { const x = startOfDay(d); return addDays(x, -((x.getDay() + 6) % 7)); };
const startOfMonth = (d) => { const x = toDate(d); return new Date(x.getFullYear(), x.getMonth(), 1); };
const sameDay = (a, b) => dayKey(a) === dayKey(b);
const time = (d) => toDate(d).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

/** The range a view shows — for loading only what is on screen. */
export function viewRange(date, view) {
  if (view === "day") return { from: startOfDay(date), to: addDays(date, 1) };
  if (view === "week") { const s = startOfWeek(date); return { from: s, to: addDays(s, 7) }; }
  const s = startOfWeek(startOfMonth(date));
  return { from: s, to: addDays(s, 42) };
}

function title(date, view) {
  const d = toDate(date);
  if (view === "day") return d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  if (view === "week") {
    const s = startOfWeek(d);
    const e = addDays(s, 6);
    const sameMonth = s.getMonth() === e.getMonth();
    return `${s.toLocaleDateString("en-IN", { day: "numeric", ...(sameMonth ? {} : { month: "short" }) })} – ${e.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`;
  }
  return d.toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

export default function Calendar({
  events = [],
  date: dateProp,
  view: viewProp,
  views = ["month", "week", "day"],
  onNavigate,
  onEvent,
  onSlot,
  loading = false,
  toolbar,
  compact = false,
  maxPerDay = 3,
}) {
  const [own, setOwn] = useState({ date: new Date(), view: views[0] });
  const date = dateProp ? toDate(dateProp) : own.date;
  const view = viewProp || own.view;
  const go = (d, v = view) => {
    if (onNavigate) onNavigate(d, v);
    if (!dateProp || !viewProp) setOwn({ date: d, view: v });
  };
  const step = (dir) => go(view === "day" ? addDays(date, dir) : view === "week" ? addDays(date, 7 * dir) : new Date(date.getFullYear(), date.getMonth() + dir, 1));

  /* Events by local day, ordered: all-day first, then by time. */
  const byDay = useMemo(() => {
    const map = new Map();
    for (const e of events) {
      const start = toDate(e.start);
      if (Number.isNaN(start.getTime())) continue;
      const k = dayKey(start);
      map.set(k, [...(map.get(k) || []), { ...e, _start: start, _allDay: e.allDay ?? /^\d{4}-\d{2}-\d{2}$/.test(String(e.start)) }]);
    }
    for (const list of map.values()) list.sort((a, b) => (b._allDay - a._allDay) || a._start - b._start);
    return map;
  }, [events]);
  const today = new Date();

  const event = (e, wide = false) => (
    <button
      key={e.id}
      type="button"
      className={`cal-ev cal-ev--${e.tone || "info"}${wide ? " cal-ev--wide" : ""}`}
      onClick={(ev) => { ev.stopPropagation(); onEvent?.(e); }}
      title={[e.title, e.meta].filter(Boolean).join(" — ")}
    >
      {!e._allDay && <span className="cal-ev__time">{time(e._start)}</span>}
      <span className="cal-ev__title">{e.title}</span>
      {wide && e.meta && <span className="cal-ev__meta">{e.meta}</span>}
    </button>
  );

  return (
    <div className={`cal${compact ? " cal--compact" : ""}`}>
      <div className="cal__bar">
        <div className="cal__nav">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => step(-1)} aria-label="Previous"><ChevronLeft size={15} /></button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => go(new Date())}>Today</button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => step(1)} aria-label="Next"><ChevronRight size={15} /></button>
          <strong className="cal__title">{title(date, view)}</strong>
          {loading && <span className="cal__loading" aria-live="polite">Loading…</span>}
        </div>
        <div className="cal__tools">
          {toolbar}
          {views.length > 1 && (
            <div className="cal__views" role="tablist" aria-label="Calendar view">
              {views.map((v) => (
                <button key={v} type="button" role="tab" aria-selected={view === v} className={`cal__view${view === v ? " is-on" : ""}`} onClick={() => go(date, v)}>
                  {v[0].toUpperCase() + v.slice(1)}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={`${view}:${dayKey(view === "month" ? startOfMonth(date) : view === "week" ? startOfWeek(date) : date)}`}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.16 }}
        >
          {view === "month" && (
            <div className="cal-month" role="grid">
              {WEEKDAYS.map((w) => <div key={w} className="cal-month__dow" role="columnheader">{w}</div>)}
              {Array.from({ length: 42 }, (_, i) => addDays(startOfWeek(startOfMonth(date)), i)).map((d) => {
                const list = byDay.get(dayKey(d)) || [];
                const out = d.getMonth() !== date.getMonth();
                return (
                  <div
                    key={dayKey(d)}
                    role="gridcell"
                    className={`cal-month__day${out ? " is-out" : ""}${sameDay(d, today) ? " is-today" : ""}${list.length ? " has-ev" : ""}`}
                    onClick={() => (onSlot ? onSlot(d) : go(d, views.includes("day") ? "day" : view))}
                  >
                    <span className="cal-month__num">{d.getDate()}</span>
                    <div className="cal-month__evs">
                      {list.slice(0, maxPerDay).map((e) => event(e))}
                      {list.length > maxPerDay && (
                        <button type="button" className="cal-more" onClick={(ev) => { ev.stopPropagation(); go(d, views.includes("day") ? "day" : view); }}>
                          +{list.length - maxPerDay} more
                        </button>
                      )}
                    </div>
                    {list.length > 0 && <span className="cal-month__dots" aria-hidden="true">{list.slice(0, 4).map((e) => <i key={e.id} className={`cal-dot cal-dot--${e.tone || "info"}`} />)}</span>}
                  </div>
                );
              })}
            </div>
          )}

          {view === "week" && (
            <div className="cal-week">
              {Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(date), i)).map((d) => {
                const list = byDay.get(dayKey(d)) || [];
                return (
                  <div key={dayKey(d)} className={`cal-week__col${sameDay(d, today) ? " is-today" : ""}`} onClick={() => onSlot?.(d)}>
                    <button type="button" className="cal-week__head" onClick={(ev) => { ev.stopPropagation(); if (views.includes("day")) go(d, "day"); }}>
                      <span>{WEEKDAYS[(d.getDay() + 6) % 7]}</span> <b>{d.getDate()}</b>
                    </button>
                    <div className="cal-week__evs">
                      {list.length ? list.map((e) => event(e, true)) : <span className="cal-empty">—</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {view === "day" && (
            <div className="cal-day">
              {(byDay.get(dayKey(date)) || []).length === 0 ? (
                <div className="cal-day__empty" onClick={() => onSlot?.(date)}>
                  Nothing on this day.{onSlot ? " Click to add one." : ""}
                </div>
              ) : (
                (byDay.get(dayKey(date)) || []).map((e) => (
                  <div key={e.id} className="cal-day__row">
                    <span className="cal-day__time">{e._allDay ? "All day" : time(e._start)}</span>
                    {event(e, true)}
                  </div>
                ))
              )}
            </div>
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
