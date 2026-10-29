import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { KeyRound, UserRound, CheckCircle2, LogOut, ArrowLeft } from "lucide-react";
import { api, setTokens, baseURL } from "../api/client.js";
import { sendSealed } from "../lib/passwordSeal.js";
import { useAuth } from "../context/AuthContext.jsx";
import { Banner, Button, Field, TextInput } from "../components/ui.jsx";

/**
 * First sign-in, and "My details".
 *
 * HR / admin created this login with only a User ID, a temporary password, roles
 * and a plant. The person does the rest here:
 *   1. set their own password (the temporary one stops working);
 *   2. fill in their own details — and send them to HR, who verifies them.
 * Until both are done, this is the only screen they get. Company fields (plant,
 * department, designation, joining date, manager) are shown, never editable.
 * After HR verifies, they can still update phone, e-mail, address and the
 * emergency contact; PAN / bank changes go through HR.
 */
import { unwrap } from "../api/client.js";
const errOf = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "—");

function Frame({ step, children }) {
  const { user, signOut } = useAuth();
  return (
    <div className="min-h-dvh surface-2 px-4 py-8 sm:py-12">
      <div className="mx-auto w-full max-w-[760px]">
        <div className="mb-6 flex items-center justify-between gap-3">
          <div>
            <div className="text-[11px] font-bold uppercase tracking-[0.12em] text-iris-600">Welcome{user?.name ? `, ${user.name.split(" ")[0]}` : ""}</div>
            <h1 className="mt-1 text-[22px] text-primary">{step === "password" ? "Set your password" : step === "done" ? "Details sent to HR" : "Your details"}</h1>
          </div>
          <Button variant="ghost" size="sm" onClick={async () => { await signOut(); window.location.assign("/login"); }}><LogOut className="size-4" /> Sign out</Button>
        </div>
        <ol className="mb-6 grid grid-cols-3 gap-2 text-[12px]">
          {[["password", "Password", KeyRound], ["details", "Your details", UserRound], ["done", "HR verifies", CheckCircle2]].map(([k, l, Icon], i) => {
            const idx = ["password", "details", "done"].indexOf(step);
            const state = i < idx ? "done" : i === idx ? "now" : "next";
            return (
              <li key={k} className={`flex items-center gap-2 rounded-lg border px-3 py-2 ${state === "now" ? "border-iris-300 bg-iris-50 text-iris-700" : state === "done" ? "border-emer-200 bg-emer-50 text-emer-700" : "border-line text-tertiary"}`}>
                <Icon className="size-4 shrink-0" /> <span className="font-medium">{l}</span>
              </li>
            );
          })}
        </ol>
        {children}
      </div>
    </div>
  );
}

/* ------------------------------- 1. password ------------------------------- */

