import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { motion, useMotionValue, useTransform, animate } from "framer-motion";
import { ArrowRight, TriangleAlert } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { useAuth } from "../context/AuthContext.jsx";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  EmptyState,
  fmtMoney,
  fmtNum,
  fmtDate,
  fmtDateTime,
} from "../components/primitives.jsx";
import { MODULES, HUE } from "../config/modules.jsx";
import ProfileCard from "../components/ProfileCard.jsx";
import UpcomingHolidays from "../components/UpcomingHolidays.jsx";
import AdminDashboard from "./dashboard/AdminDashboard.jsx";

/**
 * The plant dashboard.
 *
 * Built around one question — what needs me today — rather than around what the
 * database happens to be able to count. The order is deliberate:
 *
 *   1. What is blocked or waiting on someone. Shortages and approvals first,
 *      because they are the only things on this page that get worse if ignored.
 *   2. The order → purchase pipeline as a row of stage counts, so a supervisor
 *      can see where work is piling up without opening four screens.
 *   3. The numbers, which are context rather than instruction.
 *   4. Machines and recent activity.
 *
 * Every tile is permission-scoped by the server: `/dashboard/kpis` returns only
 * what the caller may see, so a storekeeper's dashboard has no revenue on it
 * without this page having to know that rule.
 *
 * Where a section has nothing to show it disappears rather than rendering an
 * empty frame. A dashboard of empty boxes reads as broken software.
 */

function AnimatedNumber({ value, format }) {
  const mv = useMotionValue(0);
  const [display, setDisplay] = useState(format ? format(0) : "0");
  const rounded = useTransform(mv, (v) => v);

  useEffect(() => {
    const controls = animate(mv, Number(value || 0), {
      duration: 0.7,
      ease: "easeOut",
    });
    const unsub = rounded.on("change", (v) =>
      setDisplay(format ? format(v) : Math.round(v).toLocaleString("en-IN")),
    );
    return () => {
      controls.stop();
      unsub();
    };
  }, [value, mv, rounded, format]);

  return <span>{display}</span>;
}

const formatterFor = (kpi) => {
  if (kpi.format === "currency") return (v) => fmtMoney(v);
  if (kpi.format === "percent") return (v) => `${v.toFixed(1)}%`;
  if (kpi.format === "qty") return (v) => fmtNum(v, 1);
  return null;
};

/* -------------------------------------------------------------------------- *
 * The chain
 * -------------------------------------------------------------------------- */

const STAGES = [
  {
    key: "AWAITING_PRODUCTION",
    label: "Awaiting production",
    to: "/workflow",
    tone: "info",
  },
  {
    key: "ENGINEERING",
    label: "In engineering",
    to: "/workflow/work-orders?stage=ENGINEERING",
    tone: "warn",
  },
  {
    key: "MATERIAL_CHECK",
    label: "Material check",
    to: "/workflow/work-orders?stage=MATERIAL_CHECK",
    tone: "info",
  },
  {
    key: "MATERIAL_SHORTAGE",
    label: "Short of material",
    to: "/workflow/work-orders?stage=MATERIAL_SHORTAGE",
    tone: "bad",
  },
  {
    key: "IN_PRODUCTION",
    label: "In production",
    to: "/workflow/work-orders?stage=IN_PRODUCTION",
    tone: "good",
  },
];

function ChainStrip({ workOrders, orders }) {
  const counts = STAGES.reduce((acc, s) => {
    acc[s.key] =
      s.key === "AWAITING_PRODUCTION"
        ? (orders || []).filter((o) => o.stage === "AWAITING_PRODUCTION").length
        : (workOrders || []).filter((w) => w.productionStage === s.key).length;
    return acc;
  }, {});

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return null;

  return (
    <Panel
      title="Order to purchase"
      actions={
        <Link className="btn btn-sm btn-ghost" to="/workflow">
          Open the board <ArrowRight size={12} />
        </Link>
      }
    >
      <div className="grid grid-5" style={{ gap: 10 }}>
        {STAGES.map((s) => (
          <Link
            key={s.key}
            to={s.to}
            className={`s-stat ${counts[s.key] && s.tone === "bad" ? "s-stat--bad" : ""}`}
            style={{ padding: 12, textDecoration: "none" }}
          >
            <div className="s-stat__label">{s.label}</div>
            <div
              className={`s-stat__value ${counts[s.key] && s.tone === "bad" ? "tone-risk" : ""}`}
            >
              {counts[s.key]}
            </div>
          </Link>
        ))}
      </div>
      <p className="hint" style={{ marginTop: 10, marginBottom: 0 }}>
        Counts move left to right as work progresses. A number building up under
        one heading is where the plant is stuck.
      </p>
    </Panel>
  );
}

