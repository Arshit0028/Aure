import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CircleAlert, CircleCheck, Info, TriangleAlert, Check, Search } from "lucide-react";
import { get, post } from "../api/client.js";
import { onRealtime, onRealtimeStatus, realtimeStatus } from "../api/realtime.js";
import { useAuth } from "../context/AuthContext.jsx";
import "../styles/notifications-enterprise.css";
import { PageHeader, Panel, EmptyState, TableSkeleton, fmtDateTime } from "../components/primitives.jsx";

/**
 * Notification history — every notification a person has received, read or
 * not, newest first, 40 at a time. Filters by state, priority and desk, and
 * searches title, text and document number. New ones appear at the top live.
 */

const SEVERITY = {
  CRITICAL: { icon: CircleAlert, tone: "rose" },
  WARNING: { icon: TriangleAlert, tone: "amber" },
  SUCCESS: { icon: CircleCheck, tone: "emer" },
  INFO: { icon: Info, tone: "iris" },
};
const MODULES = [["", "All desks"], ["sales", "Sales"], ["purchase", "Purchase"], ["inventory", "Store"], ["production", "Production"], ["design", "Design"], ["costing","Costing"], ["hr","HR"], ["gate","Gate"], ["quality", "Quality"], ["dispatch", "Dispatch"], ["accounts", "Finance"], ["admin", "Administration"]];
const PAGE = 40;

