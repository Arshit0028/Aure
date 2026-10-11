import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { useNavigate } from "react-router-dom";
import { Bell, Check, CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";
import { get, post } from "../api/client.js";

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
 * ── Polling, not sockets ──────────────────────────────────────────────────
 *
 * Sixty seconds, paused when the tab is hidden. A websocket would be the
 * sophisticated answer and would mean a connection to keep alive, reconnect
 * logic, and a second delivery path to debug when somebody does not get told.
 * For notifications that are minutes-relevant rather than seconds-relevant, one
 * cheap request a minute is the honest trade.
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
  dispatch: "Dispatch",
  accounts: "Finance",
  admin: "Administration",
};

const POLL_MS = 60_000;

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
      const { data: d } = await get("/notifications", { limit: 40 });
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
  useEffect(() => {
    if (!user) return undefined;
    let timer = null;
    const tick = () => { if (!document.hidden) load(); };
    const start = () => { timer = setInterval(tick, POLL_MS); };
    const stop = () => { if (timer) clearInterval(timer); timer = null; };

    start();
    const onVisible = () => { if (document.hidden) stop(); else { load(); start(); } };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stop(); document.removeEventListener("visibilitychange", onVisible); };
  }, [load, user]);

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
    await post("/notifications/read", {});
    load();
  };

  const openItem = async (row) => {
    if (!row.isRead) await post("/notifications/read", { ids: [row._id] });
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
        <div className="bell__panel" role="dialog" aria-label="Notifications">
          <header className="bell__head">
            <strong>Notifications</strong>
            {data.unread > 0 && (
              <button className="bell__mark" onClick={markAll}>
                <Check size={12} aria-hidden="true" /> Mark all read
              </button>
            )}
          </header>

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
                    <span className="bell__title">{row.title}</span>
                    {row.body && <span className="bell__text">{row.body}</span>}
                    <span className="bell__meta">
                      {MODULE_LABEL[row.module] || row.module} · {when(row.createdAt)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
