import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CalendarDays, List, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { useToast } from "../../context/ToastContext.jsx";
import { financeApi, fmtMoney, fmtDate, errMsg } from "./financeApi.js";

const URGENCY_CLS = {
  OVERDUE: "bg-rose-100 text-rose-800 border-rose-300",
  CRITICAL: "bg-rose-50 text-rose-700 border-rose-200",
  WARNING: "bg-amber-50 text-amber-800 border-amber-200",
  UPCOMING: "bg-indigo-50 text-indigo-700 border-indigo-200",
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export default function FinanceCalendar() {
  const toast = useToast();
  const [view, setView] = useState("calendar");
  const [trackFilter, setTrackFilter] = useState("");
  const [cursor, setCursor] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const load = async () => {
      setLoading(true);
      try {
        const from = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1).toISOString().slice(0, 10);
        const to = new Date(cursor.getFullYear(), cursor.getMonth() + 6, 0).toISOString().slice(0, 10);
        const res = await financeApi.calendar({ from, to });
        setEvents(res?.events || []);
      } catch (e) {
        toast.error(errMsg(e));
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [cursor]); // eslint-disable-line react-hooks/exhaustive-deps

  const filtered = useMemo(
    () => (trackFilter ? events.filter((e) => e.track === trackFilter) : events),
    [events, trackFilter],
  );

  const byDate = useMemo(() => {
    const map = new Map();
    for (const ev of filtered) {
      const list = map.get(ev.date) || [];
      list.push(ev);
      map.set(ev.date, list);
    }
    return map;
  }, [filtered]);

  const monthCells = useMemo(() => {
    const year = cursor.getFullYear();
    const month = cursor.getMonth();
    const firstDow = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < firstDow; i += 1) cells.push(null);
    for (let d = 1; d <= daysInMonth; d += 1) {
      const iso = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      cells.push({ day: d, iso, items: byDate.get(iso) || [] });
    }
    return cells;
  }, [cursor, byDate]);

  const monthTitle = cursor.toLocaleDateString("en-IN", { month: "long", year: "numeric" });

  return (
    <div className="mx-auto max-w-[1440px] space-y-5 pb-10">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-indigo-600">Finance Portal · Deadlines</div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Expiry Calendar &amp; Obligation Timeline</h1>
          <p className="mt-0.5 text-sm text-muted">Track guarantee expiries, claim deadlines, renewal dates, and contractual milestones independently.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select className="input" style={{ width: 200 }} value={trackFilter} onChange={(e) => setTrackFilter(e.target.value)}>
            <option value="">All Deadline Tracks</option>
            <option value="EXPIRY">Guarantee Expiry</option>
            <option value="CLAIM_EXPIRY">Claim Expiry Deadline</option>
            <option value="RENEWAL">Renewal Due Date</option>
            <option value="CONTRACT_OBLIGATION">Contractual Obligation</option>
          </select>
          <div className="inline-flex rounded-xl border border-line surface p-0.5">
            <button type="button" className={`btn btn--sm ${view === "calendar" ? "btn--primary" : "btn--ghost"}`} onClick={() => setView("calendar")}>
              <CalendarDays size={13} /> Calendar
            </button>
            <button type="button" className={`btn btn--sm ${view === "timeline" ? "btn--primary" : "btn--ghost"}`} onClick={() => setView("timeline")}>
              <List size={13} /> Timeline
            </button>
          </div>
        </div>
      </div>

      {view === "calendar" ? (
        <div className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}><ChevronLeft size={16} /></button>
              <h2 className="min-w-[160px] text-center text-base font-semibold text-ink">{monthTitle}</h2>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}><ChevronRight size={16} /></button>
            </div>
            <button type="button" className="btn btn--sm" onClick={() => { const d = new Date(); setCursor(new Date(d.getFullYear(), d.getMonth(), 1)); }}>Today</button>
          </div>

          <div className="grid grid-cols-7 gap-2 text-center text-[11px] font-semibold uppercase tracking-wide text-muted pb-2">
            {WEEKDAYS.map((w) => <div key={w}>{w}</div>)}
          </div>
          <div className="grid grid-cols-7 gap-2">
            {monthCells.map((cell, idx) => (
              <div key={cell ? cell.iso : `pad-${idx}`} className={`min-h-[104px] rounded-xl border p-2 ${cell ? "border-line bg-white/50 dark:bg-slate-900/30" : "border-transparent bg-transparent"}`}>
                {cell && (
                  <>
                    <div className="text-right text-xs font-semibold tabular-nums text-muted">{cell.day}</div>
                    <div className="mt-1 space-y-1">
                      {cell.items.slice(0, 3).map((ev) => (
                        <Link
                          key={ev.id}
                          to={`/finance-portal/obligations?id=${ev.obligationId}`}
                          className={`block truncate rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${URGENCY_CLS[ev.urgency] || URGENCY_CLS.UPCOMING}`}
                          title={`${ev.label} · ${ev.guaranteeNumber || ev.obligationNumber} · ${ev.customerName}`}
                        >
                          {ev.instrumentType} · {ev.guaranteeNumber || ev.obligationNumber}
                        </Link>
                      ))}
                      {cell.items.length > 3 && <div className="text-[10px] text-muted">+{cell.items.length - 3} more</div>}
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-line surface p-5 shadow-xs">
          {loading ? (
            <p className="py-8 text-center text-sm text-muted">Loading chronological obligation timeline…</p>
          ) : !filtered.length ? (
            <p className="py-8 text-center text-sm text-muted">No scheduled financial deadlines in this window.</p>
          ) : (
            <div className="divide-y divide-line">
              {filtered.map((ev) => (
                <Link key={ev.id} to={`/finance-portal/obligations?id=${ev.obligationId}`} className="flex flex-wrap items-center justify-between gap-3 py-3.5 hover:opacity-80">
                  <div className="flex items-center gap-3">
                    <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${URGENCY_CLS[ev.urgency] || URGENCY_CLS.UPCOMING}`}>{ev.urgency}</span>
                    <div>
                      <div className="text-xs font-semibold text-ink">{ev.label} — {ev.guaranteeNumber || ev.obligationNumber}</div>
                      <div className="text-xs text-muted">{ev.customerName} · {ev.entityNumber} · {ev.issuingBank || "Bank"}</div>
                    </div>
                  </div>
                  <div className="text-right text-xs tabular-nums">
                    <div className="font-semibold text-ink">{fmtMoney(ev.amountDisplay, ev.currency)}</div>
                    <div className="text-muted"><Clock size={11} className="inline mr-1" /> {fmtDate(ev.date)} ({ev.daysRemaining < 0 ? `${Math.abs(ev.daysRemaining)}d overdue` : `in ${ev.daysRemaining}d`})</div>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