function PasswordStep() {
  const [f, setF] = useState({ current: "", next: "", again: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const weak = f.next && (f.next.length < 8 || !/[A-Za-z]/.test(f.next) || !/\d/.test(f.next));
  const save = async (e) => {
    e.preventDefault();
    setError(null);
    if (f.next !== f.again) return setError("The two new passwords do not match.");
    if (weak) return setError("Use at least 8 characters with letters and numbers.");
    if (f.next === f.current) return setError("Choose a password different from the temporary one.");
    setBusy(true);
    try {
      /* Both passwords go sealed, never as themselves (lib/passwordSeal.js). */
      const res = await sendSealed({ currentPassword: f.current, newPassword: f.next }, "change-password", (secret) => api.post("/auth/change-password", secret, { silent: true }), { base: baseURL });
      /* The server ends every older session on a password change and hands this one a fresh pair. */
      const fresh = res?.data?.data;
      if (fresh?.accessToken) setTokens(fresh);
      window.location.reload(); // the session now says the password is set
    } catch (x) { setError(errOf(x)); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={save} className="rounded-2xl border border-line surface p-6">
      <p className="mb-5 text-[13px] text-secondary">You signed in with the temporary password from your joining slip. Choose your own — only you will know it.</p>
      <Field label="Temporary password"><TextInput type="password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} autoComplete="current-password" required /></Field>
      <Field label="New password" hint="At least 8 characters, letters and numbers"><TextInput type="password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} autoComplete="new-password" required /></Field>
      <Field label="New password again"><TextInput type="password" value={f.again} onChange={(e) => setF({ ...f, again: e.target.value })} autoComplete="new-password" required /></Field>
      {error && <Banner tone="risk" className="mb-3.5">{error}</Banner>}
      <Button type="submit" variant="primary" disabled={busy}>{busy ? "Saving…" : "Set password"}</Button>
    </form>
  );
}

/* -------------------------------- 2. details -------------------------------- */

/* Outside the form: a component re-created on every render would lose the cursor on each keystroke. */
function In({ label, hint, value, onChange, disabled, children, ...rest }) {
  return <Field label={label} hint={hint}>{children || <TextInput value={value} onChange={onChange} disabled={disabled} {...rest} />}</Field>;
}

const EMPTY = { name: "", gender: "", dateOfBirth: "", phone: "", email: "", address: "", ecName: "", ecRelation: "", ecPhone: "", pan: "", aadhaar: "", uan: "", esicNumber: "", bankName: "", ifsc: "", account: "" };

export function MyDetailsForm({ onSubmitted, standalone = false }) {
  const [p, setP] = useState(null);
  const [f, setF] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);

  const load = async () => {
    const d = unwrap(await api.get("/hr/me/profile"));
    setP(d);
    const e = d?.employee || {};
    setF({
      ...EMPTY, name: e.name || "", gender: e.gender || "", dateOfBirth: iso(e.dateOfBirth), phone: e.phone || "", email: e.email || "", address: e.address || "",
      ecName: e.emergencyContact?.name || "", ecRelation: e.emergencyContact?.relation || "", ecPhone: e.emergencyContact?.phone || "",
      uan: e.statutory?.uan || "", esicNumber: e.statutory?.esicNumber || "", bankName: e.bank?.name || "", ifsc: e.bank?.ifsc || "",
    });
  };
  useEffect(() => { load().catch((x) => setError(errOf(x))); }, []);

  if (!p && !error) return <div className="h-64 animate-pulse rounded-2xl border border-line surface" />;
  if (p && !p.employee) {
    return <Banner tone="warn">Your login is not on the HR rolls yet, so there is nothing to fill in. Ask HR to add you.</Banner>;
  }
  const e = p?.employee || {};
  const can = (k) => (p?.editable || []).includes(k);
  const locked = !(p?.editable || []).length;
  const set = (k) => (ev) => { setSaved(false); setF({ ...f, [k]: ev.target.value }); };
  const body = () => {
    const b = {};
    if (can("name")) b.name = f.name;
    if (can("gender")) b.gender = f.gender || undefined;
    if (can("dateOfBirth") && f.dateOfBirth) b.dateOfBirth = f.dateOfBirth;
    if (can("phone")) b.phone = f.phone;
    if (can("email")) b.email = f.email;
    if (can("address")) b.address = f.address;
    if (can("emergencyContact")) b.emergencyContact = { name: f.ecName, relation: f.ecRelation, phone: f.ecPhone };
    if (can("statutory")) b.statutory = { ...(f.pan ? { pan: f.pan } : {}), ...(f.aadhaar ? { aadhaar: f.aadhaar } : {}), ...(f.uan ? { uan: f.uan } : {}), ...(f.esicNumber ? { esicNumber: f.esicNumber } : {}) };
    if (can("bank")) b.bank = { ...(f.bankName ? { name: f.bankName } : {}), ...(f.ifsc ? { ifsc: f.ifsc } : {}), ...(f.account ? { account: f.account } : {}) };
    return b;
  };
  const save = async (submit) => {
    setBusy(true); setError(null);
    try {
      const d = unwrap(await api[submit ? "post" : "put"](submit ? "/hr/me/profile/submit" : "/hr/me/profile", body(), { silent: true }));
      setP(d); setSaved(!submit); setF((x) => ({ ...x, pan: "", aadhaar: "", account: "" }));
      if (submit) onSubmitted?.();
    } catch (x) { setError(errOf(x)); } finally { setBusy(false); }
  };
  const pending = ["DETAILS_PENDING", "RETURNED"].includes(p?.status);

  return (
    <div className="grid gap-4">
      {p?.status === "RETURNED" && <Banner tone="warn"><strong>HR sent your details back:</strong> {p.returnNote}</Banner>}
      {p?.status === "SUBMITTED" && <Banner tone="info">Your details are with HR for verification. They will tell you if anything needs correcting.</Banner>}
      {p?.status === "VERIFIED" && standalone && <Banner tone="ok">HR verified your details. You can update your phone, e-mail, address and emergency contact; for PAN or bank changes, ask HR.</Banner>}

      <section className="rounded-2xl border border-line surface p-6">
        <h2 className="mb-1 text-[15px] text-primary">Your job</h2>
        <p className="mb-4 text-[12px] text-tertiary">Set by HR. If something is wrong, tell HR.</p>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-3">
          {[["Employee code / User ID", e.code], ["Plant", e.plant?.code], ["Department", e.department?.name], ["Designation", e.designation], ["Joined", day(e.dateOfJoining)], ["Reports to", e.reportingManager?.name]].map(([k, v]) => (
            <div key={k}><dt className="text-[11px] uppercase tracking-[0.08em] text-tertiary">{k}</dt><dd className="font-medium text-primary">{v || "—"}</dd></div>
          ))}
        </dl>
      </section>

      <section className="rounded-2xl border border-line surface p-6">
        <h2 className="mb-4 text-[15px] text-primary">About you</h2>
        <div className="grid gap-x-4 sm:grid-cols-2">
          <In label="Full name (as on Aadhaar / PAN)" value={f.name} onChange={set("name")} disabled={!can("name")} />
          <In label="Gender"><select className="h-10 w-full rounded-lg border border-line-strong surface px-3 text-[13px] text-primary disabled:opacity-60" value={f.gender} onChange={set("gender")} disabled={!can("gender")}><option value="">Choose…</option><option value="MALE">Male</option><option value="FEMALE">Female</option><option value="OTHER">Other</option></select></In>
          <In label="Date of birth"><TextInput type="date" value={f.dateOfBirth} onChange={set("dateOfBirth")} disabled={!can("dateOfBirth")} /></In>
          <In label="Mobile number" value={f.phone} onChange={set("phone")} disabled={!can("phone")} />
          <In label="Personal e-mail" hint="Optional" value={f.email} onChange={set("email")} disabled={!can("email")} />
        </div>
        <In label="Current address" value={f.address} onChange={set("address")} disabled={!can("address")} />
        <div className="grid gap-x-4 sm:grid-cols-3">
          <In label="Emergency contact" value={f.ecName} onChange={set("ecName")} disabled={!can("emergencyContact")} />
          <In label="Relation" value={f.ecRelation} onChange={set("ecRelation")} disabled={!can("emergencyContact")} />
          <In label="Their phone" value={f.ecPhone} onChange={set("ecPhone")} disabled={!can("emergencyContact")} />
        </div>
      </section>

      <section className="rounded-2xl border border-line surface p-6">
        <h2 className="mb-1 text-[15px] text-primary">For payroll and statutory filings</h2>
        <p className="mb-4 text-[12px] text-tertiary">Stored securely: only the last four Aadhaar digits are kept, and the bank account number is encrypted. Optional now — HR may ask for them.</p>
        <div className="grid gap-x-4 sm:grid-cols-2">
          <In label={`PAN${e.statutory?.pan ? ` (now ${e.statutory.pan})` : ""}`}><TextInput value={f.pan} onChange={set("pan")} placeholder="ABCDE1234F" disabled={!can("statutory")} /></In>
          <In label={`Aadhaar${e.statutory?.aadhaarLast4 ? ` (now …${e.statutory.aadhaarLast4})` : ""}`} hint="Only the last 4 digits are kept"><TextInput value={f.aadhaar} onChange={set("aadhaar")} inputMode="numeric" disabled={!can("statutory")} /></In>
          <In label="UAN (PF), if you have one" value={f.uan} onChange={set("uan")} disabled={!can("statutory")} />
          <In label="ESIC number, if you have one" value={f.esicNumber} onChange={set("esicNumber")} disabled={!can("statutory")} />
          <In label="Bank" value={f.bankName} onChange={set("bankName")} disabled={!can("bank")} />
          <In label="IFSC" value={f.ifsc} onChange={set("ifsc")} disabled={!can("bank")} />
          <In label={`Account number${e.bank?.account ? ` (now ${e.bank.account})` : ""}`}><TextInput value={f.account} onChange={set("account")} inputMode="numeric" autoComplete="off" disabled={!can("bank")} /></In>
        </div>
      </section>

      {error && <Banner tone="risk">{error}</Banner>}
      {!locked && (
        <div className="flex flex-wrap items-center gap-3">
          {pending && <Button variant="primary" disabled={busy} onClick={() => save(true)}>{busy ? "Sending…" : "Send to HR"}</Button>}
          <Button variant={pending ? "secondary" : "primary"} disabled={busy} onClick={() => save(false)}>{busy ? "Saving…" : pending ? "Save and finish later" : "Save changes"}</Button>
          {saved && <span className="text-[12px] text-emer-700">Saved.</span>}
          {pending && p?.missing?.length > 0 && <span className="text-[12px] text-tertiary">Still needed to send: {p.missing.join(", ")}</span>}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ the gate itself ------------------------------ */

/** Shown instead of the app until the password is set and the details are sent. */
export function FirstSignIn({ step }) {
  const [done, setDone] = useState(false);
  if (step === "password") return <Frame step="password"><PasswordStep /></Frame>;
  if (done) {
    return (
      <Frame step="done">
        <div className="rounded-2xl border border-line surface p-6">
          <p className="mb-4 text-[13px] text-secondary">Thank you — HR will verify your details. You can start using the ERP now.</p>
          <Button variant="primary" onClick={() => window.location.assign("/")}>Continue</Button>
        </div>
      </Frame>
    );
  }
  return <Frame step="details"><MyDetailsForm onSubmitted={() => setDone(true)} /></Frame>;
}

/** /my-details — the same form later on (contact details after HR has verified). */
export default function MyDetailsPage() {
  /* Back to where they came from (My profile), else home. */
  const backTo = useLocation().state?.from === "/profile" ? "/profile" : "/";
  return (
    <div className="min-h-dvh surface-2 px-4 py-8 sm:py-12">
      <div className="mx-auto w-full max-w-[760px]">
        <Link to={backTo} className="mb-3 inline-flex items-center gap-1.5 text-[13px] text-secondary hover:text-iris-700"><ArrowLeft className="size-4" /> Back</Link>
        <h1 className="mb-5 text-[22px] text-primary">My details</h1>
        <MyDetailsForm standalone />
      </div>
    </div>
  );
}
