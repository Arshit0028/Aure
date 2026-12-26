import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  CircleAlert,
  CircleCheck,
  Info,
  TriangleAlert,
  Check,
  Search,
  Bell,
  Users,
  ShieldCheck,
  Mail,
} from "lucide-react";
import { get, post, getWorkingPlant } from "../api/client.js";
import { onRealtime, onRealtimeStatus, realtimeStatus } from "../api/realtime.js";
import { useAuth } from "../context/AuthContext.jsx";
import { usePlantAccess } from "../components/PlantSwitcher.jsx";
import "../styles/notifications-enterprise.css";
import {
  PageHeader,
  Panel,
  EmptyState,
  TableSkeleton,
  StatusPill,
  fmtDateTime,
} from "../components/primitives.jsx";

/**
 * Notification Centre — Two clean tabs:
 *  1. My Inbox: personal alerts scoped strictly to your active working plant, with per-desk
 *     unread counters, clear "Why you got this" reason badges, priority filtering, search, and live updates.
 *  2. Who Gets What (Routing Map): complete, transparent map of every ERP notification
 *     event, who receives it (exact permission/rule + live plant people for Admins/HR),
 *     and whether you receive it.
 */

const SEVERITY = {
  CRITICAL: { icon: CircleAlert, tone: "rose" },
  WARNING: { icon: TriangleAlert, tone: "amber" },
  SUCCESS: { icon: CircleCheck, tone: "emer" },
  INFO: { icon: Info, tone: "iris" },
};

const MODULES = [
  ["", "All desks"],
  ["approvals", "Approvals"],
  ["purchase", "Purchase"],
  ["inventory", "Store"],
  ["gate", "Gate"],
  ["sales", "Sales"],
  ["production", "Production"],
  ["quality", "Quality"],
  ["design", "Design"],
  ["costing", "Costing"],
  ["dispatch", "Dispatch"],
  ["accounts", "Finance"],
  ["hr", "HR"],
  ["projects", "Projects"],
  ["admin", "Administration"],
];

const AUDIENCE_PILL = {
  ACTION: { label: "Action needed", tone: "signal" },
  ASSIGNED: { label: "Assigned / Approver", tone: "info" },
  PRIVATE_OUTCOME: { label: "Requester only", tone: "ok" },
  ALERT: { label: "Alert", tone: "warn" },
  FYI: { label: "Update / FYI", tone: "neutral" },
};

const PAGE = 40;

export default function Notifications() {
  const { user } = useAuth();
  const plantId = getWorkingPlant() || "all";
  return user ? <NotificationCentre key={`${String(user.id || user._id)}:${plantId}`} /> : null;
}

function NotificationCentre() {
  const [searchParams, setSearchParams] = useSearchParams();
  const plantAccess = usePlantAccess();
  const workingPlantId = getWorkingPlant();
  const currentPlant = (plantAccess?.plants || []).find((p) => String(p._id) === String(workingPlantId)) || null;
  const tab = searchParams.get("tab") === "routing" ? "routing" : "inbox";
  const setTab = (next) => {
    const p = new URLSearchParams(searchParams);
    if (next === "inbox") p.delete("tab");
    else p.set("tab", next);
    setSearchParams(p, { replace: true });
  };

  return (
    <>
      <div className="nf-tabs" role="tablist" aria-label="Notification workspace">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "inbox"}
          className={`nf-tab${tab === "inbox" ? " is-on" : ""}`}
          onClick={() => setTab("inbox")}
        >
          <Bell size={14} /> My inbox{currentPlant ? ` · ${currentPlant.code}` : ""}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "routing"}
          className={`nf-tab${tab === "routing" ? " is-on" : ""}`}
          onClick={() => setTab("routing")}
        >
          <Users size={14} /> Who gets what (Routing map)
        </button>
      </div>

      {tab === "routing" ? <RoutingMap /> : <PersonalInbox currentPlant={currentPlant} onOpenRouting={() => setTab("routing")} />}
    </>
  );
}

