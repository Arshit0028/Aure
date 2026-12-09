import { NavLink, Outlet, Link, useNavigate } from "react-router-dom";
import { LayoutDashboard, Users, CalendarCheck, Fingerprint, Plane, CalendarDays, Settings, UserCircle, LogOut, ArrowLeftRight, KeyRound, Cake, Award, Hourglass, FileWarning, UserPlus, UserMinus, BadgeCheck, IdCard } from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import { useResource } from "../../api/hooks.js";
import PlantSwitcher, { usePlantAccess, plantLabel } from "../../components/PlantSwitcher.jsx";
import ProfileCard from "../../components/ProfileCard.jsx";
import UpcomingHolidays from "../../components/UpcomingHolidays.jsx";
import "../../styles/hr.css";
import BiometricTodayCard from "../../components/BiometricTodayCard.jsx";
import { Suspense } from "react";
import { PageSwap } from "../../components/motion.jsx";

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
  const { user, can, signOut } = useAuth();
  const navigate = useNavigate();
  const nav = [
    { to: "/hr", label: "Dashboard", icon: LayoutDashboard, end: true, show: can("hr.read") },
    { to: "/hr/employees", label: "Employees", icon: Users, show: can("hr.read") },
    { to: "/hr/joining", label: "Joining", icon: BadgeCheck, show: can("hr.read") },
    { to: "/hr/attendance", label: "Attendance", icon: CalendarCheck, show: can("hr.read") },
    { to: "/hr/biometric", label: "Biometric", icon: Fingerprint, show: can("hr.read") },
    { to: "/hr/leave", label: "Leave", icon: Plane, show: can("hr.read") },
    { to: "/hr/holidays", label: "Holidays", icon: CalendarDays, show: true },
    { to: "/hr/settings", label: "Leave types", icon: Settings, show: can("hr.approve") },
    { to: "/hr/access", label: "Users & access", icon: KeyRound, show: can("hr.read") || can("admin.read") },
    { to: "/hr/me", label: "My space", icon: UserCircle, show: true },
    { to: "/my-details", label: "My details", icon: IdCard, show: true },
  ].filter((n) => n.show);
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
      <main className="hr-main"><Suspense fallback={<div className="hr-skel" />}><PageSwap><Outlet /></PageSwap></Suspense></main>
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
  const { data: d, loading } = useResource(can("hr.read") ? "/hr/dashboard" : null);
  if (!can("hr.read")) return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Welcome</h1><p className="hr-muted">Your leave and holidays are under <Link to="/hr/me">My space</Link>.</p></div></header>
      <div className="ms-solo" aria-label="My space"><ProfileCard /><UpcomingHolidays limit={6} /></div>
    </div>
  );
  if (loading && !d) return <div className="hr-page"><div className="hr-skel" /></div>;
  if (!d) return null;
  const a = d.attendanceToday;
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>HR dashboard{plantAccess ? ` · ${plantLabel(plantAccess)}` : ""}</h1><p className="hr-muted">{new Date(`${d.today}T00:00:00+05:30`).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p></div>
        <div className="hr-actions">{(can("hr.approve") || can("admin.update")) ? <Link className="btn btn--primary" to="/hr/joining?new=1"><UserPlus size={14} /> New joiner</Link> : <Link className="btn btn--primary" to="/hr/employees?new=1"><UserPlus size={14} /> Add employee</Link>}<Link className="btn" to="/hr/attendance">Mark today's attendance</Link></div></header>
      <div className="ms-split">
      <div className="ms-main ms-main--grid">
      <section className="hr-grid hr-grid--stats">
        <Stat label="Headcount" value={d.headcount} hint={d.onNotice ? `${d.onNotice} serving notice` : "on the rolls"} icon={Users} />
        <Stat label="Present today" value={a.PRESENT + a.HALF_DAY} hint={`${a.UNMARKED} not marked yet`} tone={a.UNMARKED ? "warn" : "ok"} icon={CalendarCheck} />
        <Stat label="On leave today" value={a.LEAVE} hint={`${a.ABSENT} absent · ${a.OFF} off`} icon={Plane} />
        <Stat label="Leave to decide" value={d.pendingLeave.count} tone={d.pendingLeave.count ? "warn" : null} icon={Hourglass} />
        <Stat label="Joined this month" value={d.joinersThisMonth} icon={UserPlus} />
        <Stat label="Left this month" value={d.exitsThisMonth} hint={`attrition ${d.attritionPct}% (12 months)`} icon={UserMinus} />
      </section>
      <BiometricTodayCard />
      {d.joining && (d.joining.toVerify > 0 || d.joining.waitingForDetails > 0) && (
        <Link to="/hr/joining" className="hr-card hr-join-cta">
          <BadgeCheck size={18} />
          <span><strong>{d.joining.toVerify}</strong> joiner{d.joining.toVerify === 1 ? "" : "s"}' details to verify · <strong>{d.joining.waitingForDetails}</strong> waiting for their details</span>
          <span className="hr-link">Open joining →</span>
        </Link>
      )}
      <section className="hr-grid hr-grid--3">
        <div className="hr-card"><h2>Pending leave</h2>
          {d.pendingLeave.items.length ? <ul className="hr-list">{d.pendingLeave.items.map((l) => <li key={l._id}><span>{l.employee?.name} <small>{l.employee?.code}</small></span><span className="hr-muted">{l.typeCode} · {l.from}{l.to !== l.from ? ` → ${l.to}` : ""} · {l.days} d</span></li>)}</ul> : <p className="hr-muted">Nothing waiting.</p>}
          <Link to="/hr/leave" className="hr-link">Open leave queue →</Link>
        </div>
        <div className="hr-card"><h2><Cake size={15} /> Birthdays · next 2 weeks</h2>
          {d.birthdays.length ? <ul className="hr-list">{d.birthdays.map((b) => <li key={b._id}><Link to={`/hr/employees/${b._id}`}>{b.name}</Link><span className="hr-muted">{b.date.split("-").reverse().join("/")}</span></li>)}</ul> : <p className="hr-muted">None.</p>}
          <h2 style={{ marginTop: 14 }}><Award size={15} /> Work anniversaries</h2>
          {d.anniversaries.length ? <ul className="hr-list">{d.anniversaries.map((b) => <li key={b._id}><Link to={`/hr/employees/${b._id}`}>{b.name}</Link><span className="hr-muted">{b.years} yr · {b.date.split("-").reverse().join("/")}</span></li>)}</ul> : <p className="hr-muted">None.</p>}
        </div>
        <div className="hr-card"><h2><Hourglass size={15} /> Probation ending · 30 days</h2>
          {d.probationEnding.length ? <ul className="hr-list">{d.probationEnding.map((b) => <li key={b._id}><Link to={`/hr/employees/${b._id}`}>{b.name}</Link><span className="hr-muted">{b.date.split("-").reverse().join("/")}</span></li>)}</ul> : <p className="hr-muted">None.</p>}
          {d.documentsExpiring > 0 && <p className="hr-warn"><FileWarning size={14} /> {d.documentsExpiring} employee document(s) expire within 30 days.</p>}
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