export default function Notifications(){const {user}=useAuth();return user?<PersonalInbox key={String(user.id||user._id)}/>:null;}
function PersonalInbox() {
  const navigate = useNavigate();
  const [state, setState] = useState("all");
  const [priority, setPriority] = useState("");
  const [module, setModule] = useState("");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [rows, setRows] = useState([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error,setError]=useState(false),[saving,setSaving]=useState(false),[paging,setPaging]=useState(false);
  const [live,setLive]=useState(realtimeStatus()==="live");
  const seq=useRef(0), mounted=useRef(true), pageBusy=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;seq.current++;}},[]);
  useEffect(()=>onRealtimeStatus(s=>setLive(s==="live")),[]);

  const params = useCallback((before,beforeId) => ({
    limit: PAGE, unread: state === "unread" ? "true" : undefined, priority: priority || undefined, module: module || undefined, q: search || undefined, before, beforeId,
  }), [state, priority, module, search]);

  const load = useCallback(async () => {
    const id=++seq.current;setLoading(true);setError(false);
    try {
      const { data } = await get("/notifications", params(),{silent:true});
      if(!mounted.current||id!==seq.current)return;
      setRows(data?.rows || []);
      setUnread(data?.unread || 0);
      setMore((data?.rows || []).length === PAGE);
    } catch {if(mounted.current&&id===seq.current){setRows([]);setMore(false);setError(true);}} finally {if(mounted.current&&id===seq.current)setLoading(false);}
  }, [params]);

  useEffect(() => {setRows([]);setMore(false);load();}, [load]);
  useEffect(()=>{let timer=null;let missed=false;const schedule=()=>{if(document.hidden){missed=true;return;}if(timer===null)timer=setTimeout(()=>{timer=null;load();},350);};const off=[onRealtime("notification:new",schedule),onRealtime("notification:count",schedule),onRealtime("realtime:resync",schedule)];const visible=()=>{if(!document.hidden){missed=false;schedule();}};document.addEventListener("visibilitychange",visible);const poll=setInterval(()=>{if(!document.hidden)schedule();},live?300000:60000);return()=>{off.forEach(fn=>fn());clearTimeout(timer);clearInterval(poll);document.removeEventListener("visibilitychange",visible);};},[load,live]);

  const loadMore = async () => {
    const last = rows[rows.length - 1];
    if (!last||pageBusy.current||loading)return;
    pageBusy.current=true;setPaging(true);const id=seq.current;
    try{const {data}=await get("/notifications",params(last.createdAt,last._id),{silent:true});if(!mounted.current||id!==seq.current)return;const next=data?.rows||[];setRows(r=>[...r,...next.filter(n=>!r.some(x=>x._id===n._id))]);setMore(next.length===PAGE);}catch{if(mounted.current&&id===seq.current)setError(true);}finally{pageBusy.current=false;if(mounted.current)setPaging(false);}
  };

  const markAll = async () => {if(saving||!window.confirm("Mark all your notifications as read?"))return;setSaving(true);try{await post("/notifications/read",{},{silent:true});await load();}catch{setError(true);}finally{setSaving(false);}};
  const open = async (row) => {
    if(saving)return;setSaving(true);try{if(!row.isRead)await post("/notifications/read",{ids:[row._id]},{silent:true});if(row.link&&/^\/(?!\/)/.test(row.link))navigate(row.link);else await load();}catch{setError(true);}finally{setSaving(false);}
  };

  return (
    <>
      <PageHeader eyebrow="Overview" title="Notifications" subtitle={`Everything sent to you, newest first.${unread ? ` ${unread} unread.` : ""}`}
        actions={<div className="ne-toolbar"><button className="btn" disabled={loading} onClick={load}>Refresh</button>{unread>0&&<button className="btn btn--ghost" disabled={saving} onClick={markAll}><Check size={14}/> Mark all read</button>}</div>} />
      <div className="ne-summary"><div><small>Personal inbox</small><strong>{unread} unread</strong></div><div><small>Connection</small><strong><span className={`bell__dot${live?" is-live":""}`}/> {live?"Live updates":"Polling fallback"}</strong></div><div><small>Showing</small><strong>{rows.length} notifications</strong></div></div>
      {error&&<div className="ne-warning" role="alert">Could not verify notifications. <button className="btn btn--sm" onClick={load}>Retry</button></div>}
      <Panel padded={false}>
        <div className="nf-bar">
          <div className="queue-views">
            {[["all", "All"], ["unread", "Unread"]].map(([k, l]) => <button key={k} className={`chip${state === k ? " is-on" : ""}`} aria-pressed={state===k} onClick={() => setState(k)}>{l}</button>)}
            {[["", "Any priority"], ["URGENT", "Urgent"], ["HIGH", "High"]].map(([k, l]) => <button key={l} className={`chip${priority === k ? " is-on" : ""}`} aria-pressed={priority===k} onClick={() => setPriority(k)}>{l}</button>)}
          </div>
          <select className="select nf-module" value={module} onChange={(e) => setModule(e.target.value)} aria-label="Desk">
            {MODULES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <form className="nf-search" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
            <Search size={14} aria-hidden="true" />
            <input className="input" aria-label="Search notifications" placeholder="Search title or document number" value={q} onChange={(e) => setQ(e.target.value)} />
          </form>
        </div>
        {loading && !rows.length && <TableSkeleton rows={6} cols={3} />}
        {!error && !loading && !rows.length && <EmptyState title="No notifications" body={state === "unread" ? "You are all caught up." : "Nothing matches these filters."} />}
        <ul className="nf-list">
          {rows.map((row) => {
            const sev = SEVERITY[row.severity] || SEVERITY.INFO;
            const Icon = sev.icon;
            return (
              <li key={row._id}>
                <button className={`nf-item is-${sev.tone}${row.isRead ? "" : " is-unread"}`} disabled={saving} onClick={() => open(row)}>
                  <Icon size={16} className="nf-icon" aria-hidden="true" />
                  <span className="nf-body">
                    <span className="nf-title">
                      {row.priority === "URGENT" && <span className="bell__prio is-urgent">Urgent</span>}
                      {row.priority === "HIGH" && <span className="bell__prio is-high">High</span>}
                      {row.title}
                      {row.repeatCount > 1 && <span className="bell__repeat">×{row.repeatCount}</span>}
                    </span>
                    {row.body && <span className="nf-text">{row.body}</span>}
                  </span>
                  <span className="nf-meta">
                    <span>{MODULES.find(([k]) => k === row.module)?.[1] || row.module}</span>
                    <time dateTime={row.lastOccurredAt || row.createdAt}>{fmtDateTime(row.lastOccurredAt || row.createdAt)}</time>
                    {!row.isRead && <span className="nf-new">New</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {more && <div className="nf-more"><button className="btn btn--ghost" disabled={paging||loading} onClick={loadMore}>{paging?"Loading…":"Load older"}</button></div>}
      </Panel>
    </>
  );
}