/* -------------------------------------------------------------------------- *
 * Needs attention
 * -------------------------------------------------------------------------- */

function NeedsAttention({ workOrders, requisitions, kpis }) {
  const short = (workOrders || []).filter(
    (w) => w.productionStage === "MATERIAL_SHORTAGE",
  );
  const awaiting = (requisitions || []).filter(
    (r) => r.status === "PENDING_APPROVAL",
  );
  const pending = kpis?.find((k) => k.key === "pendingApprovals")?.value || 0;

  if (!short.length && !awaiting.length && !pending) return null;

  return (
    <Panel
      title="Needs someone today"
      actions={<TriangleAlert size={15} className="tone-risk" />}
    >
      <div className="stack" style={{ gap: 8 }}>
        {pending > 0 && (
          <Link
            to="/approvals"
            className="s-nudge s-nudge--warn"
            style={{ display: "block", textDecoration: "none" }}
          >
            <strong>{pending}</strong> document{pending === 1 ? "" : "s"}{" "}
            waiting on your approval.
          </Link>
        )}
        {short.length > 0 && (
          <Link
            to="/workflow/work-orders?stage=MATERIAL_SHORTAGE"
            className="s-nudge s-nudge--bad"
            style={{ display: "block", textDecoration: "none" }}
          >
            <strong>{short.length}</strong> work order
            {short.length === 1 ? "" : "s"} cannot be covered from stock
            {short[0]?.number
              ? ` — ${short
                  .slice(0, 3)
                  .map((w) => w.number)
                  .join(", ")}${short.length > 3 ? "…" : ""}`
              : ""}
            .
          </Link>
        )}
        {awaiting.length > 0 && (
          <Link
            to="/workflow/requisitions?status=PENDING_APPROVAL"
            className="s-nudge s-nudge--warn"
            style={{ display: "block", textDecoration: "none" }}
          >
            <strong>{awaiting.length}</strong> requisition
            {awaiting.length === 1 ? "" : "s"} awaiting purchase approval —
            nothing can be ordered against them until they clear.
          </Link>
        )}
      </div>
    </Panel>
  );
}

/* -------------------------------------------------------------------------- *
 * Module tiles
 * -------------------------------------------------------------------------- */

function ModuleGrid() {
  const { user } = useAuth();
  const allowed = user?.permissions ? new Set(user.permissions) : null;

  const modules = MODULES.filter((m) => m.id !== "overview").filter((m) => {
    if (!allowed) return true;
    return m.sections.some((s) =>
      s.items.some((i) => !i.perm || allowed.has(i.perm)),
    );
  });

  return (
    <Panel title="Modules">
      <div className="grid grid-4" style={{ gap: 10 }}>
        {modules.map((m) => {
          const Icon = m.icon;
          const hue = HUE[m.hue] || HUE.iris;
          return (
            <Link
              key={m.id}
              to={m.home}
              state={{ module: m.id }}
              className="s-stat"
              style={{ padding: 12, textDecoration: "none" }}
            >
              <div className="row" style={{ gap: 8, alignItems: "center" }}>
                <span
                  className={`s-dot ${hue.dot}`}
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 99,
                    display: "inline-block",
                  }}
                />
                <Icon size={15} />
                <strong style={{ fontSize: 13 }}>{m.label}</strong>
              </div>
              <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>
                {m.caption}
              </div>
            </Link>
          );
        })}
      </div>
    </Panel>
  );
}

/* -------------------------------------------------------------------------- *
 * Page
 * -------------------------------------------------------------------------- */

/**
 * Administrators and approvers (the cross-desk roles) land on the management dashboard;
 * everyone else on their desk. ?view=desk shows the desk view to anyone.
 */
export default function Dashboard() {
  const { can } = useAuth();
  const [sp] = useSearchParams();
  if (can("admin.read", "approvals.approve") && sp.get("view") !== "desk") return <AdminDashboard />;
  return <DeskDashboard />;
}

