import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { CalendarDays, List } from "lucide-react";
import { useResource } from "../api/hooks.js";
import Calendar, { dayKey, viewRange } from "./Calendar.jsx";
import "../styles/myspace.css";

/**
 * The company's coming holidays — read from the holiday master (HR › Holidays), never typed
 * here. A list of the next few, or a small month calendar. Shown under the profile on each
 * dashboard and on My profile, for every signed-in person.
 */

const KIND = { NATIONAL: "National", FESTIVAL: "Festival", OPTIONAL: "Optional" };
const TONE = { NATIONAL: "bad", FESTIVAL: "warn", OPTIONAL: "neutral" };
const local = (day) => new Date(`${day}T00:00:00`);
export const whenLabel = (n) => (n === 0 ? "Today" : n === 1 ? "Tomorrow" : n < 0 ? `${-n} day${n === -1 ? "" : "s"} ago` : `in ${n} days`);
export const scopeLabel = (h) => {
  const where = h.allPlants ? "All plants" : (h.plants || []).map((p) => p.code).join(", ") || "—";
  const depts = (h.departments || []).map((d) => d.name || d.code).filter(Boolean);
  return depts.length ? `${where} · ${depts.join(", ")}` : where;
};

export default function UpcomingHolidays({ limit = 5, days = 180, title = "Upcoming holidays", allowCalendar = true }) {
  const [mode, setMode] = useState("list");
  const [month, setMonth] = useState(new Date());
  const [picked, setPicked] = useState(null);
  const { data, loading, error } = useResource("/hr/holidays/upcoming", { days, limit });

  const range = viewRange(month, "month");
  const { data: monthData, loading: monthLoading } = useResource(
    mode === "calendar" ? "/hr/holidays/upcoming" : null,
    { from: dayKey(range.from), days: 41, limit: 60 },
    { skip: mode !== "calendar" },
  );
  const events = useMemo(() => (monthData || []).map((h) => ({
    id: `${h.day}|${h.name}`, start: h.day, allDay: true, title: h.name, meta: `${KIND[h.kind] || h.kind} · ${scopeLabel(h)}`, tone: TONE[h.kind] || "info", h,
  })), [monthData]);
  const pickedList = picked ? (monthData || []).filter((h) => h.day === picked) : [];

  const list = data || [];
  return (
    <section className="ms-card ms-hols" aria-label={title}>
      <header className="ms-hols__head">
        <h2><CalendarDays size={15} aria-hidden="true" /> {title}</h2>
        {allowCalendar && (
          <div className="ms-toggle" role="tablist" aria-label="Show as">
            <button type="button" role="tab" aria-selected={mode === "list"} className={mode === "list" ? "is-on" : ""} onClick={() => setMode("list")} title="List"><List size={14} /><span className="sr-only">List</span></button>
            <button type="button" role="tab" aria-selected={mode === "calendar"} className={mode === "calendar" ? "is-on" : ""} onClick={() => setMode("calendar")} title="Calendar"><CalendarDays size={14} /><span className="sr-only">Calendar</span></button>
          </div>
        )}
      </header>

      <AnimatePresence mode="wait" initial={false}>
        {mode === "list" ? (
          <motion.div key="list" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.14 }}>
            {loading && !data ? (
              <ul className="ms-hols__list" aria-busy="true">{[0, 1, 2].map((i) => <li key={i} className="ms-hols__skel" />)}</ul>
            ) : error && !data ? (
              <p className="ms-muted">Holidays could not be loaded. {error.message || ""}</p>
            ) : !list.length ? (
              <p className="ms-muted">No holidays in the next {Math.round(days / 30)} months on the holiday master.</p>
            ) : (
              <ul className="ms-hols__list">
                {list.map((h) => {
                  const d = local(h.day);
                  return (
                    <li key={`${h.day}|${h.name}`} className={h.inDays <= 7 ? "is-soon" : ""}>
                      <span className="ms-hols__date" aria-hidden="true">
                        <b>{d.getDate()}</b>
                        <small>{d.toLocaleDateString("en-IN", { month: "short" })}</small>
                      </span>
                      <span className="ms-hols__what">
                        <span className="ms-hols__name">{h.name}</span>
                        <span className="ms-hols__sub">
                          {d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })} · {scopeLabel(h)}
                        </span>
                        {h.note && <span className="ms-hols__note">{h.note}</span>}
                      </span>
                      <span className="ms-hols__side">
                        <span className={`ms-kind ms-kind--${String(h.kind).toLowerCase()}`}>{KIND[h.kind] || h.kind}</span>
                        <span className="ms-hols__when">{whenLabel(h.inDays)}</span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </motion.div>
        ) : (
          <motion.div key="cal" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.14 }}>
            <Calendar
              compact
              views={["month"]}
              date={month}
              view="month"
              events={events}
              loading={monthLoading}
              onNavigate={(d) => { setMonth(d); setPicked(null); }}
              onSlot={(d) => setPicked(dayKey(d))}
              onEvent={(e) => setPicked(dayKey(e.start))}
            />
            <div className="ms-hols__picked" aria-live="polite">
              {picked == null
                ? <span className="ms-muted">{events.length ? "Tap a marked day for the holiday." : "No holidays this month."}</span>
                : pickedList.length
                  ? pickedList.map((h) => <span key={h.name}><b>{h.name}</b> · {KIND[h.kind] || h.kind} · {scopeLabel(h)}</span>)
                  : <span className="ms-muted">{local(picked).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })} — not a holiday.</span>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <Link to="/hr/holidays" className="ms-link">Holiday calendar →</Link>
    </section>
  );
}
