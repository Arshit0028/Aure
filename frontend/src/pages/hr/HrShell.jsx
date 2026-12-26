import { NavLink, Outlet, Link, useNavigate, useLocation } from "react-router-dom";
import { Refused } from "../../auth/RequirePermission.jsx";
import { LayoutDashboard, Users, CalendarCheck, Fingerprint, Plane, CalendarDays, Settings, UserCircle, LogOut, ArrowLeftRight, KeyRound, Cake, Award, Hourglass, FileWarning, UserPlus, UserMinus, BadgeCheck, IdCard, ShieldCheck } from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import { useResource } from "../../api/hooks.js";
import PlantSwitcher, { usePlantAccess, plantLabel } from "../../components/PlantSwitcher.jsx";
import ProfileCard from "../../components/ProfileCard.jsx";
import UpcomingHolidays from "../../components/UpcomingHolidays.jsx";
import "../../styles/hr.css";
import BiometricTodayCard from "../../components/BiometricTodayCard.jsx";
import { Suspense } from "react";
import { PageSwap } from "../../components/motion.jsx";
import RouteBoundary from "../../components/RouteBoundary.jsx";

/**
 * The HR workspace — its own shell, separate from the ERP modules.
 *
 * HR staff land here when they sign in (see HomeGate in App.jsx). It reads the
 * same database as the ERP: plants, departments, shifts and logins are the ERP
 * masters, production bookings count as attendance, and documents use the
 * private document register.
 */
const ERP_KEYS = ["sales.read", "production.read", "inventory.read", "purchase.read", "accounts.read", "quality.read", "dispatch.read", "maintenance.read", "costing.read"];
export const isHrOnly = (can) => can("hr.read") && !ERP_KEYS.some((k) => can(k));

export default function HrShell() {
  const { user, can, signOut, ready } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  /* `needs` is the one list for both the rail and the URL: a screen hidden from the
     rail is also refused when its address is typed, as in the ERP shell. */
  const screens = [
    { to: "/hr", label: "Dashboard", icon: LayoutDashboard, end: true, needs: null },
    { to: "/hr/employees", label: "Employees", icon: Users, needs: ["hr.read"] },
    { to: "/hr/joining", label: "Joining", icon: BadgeCheck, needs: ["hr.read"] },
    { to: "/hr/attendance", label: "Attendance", icon: CalendarCheck, needs: ["hr.read"] },
    { to: "/hr/biometric", label: "Biometric", icon: Fingerprint, needs: ["hr.read"] },
    { to: "/hr/leave", label: "Leave", icon: Plane, needs: ["hr.read"] },
    { to: "/hr/holidays", label: "Holidays", icon: CalendarDays, needs: null },
    /* HR staff without hr.approve could always read the leave types by address; keep that. */
    { to: "/hr/settings", label: "Leave types", icon: Settings, needs: ["hr.approve"], opens: ["hr.read", "hr.approve"] },
    { to: "/hr/access", label: "Users & access", icon: KeyRound, needs: ["hr.read", "admin.read"] },
    { to: "/hr/me", label: "My space", icon: UserCircle, needs: null },
    { to: "/my-details", label: "My details", icon: IdCard, needs: null },
  ];
  /* The dashboard is open to everyone (it shows a personal welcome without hr.read). */
  const nav = screens.filter((n) => (n.to === "/hr" ? can("hr.read") : !n.needs || can(...n.needs)));
  const here = screens.find((n) => n.to !== "/hr" && (pathname === n.to || pathname.startsWith(`${n.to}/`)));
  const opens = here?.opens || here?.needs;
  const refused = Boolean(user && ready && opens && !can(...opens));
  const erp = ERP_KEYS.some((k) => can(k)) || can("admin.read");
  return (
    <div className="hr-app">
      <aside className="hr-side">
        <div className="hr-brand"><span className="hr-brand__mark">P</span><div><strong>People</strong><small>HR workspace</small></div></div>
        {can("hr.read") && <div className="hr-side__plant"><PlantSwitcher variant="side" /></div>}
        <nav className="hr-nav" aria-label="HR">
          {nav.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => `hr-nav__item${isActive ? " is-on" : ""}`}>
              <n.icon size={16} aria-hidden="true" /> {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="hr-side__foot">
          {erp && <Link to="/" className="hr-nav__item"><ArrowLeftRight size={16} /> Open the ERP</Link>}
          <div className="hr-user"><span>{user?.name}</span><small>{user?.email}</small></div>
          <button type="button" className="hr-nav__item hr-signout" onClick={async () => { await signOut?.(); navigate("/login"); }}><LogOut size={16} /> Sign out</button>
        </div>
      </aside>
      <main className="hr-main">{refused ? <Refused needed={opens} /> : <RouteBoundary pathname={pathname} contained home="/hr"><Suspense fallback={<div className="hr-skel" />}><PageSwap><Outlet /></PageSwap></Suspense></RouteBoundary>}</main>
    </div>
  );
}

const Stat = ({ label, value, hint, tone, icon: Icon }) => (
  <div className={`hr-stat${tone ? ` hr-stat--${tone}` : ""}`}>
    <div className="hr-stat__label">{Icon && <Icon size={14} />} {label}</div>
    <div className="hr-stat__value">{value}</div>
    {hint && <div className="hr-stat__hint">{hint}</div>}
  </div>
);
const Bars = ({ data }) => {
  const rows = Object.entries(data || {}).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...rows.map(([, v]) => v));
  return <div className="hr-bars">{rows.map(([k, v]) => <div key={k} className="hr-bar"><span>{k}</span><div><i style={{ width: `${(v / max) * 100}%` }} /></div><b>{v}</b></div>)}</div>;
};

