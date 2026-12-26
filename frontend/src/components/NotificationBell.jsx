import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import push from "../lib/pushNotifications.js";
import { motion } from "framer-motion";
import { useAuth } from "../context/AuthContext.jsx";
import { useNavigate } from "react-router-dom";
import { Bell, Check, CircleAlert, CircleCheck, Info, TriangleAlert, RefreshCw, X } from "lucide-react";
import { get, post, getWorkingPlant } from "../api/client.js";
import "../styles/notifications-enterprise.css";
import { onRealtime, onRealtimeStatus, realtimeStatus } from "../api/realtime.js";
import { usePlantAccess } from "./PlantSwitcher.jsx";
import { isNationalCode } from "../lib/plantCodes.js";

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
  gate: "Gate",
  quality: "Quality",
  design: "Design",
  costing: "Costing",
  dispatch: "Dispatch",
  accounts: "Finance",
  hr: "HR",
  projects: "Projects",
  maintenance: "Maintenance",
  admin: "Administration",
  other: "General",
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
  const {user}=useAuth();
  const plantAccess = usePlantAccess();
  const workingPlant = getWorkingPlant() || (plantAccess?.plants?.length === 1 ? String(plantAccess.plants[0]._id) : "all");
  return user ? <PersonalBell key={`${String(user.id||user._id)}:${workingPlant}`} user={user} workingPlant={workingPlant} plantAccess={plantAccess}/> : null;
}
function PersonalBell({user, workingPlant, plantAccess}) {
  const navigate = useNavigate();
  const currentPlant = useMemo(
    () => (plantAccess?.plants || []).find((p) => String(p._id) === String(workingPlant)) || null,
    [plantAccess, workingPlant],
  );
  const national = Boolean(currentPlant && isNationalCode(currentPlant.code));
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
  const uid=String(user.id||user._id);
  const [unreadOnly,setUnreadOnly]=useState(false);
  const [error,setError]=useState(false);
  const [saving,setSaving]=useState(false);
  const request=useRef(0);
  const active=useRef(true);
  const opened=useRef(open); opened.current=open;
  const trigger=useRef(null);
  useEffect(()=>{active.current=true;return()=>{active.current=false;request.current++;}},[]);

  const load = useCallback(async (full=opened.current) => {
    const id=++request.current;
    if(full)setLoading(true);
    try {
      /* Silent: the bell polls every minute in the background — a server that is waking up or
         being redeployed must not raise an error toast over whatever the person is doing (round 102). */
      const { data: d } = await get(full?"/notifications":"/notifications/unread-count", full?{limit:40}:undefined,{silent:true});
      if(active.current&&id===request.current){setData(prev=>full?(d||{rows:[],unread:0,byModule:{}}):{...prev,unread:d?.unread||0,byModule:d?.byModule||{}});setError(false);}
    } catch { if(active.current&&id===request.current)setError(true); } finally { if(active.current&&id===request.current)setLoading(false); }
  }, [uid, workingPlant]);

  useEffect(() => {
    if (!user) { setData({ rows: [], unread: 0, byModule: {} }); return; }
    load(false);
  }, [load, uid]);
  useEffect(()=>{if(open)load(true);},[open,load]);

  /* Paused while the tab is hidden: a backgrounded tab polling all afternoon is
     load nobody asked for, and the count is refreshed on focus anyway. */
  const [live, setLive] = useState(realtimeStatus() === "live");
  useEffect(() => onRealtimeStatus((st) => setLive(st === "live")), []);

  /* Live delivery: strictly scoped to the active working plant so Plant 1 never leaks into Plant 2. */
  useEffect(() => {
    if (!user) return undefined;
    let refreshTimer=null;
    const scheduleRefresh=()=>{if(opened.current&&!document.hidden&&refreshTimer===null)refreshTimer=setTimeout(()=>{refreshTimer=null;load(true);},500);};
    const matchesActivePlant = (row) => {
      if (!workingPlant || workingPlant === "all") return true;
      const rowPlant = row?.plant ? String(row.plant?._id || row.plant) : "";
      if (rowPlant) return rowPlant === String(workingPlant);
      // Untagged legacy notifications belong to NEMR only, never National.
      if (national) return false;
      return row?.entityType !== "NationalProject" && row?.type !== "PROJECT_BG_EXPIRY";
    };
    const offNew = onRealtime("notification:new", (row) => {
      /* /auth/me returns `id` (not `_id`). The server only sends a person their own rows; this is a second check. */
      if (!row?._id || String(row.recipient) !== String(user.id || user._id)) return;
      if (!matchesActivePlant(row)) return;
      request.current++; setLoading(false); scheduleRefresh();
      setData((d) => {
        const known = d.rows.find((r) => r._id === row._id);
        const unread = known ? d.unread : d.unread + (row.isRead ? 0 : 1);
        const byModule = known || row.isRead ? d.byModule : { ...d.byModule, [row.module || "other"]: (d.byModule?.[row.module || "other"] || 0) + 1 };
        return { rows: mergeRow(d.rows, row), unread, byModule };
      });
    });
    const offCount = onRealtime("notification:count", ({ unread, read, refresh, plant, plants } = {}) => {
      if (plant && workingPlant !== "all" && String(plant) !== String(workingPlant)) return;
      if (Array.isArray(plants) && plants.length && workingPlant !== "all" && !plants.map(String).includes(String(workingPlant))) return;
      if (read || refresh) load(opened.current);
      else if (Number.isFinite(unread)) setData((d) => ({ ...d, unread }));
    });
    const offResync = onRealtime("realtime:resync", ()=>load(opened.current));
    return () => { offNew(); offCount(); offResync(); clearTimeout(refreshTimer); };
  }, [uid, load, workingPlant, national]);

  useEffect(() => {
    if (!user) return undefined;
    let timer = null;
    const tick = () => { if (!document.hidden) load(); };
    const start = () => { if(!timer&&!document.hidden)timer = setInterval(tick, live ? LIVE_POLL_MS : POLL_MS); };
    const stop = () => { if (timer) clearInterval(timer); timer = null; };

    start();
    const onVisible = () => { if (document.hidden) stop(); else { load(); start(); } };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stop(); document.removeEventListener("visibilitychange", onVisible); };
  }, [load, uid, live]);

  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (panelRef.current && !panelRef.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === "Escape") {setOpen(false);trigger.current?.focus();} };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const rows = useMemo(
    () => data.rows.filter(r=>(!filter||r.module===filter)&&(!unreadOnly||!r.isRead)),
    [data.rows, filter, unreadOnly],
  );

  const modules = useMemo(
    () => Object.entries(data.byModule || {}).sort((a, b) => b[1] - a[1]),
    [data.byModule],
  );

  const markAll = async () => {
    const scopeLabel = currentPlant ? `${currentPlant.name} ` : "";
    if(saving||!window.confirm(`Mark all your ${scopeLabel}notifications as read?`))return;
    setSaving(true);try{await post("/notifications/read", {}, { silent: true });await load(true);}catch{setError(true);}finally{setSaving(false);}
  };

  const openItem = async (row) => {
    if(saving)return;setSaving(true);
    try{if(!row.isRead)await post("/notifications/read",{ids:[row._id]},{silent:true});if(row.link&&/^\/(?!\/)/.test(row.link)){setOpen(false);navigate(row.link);await load(false);}else await load(true);}catch{setError(true);}finally{setSaving(false);}
  };

  return (
    <div className="bell" ref={panelRef}>
      <button
        ref={trigger}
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
            <div><strong>Notifications</strong><small className="ne-subtitle">{currentPlant ? `${currentPlant.name} inbox (isolated)` : "Your personal inbox"}</small></div>
            {data.unread > 0 && (
              <button className="bell__mark" disabled={saving} onClick={markAll}>
                <Check size={12} aria-hidden="true" /> Mark all read
              </button>
            )}
          </header>
          <div className="bell__status">
            <span className={`bell__dot${live ? " is-live" : ""}`} aria-hidden="true" />
            {live ? "Live" : "Updating every minute"}
            {data.unread > 0 && <span className="bell__unread">{data.unread} unread</span>}
          </div>

          <div className="ne-toolbar"><button type="button" className={`chip chip--tiny${!unreadOnly?" is-on":""}`} aria-pressed={!unreadOnly} onClick={()=>setUnreadOnly(false)}>All</button><button type="button" className={`chip chip--tiny${unreadOnly?" is-on":""}`} aria-pressed={unreadOnly} onClick={()=>setUnreadOnly(true)}>Unread</button><button type="button" className="ne-icon" aria-label="Refresh notifications" onClick={()=>load(true)} disabled={loading}><RefreshCw size={15}/></button><button type="button" className="ne-icon" aria-label="Close notifications" onClick={()=>{setOpen(false);trigger.current?.focus();}}><X size={16}/></button></div>
          {error&&<div className="ne-warning" role="status">Unable to refresh. Showing last received information.</div>}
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
                {error ? "Notifications could not be verified." : filter || unreadOnly ? "No matching notifications in recent activity." : "You’re all caught up."}
              </div>
            )}

            {rows.map((row) => {
              const sev = SEVERITY[row.severity] || SEVERITY.INFO;
              const Icon = sev.icon;
              return (
                <button
                  key={row._id}
                  className={`bell__item is-${sev.tone}${row.isRead ? "" : " is-unread"}`}
                  disabled={saving}
                  onClick={() => openItem(row)}
                >
                  <Icon size={15} className="bell__icon" aria-hidden="true" />
                  <span className="bell__body">
                    <span className="bell__title">
                      {PRIORITY[row.priority] && <span className={`bell__prio ${PRIORITY[row.priority].cls}`}>{PRIORITY[row.priority].label}</span>}
                      {row.reasonLabel && <span className="nf-reason">{row.reasonLabel}</span>}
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
          <div className="bell__foot">
            <button className="bell__all" onClick={() => { setOpen(false); navigate("/notifications"); }}>
              See all notifications
            </button>
            <button className="bell__all" onClick={() => { setOpen(false); navigate("/notifications?tab=routing"); }}>
              Who gets what?
            </button>
          </div>
        </motion.div>
      )}
    </div>
  );
}
