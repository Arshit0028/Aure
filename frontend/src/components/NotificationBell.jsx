import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import push from "../lib/pushNotifications.js";
import { motion } from "framer-motion";
import { useAuth } from "../context/AuthContext.jsx";
import { useNavigate } from "react-router-dom";
import { Bell, Check, CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";
import { get, post } from "../api/client.js";
import { cachedGet } from "../api/sessionCache.js";
import { onRealtime, onRealtimeStatus, realtimeStatus } from "../api/realtime.js";

/**
 * One bell for the whole plant.
 *
 * In-app notifications used to be a Sales feature — `SalesNotification` rows
 * written by the sales module and read by one sales screen. Every other module
 * sent email and nothing else, so a storekeeper got a mail about a shortage and
 * had nothing in the app, while a salesperson had a bell that knew nothing about
 * production.
 *
 * ── Grouped by desk, not by time ──────────────────────────────────────────
 *
 * A flat reverse-chronological list is the obvious thing and the wrong one here.
 * A plant head holding permissions across six modules gets notifications from
 * all six, and interleaving them by timestamp means scanning past four purchase
 * items to find the quality failure. Grouping by module lets someone check the
 * desk they are currently standing at.
 *
 * ── Live first, polling as the safety net ─────────────────────────────────
 *
 * New notifications arrive over the live channel (api/realtime.js) the moment
 * they are written. Rows are keyed by id, so a repeat of the same event (the
 * server folds it into one row with a count) replaces the row instead of
 * adding a duplicate. While the channel is down the bell polls every minute,
 * as it always did, and re-reads once when the channel comes back.
 */

const SEVERITY = {
  CRITICAL: { icon: CircleAlert, tone: "rose", label: "Critical" },
  WARNING: { icon: TriangleAlert, tone: "amber", label: "Needs attention" },
  SUCCESS: { icon: CircleCheck, tone: "emer", label: "Done" },
  INFO: { icon: Info, tone: "iris", label: "For information" },
};

const MODULE_LABEL = {
  sales: "Sales",
  purchase: "Purchase",
  production: "Production",
  inventory: "Store",
  quality: "Quality",
  design: "Design",
  dispatch: "Dispatch",
  accounts: "Finance",
  admin: "Administration",
};

const POLL_MS = 60_000;
const LIVE_POLL_MS = 5 * 60_000; // with a live channel, just a slow safety net

const PRIORITY = {
  URGENT: { label: "Urgent", cls: "is-urgent" },
  HIGH: { label: "High", cls: "is-high" },
};

/** Newest first, one row per id. */
function mergeRow(rows, row) {
  const rest = rows.filter((r) => r._id !== row._id);
  return [row, ...rest].sort((a, b) => new Date(b.lastOccurredAt || b.createdAt) - new Date(a.lastOccurredAt || a.createdAt)).slice(0, 60);
}

function when(date) {
  const diff = Date.now() - new Date(date).getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days}d ago`;
}

export default function NotificationBell() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  /* Only the app can buzz a phone; on the web this stays hidden. */
  const [phoneOn, setPhoneOn] = useState(true);
  const [data, setData] = useState({ rows: [], unread: 0, byModule: {} });
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const panelRef = useRef(null);

  /*
   * No session, no polling.
   *
   * The bell mounts with the shell, and the shell renders before /auth/me has
   * answered — so the first poll went out with no token and came back 401,
   * every time, on every load. Harmless but noisy, and a console full of
   * expected 401s is a console nobody reads when a real one appears.
   */
  const { user } = useAuth();

  const load = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      /* Silent: the bell polls every minute in the background — a server that is waking up or
         being redeployed must not raise an error toast over whatever the person is doing (round 102). */
      const { data: d } = await cachedGet("/notifications", { limit: 40 }, { silent: true });
      setData(d || { rows: [], unread: 0, byModule: {} });
    } catch {
      /* A bell that cannot reach the server should be quiet, not alarming. */
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) { setData({ rows: [], unread: 0, byModule: {} }); return; }
    load();
  }, [load, user]);

  /* Paused while the tab is hidden: a backgrounded tab polling all afternoon is
     load nobody asked for, and the count is refreshed on focus anyway. */
  const [live, setLive] = useState(realtimeStatus() === "live");
  useEffect(() => onRealtimeStatus((st) => setLive(st === "live")), []);

  /* Live delivery: a new or repeated notification, and count changes from other tabs. */
  useEffect(() => {
    if (!user) return undefined;
    const offNew = onRealtime("notification:new", (row) => {
      /* /auth/me returns `id` (not `_id`). The server only sends a person their own rows; this is a second check. */
      if (!row?._id || String(row.recipient) !== String(user.id || user._id)) return;
      setData((d) => {
        const known = d.rows.find((r) => r._id === row._id);
        const unread = known ? d.unread : d.unread + (row.isRead ? 0 : 1);
        const byModule = known || row.isRead ? d.byModule : { ...d.byModule, [row.module || "other"]: (d.byModule?.[row.module || "other"] || 0) + 1 };
        return { rows: mergeRow(d.rows, row), unread, byModule };
      });
    });
    const offCount = onRealtime("notification:count", ({ unread, read } = {}) => {
      if (read) load(); else if (Number.isFinite(unread)) setData((d) => ({ ...d, unread }));
    });
    const offResync = onRealtime("realtime:resync", load);
    return () => { offNew(); offCount(); offResync(); };
  }, [user, load]);

  useEffect(() => {
    if (!user) return undefined;
    let timer = null;
    const tick = () => { if (!document.hidden) load(); };
    const start = () => { timer = setInterval(tick, live ? LIVE_POLL_MS : POLL_MS); };
    const stop = () => { if (timer) clearInterval(timer); timer = null; };

    start();
    const onVisible = () => { if (document.hidden) stop(); else { load(); start(); } };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stop(); document.removeEventListener("visibilitychange", onVisible); };
  }, [load, user, live]);

  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (panelRef.current && !panelRef.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const rows = useMemo(
    () => (filter ? data.rows.filter((r) => r.module === filter) : data.rows),
    [data.rows, filter],
  );

  const modules = useMemo(
    () => Object.entries(data.byModule || {}).sort((a, b) => b[1] - a[1]),
    [data.byModule],
  );

  const markAll = async () => {
    await post("/notifications/read", {}, { silent: true });
    load();
  };

  const openItem = async (row) => {
    if (!row.isRead) await post("/notifications/read", { ids: [row._id] }, { silent: true });
    setOpen(false);
    if (row.link) navigate(row.link);
    load();
  };

  return (
    <div className="bell" ref={panelRef}>
      <button
        className="bell__trigger"
        onClick={() => setOpen((v) => !v)}
        aria-label={data.unread ? `${data.unread} unread notifications` : "Notifications"}
        aria-expanded={open}
      >
        <Bell size={17} aria-hidden="true" />
        {data.unread > 0 && (
          <span className="bell__count">{data.unread > 99 ? "99+" : data.unread}</span>
        )}
      </button>

      {open && (
        <motion.div className="bell__panel" role="dialog" aria-label="Notifications"
          initial={{ opacity: 0, y: -6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}>
          <header className="bell__head">
            <strong>Notifications</strong>
            {data.unread > 0 && (
              <button className="bell__mark" onClick={markAll}>
                <Check size={12} aria-hidden="true" /> Mark all read
              </button>
            )}
          </header>
          <div className="bell__status">
            <span className={`bell__dot${live ? " is-live" : ""}`} aria-hidden="true" />
            {live ? "Live" : "Updating every minute"}
            {data.unread > 0 && <span className="bell__unread">{data.unread} unread</span>}
          </div>

          {/* One switch, for this phone. Android's own per-app setting sits on
              top of it, and someone who turns it off there turns off everything
              including the urgent ones — which is why this exists separately. */}
          {push.supported() && (
            <label className="bell__phone">
              <input
                type="checkbox"
                checked={phoneOn}
                onChange={async (e) => {
                  const want = e.target.checked;
                  setPhoneOn(want);
                  setPhoneOn(await push.setEnabled(want));
                }}
              />
              <span>Notify this phone</span>
              <small>Urgent and high priority only</small>
            </label>
          )}

          {modules.length > 1 && (
            <div className="bell__filters">
              <button
                className={`chip chip--tiny${filter === "" ? " is-on" : ""}`}
                onClick={() => setFilter("")}
              >
                All
              </button>
              {modules.map(([mod, count]) => (
                <button
                  key={mod}
                  className={`chip chip--tiny${filter === mod ? " is-on" : ""}`}
                  onClick={() => setFilter(mod)}
                >
                  {MODULE_LABEL[mod] || mod}
                  <span className="chip__count">{count}</span>
                </button>
              ))}
            </div>
          )}

          <div className="bell__list">
            {loading && !rows.length && <div className="bell__empty">Checking…</div>}

            {!loading && !rows.length && (
              <div className="bell__empty">
                {filter ? "Nothing from that desk." : "Nothing needs you right now."}
              </div>
            )}

            {rows.map((row) => {
              const sev = SEVERITY[row.severity] || SEVERITY.INFO;
              const Icon = sev.icon;
              return (
                <button
                  key={row._id}
                  className={`bell__item is-${sev.tone}${row.isRead ? "" : " is-unread"}`}
                  onClick={() => openItem(row)}
                >
                  <Icon size={15} className="bell__icon" aria-hidden="true" />
                  <span className="bell__body">
                    <span className="bell__title">
                      {PRIORITY[row.priority] && <span className={`bell__prio ${PRIORITY[row.priority].cls}`}>{PRIORITY[row.priority].label}</span>}
                      {row.title}
                      {row.repeatCount > 1 && <span className="bell__repeat" title="The same event happened again before you read it">×{row.repeatCount}</span>}
                    </span>
                    {row.body && <span className="bell__text">{row.body}</span>}
                    <span className="bell__meta">
                      {MODULE_LABEL[row.module] || row.module} · <time dateTime={row.lastOccurredAt || row.createdAt} title={new Date(row.lastOccurredAt || row.createdAt).toLocaleString("en-IN")}>{when(row.lastOccurredAt || row.createdAt)}</time>
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          <button className="bell__all" onClick={() => { setOpen(false); navigate("/notifications"); }}>
            See all notifications
          </button>
        </motion.div>
      )}
    </div>
  );
}