export function HrDashboard() {
  const { can } = useAuth();
  const plantAccess = usePlantAccess();
  const { data: d, loading, error, reload } = useResource(can("hr.read") ? "/hr/dashboard" : null);
  if (!can("hr.read")) return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Welcome</h1><p className="hr-muted">Your leave and holidays are under <Link to="/hr/me">My space</Link>.</p></div></header>
      <div className="ms-solo" aria-label="My space"><ProfileCard /><UpcomingHolidays limit={6} /></div>
    </div>
  );
  if (loading && !d) return <div className="hr-page"><div className="hr-skel" /></div>;
  if (error) return <div className="hr-page" role="alert">HR figures could not be refreshed. <button className="btn" onClick={reload}>Retry</button></div>;
  if (!d) return null;
  const a = d.attendanceToday;
  const todayHolidayLabel = (d.todayHolidays || []).join(", ");
  const presentHint = todayHolidayLabel && !a.UNMARKED
    ? `Holiday · ${todayHolidayLabel}`
    : a.attendanceRatePct != null
      ? `${a.attendanceRatePct}% of ${a.expectedWorking} scheduled${a.UNMARKED ? ` · ${a.UNMARKED} unmarked` : ""}`
      : `${a.UNMARKED} not marked yet`;
  const comp = d.compliance;
  const hasComplianceGaps = Boolean(comp && comp.total > 0 && (comp.missingPan > 0 || comp.missingBank > 0 || comp.missingLogin > 0));
  return (
    <div className="hr-page">
      <header className="hr-head">
        <div>
          <h1>HR dashboard{plantAccess ? ` · ${plantLabel(plantAccess)}` : ""}</h1>
          <p className="hr-muted">
            {new Date(`${d.today}T00:00:00+05:30`).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
            {todayHolidayLabel && <span className="hr-holiday-badge"><CalendarDays size={12} /> {todayHolidayLabel}</span>}
          </p>
        </div>
        <div className="hr-actions">
          <Link className="btn" to="/hr/access?exits">Review exit access</Link>
          {(can("hr.approve") || can("admin.update")) ? <Link className="btn btn--primary" to="/hr/joining?new=1"><UserPlus size={14} /> New joiner</Link> : <Link className="btn btn--primary" to="/hr/employees?new=1"><UserPlus size={14} /> Add employee</Link>}
          <Link className="btn" to="/hr/attendance">Mark today's attendance</Link>
        </div>
      </header>
      <div className="ms-split">
      <div className="ms-main ms-main--grid">
      <section className="hr-grid hr-grid--stats">
        <Stat label="Headcount" value={d.headcount} hint={d.onNotice ? `${d.onNotice} serving notice` : "Active on the rolls"} icon={Users} />
        <Stat label="Present today" value={a.PRESENT + a.HALF_DAY} hint={presentHint} tone={a.UNMARKED ? "warn" : "ok"} icon={CalendarCheck} />
        <Stat label="On leave today" value={a.LEAVE} hint={`${a.ABSENT} absent · ${a.OFF} off / holiday`} icon={Plane} />
        <Stat label="Leave to decide" value={d.pendingLeave.count} hint={d.pendingLeave.count ? "Awaiting approval" : "All caught up"} tone={d.pendingLeave.count ? "warn" : "ok"} icon={Hourglass} />
        <Stat label="Joined this month" value={d.joinersThisMonth} hint="New additions" icon={UserPlus} />
        <Stat label="Left this month" value={d.exitsThisMonth} hint={`Attrition ${d.attritionPct}% (12 months)`} icon={UserMinus} />
      </section>
      <BiometricTodayCard />
      {hasComplianceGaps && (
        <Link to="/hr/employees" className="hr-compliance-bar">
          <span className="hr-compliance-bar__left">
            <ShieldCheck size={17} color="#0f766e" />
            <strong>Statutory &amp; payroll readiness</strong>
            <span className="hr-compliance-bar__pct">{comp.completePct}% ready</span>
            <span className="hr-compliance-bar__tags">
              {comp.missingPan > 0 && <span className="hr-pill hr-pill--warn">{comp.missingPan} missing PAN</span>}
              {comp.missingBank > 0 && <span className="hr-pill hr-pill--warn">{comp.missingBank} missing bank</span>}
              {comp.missingLogin > 0 && <span className="hr-pill">{comp.missingLogin} without ERP login</span>}
            </span>
          </span>
          <span className="hr-link">Complete profiles →</span>
        </Link>
      )}
      {d.joining && (d.joining.toVerify > 0 || d.joining.waitingForDetails > 0) && (
        <Link to="/hr/joining" className="hr-card hr-join-cta">
          <BadgeCheck size={18} />
          <span><strong>{d.joining.toVerify}</strong> joiner{d.joining.toVerify === 1 ? "" : "s"}' details to verify · <strong>{d.joining.waitingForDetails}</strong> waiting for their details</span>
          <span className="hr-link">Open joining →</span>
        </Link>
      )}
      <section className="hr-grid hr-grid--3">
        <div className="hr-card"><h2>Pending leave</h2>
          {d.pendingLeave.items.length ? <ul className="hr-list">{d.pendingLeave.items.map((l) => <li key={l._id}><span>{l.employee?.name} <small>{l.employee?.code}</small></span><span className="hr-muted">{l.typeCode} · {l.from}{l.to !== l.from ? ` → ${l.to}` : ""} · {l.days} d{l.waitingDays != null && <small> · Waiting {l.waitingDays} full days</small>}</span></li>)}</ul> : <p className="hr-muted">Nothing waiting.</p>}
          <Link to="/hr/leave" className="hr-link">Open leave queue →</Link>
        </div>
        <div className="hr-card"><h2><Cake size={15} /> Birthdays · next 2 weeks</h2>
          {d.birthdays.length ? <ul className="hr-list">{d.birthdays.map((b) => <li key={b._id}><Link to={`/hr/employees/${b._id}`}>{b.name}</Link><span className="hr-muted">{b.date.split("-").reverse().join("/")}</span></li>)}</ul> : <p className="hr-muted">None.</p>}
          <h2 style={{ marginTop: 14 }}><Award size={15} /> Work anniversaries</h2>
          {d.anniversaries.length ? <ul className="hr-list">{d.anniversaries.map((b) => <li key={b._id}><Link to={`/hr/employees/${b._id}`}>{b.name}</Link><span className="hr-muted">{b.years} yr · {b.date.split("-").reverse().join("/")}</span></li>)}</ul> : <p className="hr-muted">None.</p>}
        </div>
        <div className="hr-card"><h2><Hourglass size={15} /> Probation ending · 30 days</h2>
          {d.probationEnding.length ? <ul className="hr-list">{d.probationEnding.map((b) => <li key={b._id}><Link to={`/hr/employees/${b._id}`}>{b.name}</Link><span className="hr-muted">{b.date.split("-").reverse().join("/")}</span></li>)}</ul> : <p className="hr-muted">None.</p>}
          {d.documentsExpiring === null && <p className="hr-warn">Document expiry check unavailable. Check the register.</p>}
          {d.documentsExpiring > 0 && <p className="hr-warn"><FileWarning size={14} /> {d.documentsExpiring} employee document(s) overdue or expiring within 30 days.</p>}
        </div>
      </section>
      <section className="hr-grid hr-grid--3">
        <div className="hr-card"><h2>By plant</h2><Bars data={d.byPlant} /></div>
        <div className="hr-card"><h2>By department</h2><Bars data={d.byDepartment} /></div>
        <div className="hr-card"><h2>By employment type</h2><Bars data={d.byType} /></div>
      </section>
      </div>
      {/* The person's corner: profile, and the coming holidays directly under it. */}
      <aside className="ms-aside" aria-label="My space"><ProfileCard /><UpcomingHolidays limit={5} /></aside>
      </div>
    </div>
  );
}
