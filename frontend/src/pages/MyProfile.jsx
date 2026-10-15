import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Camera, Trash2, CalendarDays, CalendarPlus, Mail, Phone, MapPin, BadgeCheck, Building2, UserRound, Clock3, Send, X } from "lucide-react";
import { api, unwrap } from "../api/client.js";
import { useResource } from "../api/hooks.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import UserAvatar from "../components/UserAvatar.jsx";
import "../styles/profile.css";

/**
 * My profile — every login: who I am, my photo, my leave.
 *
 * Leave goes through the existing HR self-service (/hr/me/leave): the request
 * lands with the reporting manager / HR exactly as before. Balances are the HR
 * rules' own figures (yearly quota prorated from joining, adjustments, taken,
 * pending). Details change through My details, with the same rules as before
 * (contact details only once HR has verified them).
 */

const errText = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const dmy = (d) => (d ? new Date(String(d).length === 10 ? `${d}T00:00:00+05:30` : d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "—");
const dayName = (d) => new Date(`${d}T00:00:00+05:30`).toLocaleDateString("en-IN", { weekday: "short", timeZone: "Asia/Kolkata" });
const num = (v) => (Number.isInteger(v) ? String(v) : Number(v).toFixed(1));
const STATUS_LABEL = { PENDING: "Waiting for approval", APPROVED: "Approved", REJECTED: "Rejected", CANCELLED: "Cancelled" };

/* A square, centred, 512 px JPEG: small to upload, sharp in every place the photo is shown. */
async function squarePhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("This photo could not be read here. Use a JPG or PNG."));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const out = Math.min(512, side);
    const canvas = Object.assign(document.createElement("canvas"), { width: out, height: out });
    canvas.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, out, out);
    return await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("The photo could not be prepared."))), "image/jpeg", 0.88));
  } finally {
    URL.revokeObjectURL(url);
  }
}

function PhotoCard({ user, onChanged }) {
  const toast = useToast();
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const choose = async (file) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) { toast.error("Choose a photo (JPG or PNG)."); return; }
    setBusy(true);
    try {
      const blob = await squarePhoto(file);
      const fd = new FormData();
      fd.append("photo", blob, "profile.jpg");
      const d = unwrap(await api.put("/me/photo", fd, { headers: { "Content-Type": "multipart/form-data" }, silent: true }));
      onChanged(d.avatarUrl);
      toast.success("Photo updated");
    } catch (e) { toast.error(errText(e)); } finally { setBusy(false); if (input.current) input.current.value = ""; }
  };
  const remove = async () => {
    setBusy(true);
    try { await api.delete("/me/photo", { silent: true }); onChanged(null); toast.success("Photo removed"); }
    catch (e) { toast.error(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="pf-photo">
      <UserAvatar url={user.avatarUrl} name={user.name} title="" className="pf-photo__img" />
      <div className="pf-photo__actions">
        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => input.current?.click()}><Camera size={14} /> {busy ? "Saving…" : user.avatarUrl ? "Change photo" : "Add photo"}</button>
        {user.avatarUrl && <button type="button" className="btn btn--sm btn--ghost" disabled={busy} onClick={remove} aria-label="Remove photo"><Trash2 size={14} /></button>}
      </div>
      <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => choose(e.target.files?.[0])} />
    </div>
  );
}