function DeskDashboard() {
  const navigate = useNavigate();
  const { user, can } = useAuth();

  const { data: kpis, loading } = useResource("/dashboard/kpis", null, { live: true });
  /* Only for those allowed to read it: for everyone else the call was refused, raised an error
     toast and wrote a DENY to the audit log — which itself broadcast a change to every admin. */
  const seesActivity = can("admin.read", "reports.read");
  const { data: activity } = useResource("/dashboard/activity", { limit: 10 }, { live: true, skip: !seesActivity });

  /* The order → work order strip is Production's and the store's (round 65): Purchase works its
     requisitions and orders on its own desk, and seeing sales orders here too confused people. */
  const seesPlant = can(
    "production.read",
    "inventory.read",
    "admin.read",
  );
  const { data: workOrders } = useResource(
    "/workflow/work-orders",
    { limit: 100 },
    { skip: !seesPlant, live: true },
  );
  const { data: orders } = useResource(
    "/workflow/orders",
    { limit: 60 },
    { skip: !seesPlant, live: true },
  );
  const { data: requisitions } = useResource(
    "/workflow/requisitions",
    { limit: 60 },
    { skip: !can("purchase.read", "inventory.read"), live: true },
  );

  const seesMachines = can("maintenance.read", "production.read");
  const { data: machines } = useResource("/dashboard/machine-status", null, {
    skip: !seesMachines,
  });

  const hour = new Date().getHours();
  const greeting =
    hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  return (
    <>
      <PageHeader
        eyebrow="Plant overview"
        title={`${greeting}, ${user?.name?.split(" ")[0] || "there"}`}
        subtitle="Live figures from the database. Every tile drills through to its records."
        actions={can("admin.read", "approvals.approve") ? <Link className="btn btn-sm" to="/">Management dashboard</Link> : null}
      />

      <div className="ms-split">
        <div className="stack ms-main" style={{ gap: 14 }}>
        <NeedsAttention
          workOrders={workOrders}
          requisitions={requisitions}
          kpis={kpis}
        />

        {seesPlant && <ChainStrip workOrders={workOrders} orders={orders} />}

        <div className="grid grid-kpi">
          {loading &&
            Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} height={94} />
            ))}
          {!loading &&
            (kpis || []).map((kpi, i) => (
              <motion.button
                key={kpi.key}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.03, duration: 0.3 }}
                className={`kpi tone-${kpi.tone || "neutral"}`}
                onClick={() => kpi.link && navigate(kpi.link)}
                style={{
                  textAlign: "left",
                  cursor: kpi.link ? "pointer" : "default",
                }}
              >
                <div className="kpi-label">{kpi.label}</div>
                <div className="kpi-value">
                  <AnimatedNumber
                    value={kpi.value}
                    format={formatterFor(kpi)}
                  />
                </div>
                {kpi.secondary != null && (
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    {fmtMoney(kpi.secondary)}
                  </div>
                )}
              </motion.button>
            ))}
        </div>

        <ModuleGrid />

        {seesMachines && (machines || []).length > 0 && (
          <Panel title="Machines" padded={false}>
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Machine</th>
                  <th>Work centre</th>
                  <th>Status</th>
                  <th>Next service</th>
                </tr>
              </thead>
              <tbody>
                {machines.slice(0, 8).map((m) => (
                  <tr key={m._id}>
                    <td className="cell-key mono">{m.code}</td>
                    <td>{m.workCenter?.name || "—"}</td>
                    <td>
                      <StatusPill value={m.status} />
                    </td>
                    <td>{fmtDate(m.nextMaintenanceAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}
        </div>

        {/* The person's corner: profile, the coming holidays directly under it, then activity. */}
        <aside className="ms-aside" aria-label="My space">
          <ProfileCard />
          <UpcomingHolidays limit={4} />
          {seesActivity && <Panel title="Recent activity" padded={false}>
            {(activity || []).length === 0 ? (
              <div style={{ padding: 20 }}>
                <EmptyState
                  title="Nothing yet"
                  body="Actions across the plant appear here as they happen."
                />
              </div>
            ) : (
              <ul
                className="timeline"
                style={{ padding: "12px 14px", margin: 0 }}
              >
                {activity.map((a) => (
                  <li className="timeline__node" key={a._id}>
                    <span className="timeline__dot timeline__dot--ok" />
                    <div className="timeline__title">
                      {a.entityNumber ? (
                        <strong className="mono">{a.entityNumber}</strong>
                      ) : null}{" "}
                      {String(a.action || "").toLowerCase()} · {a.entityType}
                    </div>
                    <div className="timeline__meta">
                      {a.actor?.name || "System"} · {fmtDateTime(a.createdAt)}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>}
        </aside>
      </div>
    </>
  );
}
