import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CircleAlert, CircleCheck, Info, TriangleAlert, Check, Search } from "lucide-react";
import { get, post } from "../api/client.js";
import { onRealtime } from "../api/realtime.js";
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
const MODULES = [["", "All desks"], ["sales", "Sales"], ["purchase", "Purchase"], ["inventory", "Store"], ["production", "Production"], ["quality", "Quality"], ["dispatch", "Dispatch"], ["accounts", "Finance"], ["admin", "Administration"]];
const PAGE = 40;

export default function Notifications() {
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

  const params = useCallback((before) => ({
    limit: PAGE, unread: state === "unread" ? "true" : undefined, priority: priority || undefined, module: module || undefined, q: search || undefined, before,
  }), [state, priority, module, search]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await get("/notifications", params());
      setRows(data?.rows || []);
      setUnread(data?.unread || 0);
      setMore((data?.rows || []).length === PAGE);
    } catch { /* toast shown by the client */ } finally { setLoading(false); }
  }, [params]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => onRealtime("notification:new", () => load()), [load]);

  const loadMore = async () => {
    const last = rows[rows.length - 1];
    if (!last) return;
    const { data } = await get("/notifications", params(last.createdAt));
    const next = data?.rows || [];
    setRows((r) => [...r, ...next.filter((n) => !r.some((x) => x._id === n._id))]);
    setMore(next.length === PAGE);
  };

  const markAll = async () => { await post("/notifications/read", {}, { silent: true }); load(); };
  const open = async (row) => {
    if (!row.isRead) await post("/notifications/read", { ids: [row._id] }, { silent: true });
    if (row.link) navigate(row.link); else load();
  };

  return (
    <>
      <PageHeader eyebrow="Overview" title="Notifications" subtitle={`Everything sent to you, newest first.${unread ? ` ${unread} unread.` : ""}`}
        actions={unread > 0 && <button className="btn btn--ghost" onClick={markAll}><Check size={14} /> Mark all read</button>} />
      <Panel padded={false}>
        <div className="nf-bar">
          <div className="queue-views">
            {[["all", "All"], ["unread", "Unread"]].map(([k, l]) => <button key={k} className={`chip${state === k ? " is-on" : ""}`} onClick={() => setState(k)}>{l}</button>)}
            {[["", "Any priority"], ["URGENT", "Urgent"], ["HIGH", "High"]].map(([k, l]) => <button key={l} className={`chip${priority === k ? " is-on" : ""}`} onClick={() => setPriority(k)}>{l}</button>)}
          </div>
          <select className="select nf-module" value={module} onChange={(e) => setModule(e.target.value)} aria-label="Desk">
            {MODULES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <form className="nf-search" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
            <Search size={14} aria-hidden="true" />
            <input className="input" placeholder="Search title or document number" value={q} onChange={(e) => setQ(e.target.value)} />
          </form>
        </div>
        {loading && !rows.length && <TableSkeleton rows={6} cols={3} />}
        {!loading && !rows.length && <EmptyState title="No notifications" body={state === "unread" ? "You are all caught up." : "Nothing matches these filters."} />}
        <ul className="nf-list">
          {rows.map((row) => {
            const sev = SEVERITY[row.severity] || SEVERITY.INFO;
            const Icon = sev.icon;
            return (
              <li key={row._id}>
                <button className={`nf-item is-${sev.tone}${row.isRead ? "" : " is-unread"}`} onClick={() => open(row)}>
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
        {more && <div className="nf-more"><button className="btn btn--ghost" onClick={loadMore}>Load older</button></div>}
      </Panel>
    </>
  );
}