function Balances({ balances, leaveYear }) {
  return (
    <section className="pf-card">
      <div className="pf-card__head">
        <h2><CalendarDays size={16} /> My leave balance</h2>
        {leaveYear && <span className="pf-muted pf-caption">Leave year {leaveYear.code} · {dmy(leaveYear.from)} – {dmy(leaveYear.to)}</span>}
      </div>
      <div className="pf-bal-grid">
        {/* Paid leave first, unpaid last. */}
        {[...balances].sort((a, b) => Number(b.type.paid) - Number(a.type.paid)).map((b) => {
          const total = (b.entitled || 0) + (b.adjusted || 0);
          const pct = (v) => (total > 0 ? Math.min(100, (v / total) * 100) : 0);
          return (
            <div key={b.type._id} className={`pf-bal${b.type.code === "EL" ? " pf-bal--el" : ""}`}>
              <div className="pf-bal__name">{b.type.name} <span className="pf-code">{b.type.code}</span></div>
              {b.type.paid ? (
                <>
                  <div className="pf-bal__value">{num(b.available)}<span> of {num(total)} days left</span></div>
                  <div className="pf-bar" role="img" aria-label={`${b.used} taken, ${b.pending} pending, ${b.available} left of ${total}`}>
                    <span className="pf-bar__used" style={{ width: `${pct(b.used)}%` }} />
                    <span className="pf-bar__pending" style={{ width: `${pct(b.pending)}%` }} />
                  </div>
                  <div className="pf-bal__rows">
                    <span>Entitled {num(b.entitled)}{b.adjusted ? ` ${b.adjusted > 0 ? "+" : "−"} ${num(Math.abs(b.adjusted))} adjusted` : ""}</span>
                    <span>Taken {num(b.used)}</span>
                    {b.pending > 0 && <span className="pf-pending">Pending {num(b.pending)}</span>}
                  </div>
                </>
              ) : (
                <>
                  <div className="pf-bal__value">{num(b.used)}<span> days taken</span></div>
                  <div className="pf-bal__rows"><span>Unpaid — no limit</span>{b.pending > 0 && <span className="pf-pending">Pending {num(b.pending)}</span>}</div>
                </>
              )}
            </div>
          );
        })}
      </div>
      <p className="pf-muted pf-small">The yearly quota counts from your joining date. Weekly offs and holidays are not counted as leave days.</p>
    </section>
  );
}