function PersonalInbox({ currentPlant, onOpenRouting }) {
  const navigate = useNavigate();
  const [state, setState] = useState("all");
  const [priority, setPriority] = useState("");
  const [module, setModule] = useState("");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [rows, setRows] = useState([]);
  const [unread, setUnread] = useState(0);
  const [byModule, setByModule] = useState({});
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [paging, setPaging] = useState(false);
  const [live, setLive] = useState(realtimeStatus() === "live");
  const seq = useRef(0);
  const mounted = useRef(true);
  const pageBusy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      seq.current++;
    };
  }, []);
  useEffect(() => onRealtimeStatus((s) => setLive(s === "live")), []);

  const params = useCallback(
    (before, beforeId) => ({
      limit: PAGE,
      unread: state === "unread" ? "true" : undefined,
      priority: priority || undefined,
      module: module || undefined,
      q: search || undefined,
      before,
      beforeId,
    }),
    [state, priority, module, search],
  );

  const load = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    setError(false);
    try {
      const { data } = await get("/notifications", params(), { silent: true });
      if (!mounted.current || id !== seq.current) return;
      setRows(data?.rows || []);
      setUnread(data?.unread || 0);
      setByModule(data?.byModule || {});
      setMore((data?.rows || []).length === PAGE);
    } catch {
      if (mounted.current && id === seq.current) {
        setRows([]);
        setMore(false);
        setError(true);
      }
    } finally {
      if (mounted.current && id === seq.current) setLoading(false);
    }
  }, [params]);

  useEffect(() => {
    setRows([]);
    setMore(false);
    load();
  }, [load]);

  useEffect(() => {
    let timer = null;
    const schedule = () => {
      if (document.hidden) return;
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          load();
        }, 350);
      }
    };
    const off = [
      onRealtime("notification:new", schedule),
      onRealtime("notification:count", schedule),
      onRealtime("realtime:resync", schedule),
    ];
    const visible = () => {
      if (!document.hidden) schedule();
    };
    document.addEventListener("visibilitychange", visible);
    const poll = setInterval(() => {
      if (!document.hidden) schedule();
    }, live ? 300000 : 60000);
    return () => {
      off.forEach((fn) => fn());
      clearTimeout(timer);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [load, live]);

  const loadMore = async () => {
    const last = rows[rows.length - 1];
    if (!last || pageBusy.current || loading) return;
    pageBusy.current = true;
    setPaging(true);
    const id = seq.current;
    try {
      const { data } = await get("/notifications", params(last.createdAt, last._id), { silent: true });
      if (!mounted.current || id !== seq.current) return;
      const next = data?.rows || [];
      setRows((r) => [...r, ...next.filter((n) => !r.some((x) => x._id === n._id))]);
      setMore(next.length === PAGE);
    } catch {
      if (mounted.current && id === seq.current) setError(true);
    } finally {
      pageBusy.current = false;
      if (mounted.current) setPaging(false);
    }
  };

  const markAll = async () => {
    const scopeLabel = currentPlant ? `${currentPlant.name} ` : "";
    if (saving || !window.confirm(`Mark all your ${scopeLabel}notifications as read?`)) return;
    setSaving(true);
    try {
      await post("/notifications/read", {}, { silent: true });
      await load();
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };

  const open = async (row) => {
    if (saving) return;
    setSaving(true);
    try {
      if (!row.isRead) await post("/notifications/read", { ids: [row._id] }, { silent: true });
      if (row.link && /^\/(?!\/)/.test(row.link)) navigate(row.link);
      else await load();
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };

  const deskUnreadEntries = useMemo(
    () => Object.entries(byModule || {}).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]),
    [byModule],
  );

  return (
    <>
      <PageHeader
        eyebrow={currentPlant ? `${currentPlant.name} · Parallel plant inbox` : "Overview"}
        title="Notifications"
        subtitle={
          currentPlant
            ? `Only notifications for ${currentPlant.name} (${currentPlant.code}) appear here.${unread ? ` ${unread} unread.` : ""}`
            : `Everything sent to you, newest first.${unread ? ` ${unread} unread.` : ""}`
        }
        actions={
          <div className="ne-toolbar">
            <button type="button" className="btn btn--ghost" onClick={onOpenRouting}>
              <Users size={14} /> Who gets what?
            </button>
            <button className="btn" disabled={loading} onClick={load}>
              Refresh
            </button>
            {unread > 0 && (
              <button className="btn btn--ghost" disabled={saving} onClick={markAll}>
                <Check size={14} /> Mark all read
              </button>
            )}
          </div>
        }
      />

      <div className="ne-summary">
        <div>
          <small>{currentPlant ? `${currentPlant.code} inbox` : "Personal inbox"}</small>
          <strong>{unread} unread</strong>
        </div>
        <div>
          <small>Plant isolation</small>
          <strong>{currentPlant ? `${currentPlant.name} only` : "All assigned plants"}</strong>
        </div>
        <div>
          <small>Connection</small>
          <strong>
            <span className={`bell__dot${live ? " is-live" : ""}`} />{" "}
            {live ? "Live updates" : "Polling fallback"}
          </strong>
        </div>
        <div>
          <small>Showing</small>
          <strong>{rows.length} notifications</strong>
        </div>
      </div>

      {deskUnreadEntries.length > 0 && (
        <div className="nf-desk-strip" aria-label="Unread by desk">
          <button
            type="button"
            className={`chip${module === "" ? " is-on" : ""}`}
            onClick={() => setModule("")}
          >
            All desks <span className="chip__count">{unread}</span>
          </button>
          {deskUnreadEntries.map(([mod, count]) => (
            <button
              key={mod}
              type="button"
              className={`chip${module === mod ? " is-on" : ""}`}
              onClick={() => setModule(mod === module ? "" : mod)}
            >
              {MODULES.find(([k]) => k === mod)?.[1] || mod}
              <span className="chip__count">{count}</span>
            </button>
          ))}
        </div>
      )}

      {error && (
        <div className="ne-warning" role="alert">
          Could not verify notifications.{" "}
          <button className="btn btn--sm" onClick={load}>
            Retry
          </button>
        </div>
      )}

      <Panel padded={false}>
        <div className="nf-bar">
          <div className="queue-views">
            {[
              ["all", "All"],
              ["unread", "Unread"],
            ].map(([k, l]) => (
              <button
                key={k}
                className={`chip${state === k ? " is-on" : ""}`}
                aria-pressed={state === k}
                onClick={() => setState(k)}
              >
                {l}
              </button>
            ))}
            {[
              ["", "Any priority"],
              ["URGENT", "Urgent"],
              ["HIGH", "High"],
            ].map(([k, l]) => (
              <button
                key={l}
                className={`chip${priority === k ? " is-on" : ""}`}
                aria-pressed={priority === k}
                onClick={() => setPriority(k)}
              >
                {l}
              </button>
            ))}
          </div>
          <select
            className="select nf-module"
            value={module}
            onChange={(e) => setModule(e.target.value)}
            aria-label="Desk"
          >
            {MODULES.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          <form
            className="nf-search"
            onSubmit={(e) => {
              e.preventDefault();
              setSearch(q.trim());
            }}
          >
            <Search size={14} aria-hidden="true" />
            <input
              className="input"
              aria-label="Search notifications"
              placeholder="Search title or document number"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </form>
        </div>

        {loading && !rows.length && <TableSkeleton rows={6} cols={3} />}
        {!error && !loading && !rows.length && (
          <EmptyState
            title="No notifications"
            body={state === "unread" ? "You are all caught up." : "Nothing matches these filters."}
          />
        )}

        <ul className="nf-list">
          {rows.map((row) => {
            const sev = SEVERITY[row.severity] || SEVERITY.INFO;
            const Icon = sev.icon;
            return (
              <li key={row._id}>
                <button
                  className={`nf-item is-${sev.tone}${row.isRead ? "" : " is-unread"}`}
                  disabled={saving}
                  onClick={() => open(row)}
                >
                  <Icon size={16} className="nf-icon" aria-hidden="true" />
                  <span className="nf-body">
                    <span className="nf-title">
                      {row.priority === "URGENT" && <span className="bell__prio is-urgent">Urgent</span>}
                      {row.priority === "HIGH" && <span className="bell__prio is-high">High</span>}
                      {row.reasonLabel && <span className="nf-reason">{row.reasonLabel}</span>}
                      {row.title}
                      {row.repeatCount > 1 && <span className="bell__repeat">×{row.repeatCount}</span>}
                    </span>
                    {row.body && <span className="nf-text">{row.body}</span>}
                  </span>
                  <span className="nf-meta">
                    <span>{MODULES.find(([k]) => k === row.module)?.[1] || row.module}</span>
                    <time dateTime={row.lastOccurredAt || row.createdAt}>
                      {fmtDateTime(row.lastOccurredAt || row.createdAt)}
                    </time>
                    {!row.isRead && <span className="nf-new">New</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {more && (
          <div className="nf-more">
            <button className="btn btn--ghost" disabled={paging || loading} onClick={loadMore}>
              {paging ? "Loading…" : "Load older"}
            </button>
          </div>
        )}
      </Panel>
    </>
  );
}

function RoutingMap() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [desk, setDesk] = useState("");
  const [mineOnly, setMineOnly] = useState(false);
  const [kind, setKind] = useState("");
  const [q, setQ] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await get("/notifications/routing", undefined, { silent: true });
      setData(res.data);
    } catch (e) {
      setError(e?.message || "Could not load notification routing map.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const desks = useMemo(() => {
    const map = new Map();
    for (const r of data?.rows || []) {
      map.set(r.desk, (map.get(r.desk) || 0) + 1);
    }
    return [...map.entries()];
  }, [data]);

  const visible = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data?.rows || []).filter((r) => {
      if (desk && r.desk !== desk) return false;
      if (mineOnly && r.youReceive === "NO") return false;
      if (kind && r.audienceKind !== kind) return false;
      if (!term) return true;
      const hay = [
        r.title,
        r.trigger,
        r.whoSummary,
        r.deskLabel,
        r.key,
        ...(r.permissions || []),
        ...(r.liveRecipients || []).map((u) => `${u.name} ${u.email || ""} ${(u.roles || []).join(" ")}`),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(term);
    });
  }, [data, desk, mineOnly, kind, q]);

  const s = data?.summary;

  return (
    <>
      <PageHeader
        eyebrow="Notification rules"
        title="Who gets which notification"
        subtitle={
          s?.canSeeRoster
            ? "Live map of every ERP alert, the exact role/permission rule, and the real people in this plant who receive each one."
            : "Every ERP notification rule in plain language, showing exactly which alerts your role receives and why."
        }
        actions={
          <button className="btn" disabled={loading} onClick={load}>
            Refresh
          </button>
        }
      />

      {data?.principles?.length > 0 && (
        <div className="nf-principles">
          {data.principles.map((p, idx) => (
            <div key={idx} className="nf-principle">
              <ShieldCheck size={15} />
              <span>{p}</span>
            </div>
          ))}
        </div>
      )}

      {s && (
        <div className="ne-summary">
          <div>
            <small>Total notification events</small>
            <strong>{s.totalRules} workflows</strong>
          </div>
          <div>
            <small>Always delivered to you</small>
            <strong>{s.alwaysForYou} events</strong>
          </div>
          <div>
            <small>When you submit or own a record</small>
            <strong>{s.conditionalForYou} events</strong>
          </div>
        </div>
      )}

      {error && (
        <div className="ne-warning" role="alert">
          {error}{" "}
          <button className="btn btn--sm" onClick={load}>
            Retry
          </button>
        </div>
      )}

      <Panel padded={false}>
        <div className="nf-bar">
          <div className="queue-views">
            <button
              type="button"
              className={`chip${!mineOnly ? " is-on" : ""}`}
              onClick={() => setMineOnly(false)}
            >
              All rules
            </button>
            <button
              type="button"
              className={`chip${mineOnly ? " is-on" : ""}`}
              onClick={() => setMineOnly(true)}
            >
              Only what I receive
            </button>
            {[
              ["", "Any type"],
              ["ACTION", "Action needed"],
              ["PRIVATE_OUTCOME", "Requester only"],
              ["ALERT", "Alerts"],
            ].map(([k, l]) => (
              <button
                key={l}
                type="button"
                className={`chip${kind === k ? " is-on" : ""}`}
                onClick={() => setKind(k)}
              >
                {l}
              </button>
            ))}
          </div>

          <select
            className="select nf-module"
            value={desk}
            onChange={(e) => setDesk(e.target.value)}
            aria-label="Filter by desk"
          >
            <option value="">All desks</option>
            {desks.map(([k, n]) => (
              <option key={k} value={k}>
                {MODULES.find(([mk]) => mk === k)?.[1] || k} ({n})
              </option>
            ))}
          </select>

          <div className="nf-search">
            <Search size={14} aria-hidden="true" />
            <input
              className="input"
              aria-label="Search routing rules"
              placeholder={
                s?.canSeeRoster
                  ? "Search event, permission, or person's name…"
                  : "Search event, desk, or rule…"
              }
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
        </div>

        {loading && !data ? (
          <TableSkeleton rows={8} cols={4} />
        ) : !visible.length ? (
          <EmptyState title="No matching notification rules" body="Try clearing the desk filter or search term." />
        ) : (
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Desk</th>
                  <th>Event &amp; trigger</th>
                  <th>Type</th>
                  <th>Who receives it (Rule)</th>
                  <th>Your inbox</th>
                  {s?.canSeeRoster && <th>Live recipients in this plant</th>}
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => {
                  const pill = AUDIENCE_PILL[r.audienceKind] || AUDIENCE_PILL.FYI;
                  const youTone =
                    r.youReceive === "YES"
                      ? "ok"
                      : r.youReceive === "NO"
                        ? "neutral"
                        : "info";
                  const youText =
                    r.youReceive === "YES"
                      ? "You receive this"
                      : r.youReceive === "WHEN_REQUESTER"
                        ? "When you submit"
                        : r.youReceive === "WHEN_ASSIGNED"
                          ? "When assigned"
                          : "Not in your role";
                  return (
                    <tr key={r.key}>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <strong>{r.deskLabel}</strong>
                      </td>
                      <td style={{ minWidth: 210 }}>
                        <div style={{ fontWeight: 600 }}>{r.title}</div>
                        <div className="muted cr-small">{r.trigger}</div>
                        <div className="muted cr-small" style={{ display: "inline-flex", alignItems: "center", gap: 4, marginTop: 2 }}>
                          {r.channel.includes("email") && <Mail size={11} />}
                          <span>{r.channel}</span>
                        </div>
                      </td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <StatusPill value={pill.label} tone={pill.tone} />
                      </td>
                      <td style={{ minWidth: 210 }}>
                        <div style={{ fontSize: 12.5 }}>{r.whoSummary}</div>
                        {r.permissions?.length > 0 && (
                          <div className="nf-perm-row">
                            {r.permissions.map((p) => (
                              <code key={p} className="nf-perm">
                                {p}
                              </code>
                            ))}
                          </div>
                        )}
                      </td>
                      <td style={{ minWidth: 155 }}>
                        <StatusPill value={youText} tone={youTone} />
                        <div className="muted cr-small" style={{ marginTop: 3 }}>
                          {r.whyYouReceive}
                        </div>
                      </td>
                      {s?.canSeeRoster && (
                        <td style={{ minWidth: 200 }}>
                          {r.permissions?.length ? (
                            r.liveRecipients?.length ? (
                              <div className="nf-people">
                                {r.liveRecipients.slice(0, 6).map((u) => (
                                  <span
                                    key={u.id}
                                    className="nf-person"
                                    title={`${u.name}${u.email ? ` (${u.email})` : ""}${u.roles?.length ? ` · ${u.roles.join(", ")}` : ""}`}
                                  >
                                    {u.name}
                                  </span>
                                ))}
                                {r.liveRecipients.length > 6 && (
                                  <span className="muted cr-small">
                                    +{r.liveRecipients.length - 6} more
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="pill warn">No active user holds this permission</span>
                            )
                          ) : (
                            <span className="muted cr-small">Dynamic (requester / assignee)</span>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}