function ApplyLeave({ types, balances, onDone }) {
  const toast = useToast();
  const [f, setF] = useState({ type: "", from: istToday(), to: istToday(), halfDay: false, reason: "" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const type = types.find((t) => t._id === f.type);
  const bal = balances.find((b) => b.type._id === f.type);
  const set = (patch) => { setProblem(null); setF((x) => ({ ...x, ...patch })); };
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setProblem(null);
    try {
      const d = unwrap(await api.post("/hr/me/leave", { ...f, to: f.halfDay ? f.from : f.to }, { silent: true }));
      toast.success(`Leave ${d.number} applied — ${d.days} day${d.days === 1 ? "" : "s"}, sent for approval`);
      setF((x) => ({ ...x, reason: "", halfDay: false }));
      onDone();
    } catch (x) { setProblem(errText(x)); } finally { setBusy(false); }
  };
  return (
    <section className="pf-card">
      <div className="pf-card__head"><h2><CalendarPlus size={16} /> Apply for leave</h2></div>
      <form className="pf-form" onSubmit={submit}>
        <label className="pf-field pf-field--wide"><span>Leave type</span>
          <select className="input" value={f.type} onChange={(e) => set({ type: e.target.value, halfDay: false })} required>
            <option value="">Choose…</option>
            {types.map((t) => {
              const b = balances.find((x) => x.type._id === t._id);
              return <option key={t._id} value={t._id}>{t.name}{b && t.paid ? ` — ${num(b.available)} left` : !t.paid ? " — unpaid" : ""}</option>;
            })}
          </select>
        </label>
        <label className="pf-field"><span>From</span>
          <input className="input" type="date" value={f.from} onChange={(e) => set({ from: e.target.value, to: e.target.value > f.to ? e.target.value : f.to })} required />
        </label>
        <label className="pf-field"><span>To</span>
          <input className="input" type="date" value={f.halfDay ? f.from : f.to} min={f.from} disabled={f.halfDay} onChange={(e) => set({ to: e.target.value })} required />
        </label>
        {type?.allowHalfDay !== false && (
          <label className="pf-check"><input type="checkbox" checked={f.halfDay} onChange={(e) => set({ halfDay: e.target.checked })} /> Half day</label>
        )}
        <label className="pf-field pf-field--wide"><span>Reason</span>
          <textarea className="input" rows={2} maxLength={500} value={f.reason} onChange={(e) => set({ reason: e.target.value })} placeholder="e.g. Family function" required />
        </label>
        {bal && type?.paid && <p className="pf-muted pf-small pf-field--wide">{num(bal.available)} day{bal.available === 1 ? "" : "s"} of {type.name} left. Working days are counted when you apply.</p>}
        {problem && <p className="pf-error pf-field--wide" role="alert">{problem}</p>}
        <div className="pf-field--wide">
          <button className="btn btn--primary" disabled={busy || !f.type || f.reason.trim().length < 3}><Send size={14} /> {busy ? "Sending…" : "Apply"}</button>
        </div>
      </form>
    </section>
  );
}

function Requests({ requests, onChanged }) {
  const toast = useToast();
  const cancel = async (l) => {
    if (!window.confirm(`Cancel ${l.number}?`)) return;
    try { await api.post(`/hr/me/leave/${l._id}/cancel`, { reason: "Cancelled by employee" }, { silent: true }); toast.success(`${l.number} cancelled`); onChanged(); }
    catch (e) { toast.error(errText(e)); }
  };
  return (
    <section className="pf-card">
      <div className="pf-card__head"><h2><Clock3 size={16} /> My leave requests</h2></div>
      {!requests.length ? <p className="pf-muted">No leave applied yet.</p> : (
        <div className="pf-table-wrap">
          <table className="pf-table">
            <thead><tr><th>No.</th><th>Type</th><th>Dates</th><th className="r">Days</th><th>Status</th><th /></tr></thead>
            <tbody>
              {requests.map((l) => (
                <tr key={l._id}>
                  <td className="pf-mono" data-label="No.">{l.number}</td>
                  <td data-label="Type">{l.type?.name || l.typeCode}</td>
                  <td data-label="Dates">{dmy(l.from)}{l.to !== l.from ? ` – ${dmy(l.to)}` : ""}{l.halfDay ? " (half day)" : ""}</td>
                  <td className="r" data-label="Days">{num(l.days)}</td>
                  <td data-label="Status">
                    <div>
                      <span className={`pf-pill pf-pill--${l.status.toLowerCase()}`}>{STATUS_LABEL[l.status] || l.status}</span>
                      {l.decisionNote && <div className="pf-muted pf-small">{l.decidedByName ? `${l.decidedByName}: ` : ""}{l.decisionNote}</div>}
                    </div>
                  </td>
                  <td className="r">{(l.status === "PENDING" || (l.status === "APPROVED" && l.from > istToday())) && <button type="button" className="btn btn--sm btn--ghost" onClick={() => cancel(l)}><X size={13} /> Cancel</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Fact({ icon: Icon, label, value }) {
  return (
    <div className="pf-fact">
      <dt>{Icon && <Icon size={13} />} {label}</dt>
      <dd>{value || "—"}</dd>
    </div>
  );
}

export default function MyProfile() {
  const { data, loading, error, reload } = useResource("/me");
  const { data: types } = useResource("/hr/leave-types");
  const { updateUser } = useAuth();
  const [photo, setPhoto] = useState(undefined);

  const user = useMemo(() => (data?.user ? { ...data.user, avatarUrl: photo === undefined ? data.user.avatarUrl : photo } : null), [data, photo]);
  if (loading && !data) return <div className="pf-page"><div className="pf-skel" /></div>;
  if (error || !user) return <div className="pf-page"><p className="pf-error">Your profile could not be loaded. {errText(error)}</p></div>;

  const e = data.employee;
  const ob = data.onboarding;
  const onPhoto = (url) => { setPhoto(url); updateUser({ avatarUrl: url }); };
  const ec = e?.emergencyContact;

  return (
    <div className="pf-page">
      <section className="pf-hero">
        <PhotoCard user={user} onChanged={onPhoto} />
        <div className="pf-hero__who">
          <h1>{e?.name || user.name}</h1>
          <p className="pf-hero__role">{[e?.designation, e?.department?.name || user.department].filter(Boolean).join(" · ") || user.roles.join(", ") || "—"}</p>
          <div className="pf-chips">
            {(e?.code || user.employeeCode) && <span className="pf-chip pf-mono">{e?.code || user.employeeCode}</span>}
            {e?.plant ? <span className="pf-chip"><Building2 size={12} /> {e.plant.code} — {e.plant.name}</span> : user.plants.map((p) => <span key={p.code} className="pf-chip"><Building2 size={12} /> {p.code}</span>)}
            {user.roles.map((r) => <span key={r} className="pf-chip pf-chip--role">{r}</span>)}
            {e?.status && e.status !== "ACTIVE" && <span className="pf-chip pf-chip--warn">{e.status.replace("_", " ").toLowerCase()}</span>}
          </div>
        </div>
        <dl className="pf-hero__facts">
          <Fact icon={Mail} label="Sign-in" value={user.email} />
          {e && <Fact icon={CalendarDays} label="Joined" value={dmy(e.dateOfJoining)} />}
          {e?.reportingManager && <Fact icon={UserRound} label="Reports to" value={e.reportingManager.name} />}
          <Fact icon={Clock3} label="Last sign-in" value={user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "—"} />
        </dl>
      </section>

      {!e && (
        <div className="pf-note">
          Your login is not on the employee rolls yet, so there is no leave to show. HR adds it under <strong>HR › Joining</strong>; your leave balance and leave form appear here after that.
        </div>
      )}
      {e && ob && ["DETAILS_PENDING", "RETURNED"].includes(ob.status) && (
        <div className="pf-note pf-note--warn">
          {ob.status === "RETURNED" ? <>HR returned your details{ob.returnNote ? `: “${ob.returnNote}”` : ""}. </> : <>HR is waiting for your details{ob.missing?.length ? ` (${ob.missing.slice(0, 3).join(", ")}${ob.missing.length > 3 ? "…" : ""})` : ""}. </>}
          <Link to="/my-details" state={{ from: "/profile" }}>Fill them in</Link>
        </div>
      )}

      {e && (
        <>
          <Balances balances={data.balances} leaveYear={data.leaveYear} />
          <div className="pf-grid">
            <ApplyLeave types={(types || []).filter((t) => t.isActive !== false)} balances={data.balances} onDone={reload} />
            <section className="pf-card">
              <div className="pf-card__head"><h2><CalendarDays size={16} /> Upcoming holidays</h2></div>
              {!data.holidays.length ? <p className="pf-muted">No holidays listed ahead for {e.plant?.code || "your plant"}.</p> : (
                <ul className="pf-holidays">
                  {data.holidays.map((h) => (
                    <li key={h.day}><span className="pf-holidays__date">{dmy(h.day)} <span className="pf-muted">{dayName(h.day)}</span></span><span>{h.name}</span></li>
                  ))}
                </ul>
              )}
            </section>
          </div>
          <Requests requests={data.requests} onChanged={reload} />
          <section className="pf-card">
            <div className="pf-card__head">
              <h2><BadgeCheck size={16} /> My details</h2>
              <Link to="/my-details" state={{ from: "/profile" }} className="btn btn--sm">Update my details</Link>
            </div>
            <dl className="pf-facts">
              <Fact icon={Phone} label="Mobile" value={e.phone} />
              <Fact icon={Mail} label="E-mail" value={e.email} />
              <Fact label="Date of birth" value={e.dateOfBirth ? dmy(e.dateOfBirth) : null} />
              <Fact label="Gender" value={e.gender ? e.gender[0] + e.gender.slice(1).toLowerCase() : null} />
              <Fact icon={MapPin} label="Address" value={e.address} />
              <Fact label="Emergency contact" value={ec?.name ? `${ec.name}${ec.relation ? ` (${ec.relation})` : ""}${ec.phone ? ` · ${ec.phone}` : ""}` : null} />
              <Fact label="Employment" value={e.employmentType ? e.employmentType[0] + e.employmentType.slice(1).toLowerCase() : null} />
              <Fact label="PAN" value={e.statutory?.pan} />
              <Fact label="Bank" value={e.bank?.name ? `${e.bank.name}${e.bank.account ? ` · ${e.bank.account}` : ""}` : null} />
            </dl>
            <p className="pf-muted pf-small">Once HR has verified your details you can change contact details yourself; PAN and bank changes go through HR.</p>
          </section>
        </>
      )}
    </div>
  );
}
