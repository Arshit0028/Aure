import brandMark from "../assets/nemr.webp";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import {
  ArrowRight,
  ShieldCheck,
  LockKeyhole,
  Mail,
  Activity,
  Boxes,
  Factory,
  CheckCircle2,
} from "lucide-react";

import { useAuth } from "../context/AuthContext.jsx";
import {
  Banner,
  Button,
  EASE,
  Eyebrow,
  Field,
  TextInput,
} from "../components/ui.jsx";
import { googleConfig, startGoogleSignIn, takeFromHash, GOOGLE_MESSAGES } from "../lib/googleSignIn.js";

/* Google's own "G", as its sign-in button guidelines ask. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" className="size-[18px]" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

const FLOWS = [
  {
    icon: Activity,
    name: "SALES & OPERATIONS",
    line1: "ENQUIRY → FOLLOW-UP → QUOTATION → APPROVAL",
    line2: "ORDER → PRODUCTION → QC → DISPATCH → INVOICE",
  },
  {
    icon: Boxes,
    name: "PROCUREMENT & INVENTORY",
    line1: "REQUISITION → RFQ → SUPPLIER COMPARISON → PO",
    line2: "GRN → INSPECTION → STOCK → BILL",
  },
  {
    icon: Factory,
    name: "ENGINEERING & PRODUCTION",
    line1: "DESIGN → DRAWING APPROVAL → BOM → COSTING",
    line2: "REVISION → REVIEW → FREEZE → WORK ORDER RELEASE",
  },
];

export default function Login() {
  const { signIn } = useAuth();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [google, setGoogle] = useState({ enabled: false, passwordLogin: false });
  const [googleLoaded, setGoogleLoaded] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);

  const loadConfig = (force = false) => {
    setGoogleLoaded(false);
    return googleConfig({ force }).then((c) => {
      setGoogle(c);
      setGoogleLoaded(true);
    });
  };

  /* Round 119: Google sign-in when the server has it, and why the last attempt did not finish. */
  useEffect(() => {
    let live = true;
    googleConfig().then((c) => {
      if (!live) return;
      setGoogle(c);
      setGoogleLoaded(true);
    });
    const code = takeFromHash("google");
    if (code) setError(GOOGLE_MESSAGES[code] || GOOGLE_MESSAGES.FAILED);
    return () => { live = false; };
  }, []);

  const googleOnly = Boolean(google.enabled && google.passwordLogin === false);
  const showPasswordForm = Boolean(googleLoaded && !google.failed && !googleOnly);

  const withGoogle = async () => {
    setGoogleBusy(true);
    setError(null);
    try {
      await startGoogleSignIn(showPasswordForm ? email : undefined);
    } catch (err) {
      setError(err?.message || GOOGLE_MESSAGES.FAILED);
      setGoogleBusy(false);
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!showPasswordForm) return;
    setBusy(true);
    setError(null);

    try {
      await signIn(email, password);
    } catch (err) {
      setError(
        err?.message ||
          "That e-mail / User ID and password didn't match. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="relative grid min-h-dvh overflow-hidden bg-[#f5f7fb] lg:grid-cols-[1.12fr_0.88fr]">
      {/* LEFT PANEL */}
      <aside className="relative hidden min-h-dvh flex-col justify-between overflow-hidden bg-[#0b1220] px-10 py-9 text-white lg:flex xl:px-16 xl:py-12">
        {/* Background effects */}
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_15%_10%,rgba(79,70,229,0.25),transparent_42%),radial-gradient(ellipse_at_85%_85%,rgba(14,165,233,0.14),transparent_38%)]" />

        <div className="pointer-events-none absolute inset-0 opacity-[0.12] [background-image:linear-gradient(rgba(255,255,255,0.12)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.12)_1px,transparent_1px)] [background-size:48px_48px]" />

        <div className="pointer-events-none absolute -right-40 top-1/4 size-[440px] rounded-full border border-white/[0.06]" />
        <div className="pointer-events-none absolute -right-24 top-[30%] size-[310px] rounded-full border border-white/[0.07]" />

        {/* Brand */}
        <motion.div
          initial={{ opacity: 0, y: -12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
          className="relative z-10 flex items-center gap-4"
        >
          <div className="flex size-[58px] items-center justify-center overflow-hidden rounded-2xl border border-white/15 bg-white/10 shadow-xl">
            <img
              src={brandMark} width="192" height="192"
              alt="NEMR"
              className="size-full object-cover"
            />
          </div>

          <div>
            <div className="font-display text-xl font-extrabold tracking-tight">
              NEMR <span className="text-indigo-400">ERP</span>
            </div>
            <div className="mt-1 font-mono text-[10px] tracking-[0.22em] text-white/45">
              ENTERPRISE RESOURCE PLATFORM
            </div>
          </div>
        </motion.div>

        {/* Main content */}
        <div className="relative z-10 my-12 max-w-[780px]">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.55, ease: EASE }}
          >
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-indigo-400/25 bg-indigo-400/10 px-3.5 py-2">
              <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
              <span className="font-mono text-[10px] tracking-[0.16em] text-indigo-200">
                ONE CONNECTED BUSINESS ECOSYSTEM
              </span>
            </div>

            <h1 className="max-w-[700px] font-display text-[clamp(2.7rem,4.5vw,4.5rem)] font-extrabold leading-[1.04] tracking-[-0.055em]">
              One Platform.
              <br />
              Every Process.
              <br />
              <span className="bg-gradient-to-r from-indigo-300 via-blue-300 to-cyan-300 bg-clip-text text-transparent">
                Complete Control.
              </span>
            </h1>

            {/* <p className="mt-6 max-w-[520px] text-[14px] leading-7 text-slate-400">
              From the first enquiry to final dispatch. Manage engineering,
              procurement, production, inventory and finance through one
              intelligent enterprise platform.
            </p> */}
          </motion.div>

          {/* Workflow cards */}
          <div className="mt-11 space-y-3">
            {FLOWS.map((flow, i) => {
              const Icon = flow.icon;

              return (
                <motion.div
                  key={flow.name}
                  initial={{ opacity: 0, x: -18 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{
                    delay: 0.25 + i * 0.13,
                    duration: 0.45,
                    ease: EASE,
                  }}
                  className="group rounded-xl border border-white/[0.09] bg-white/[0.045] p-4 backdrop-blur-md transition-all duration-300 hover:border-indigo-400/30 hover:bg-white/[0.075]"
                >
                  <div className="mb-2.5 flex items-center gap-2.5">
                    <div className="flex size-7 items-center justify-center rounded-lg bg-indigo-400/15 text-indigo-300">
                      <Icon className="size-3.5" />
                    </div>

                    <span className="font-mono text-[9px] font-bold tracking-[0.18em] text-indigo-200/80">
                      {flow.name}
                    </span>
                  </div>

                  <div className="space-y-1.5 overflow-x-auto">
                    <p className="whitespace-nowrap font-mono text-[10px] tracking-wide text-white/75 xl:text-[11px]">
                      {flow.line1}
                    </p>
                    <p className="whitespace-nowrap font-mono text-[10px] tracking-wide text-white/45 xl:text-[11px]">
                      {flow.line2}
                    </p>
                  </div>
                </motion.div>
              );
            })}
          </div>
        </div>

        {/* Bottom branding */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.8 }}
          className="relative z-10 flex flex-wrap items-end justify-between gap-4 border-t border-white/10 pt-6"
        >
          <div>
            <p className="text-[13px] font-medium text-white/85">
              Every movement. Every decision. One ledger.
            </p>
            <p className="mt-1.5 font-mono text-[10px] text-white/40">
              MATERIAL · MONEY · APPROVAL
            </p>
          </div>

          <span className="font-mono text-[10px] text-white/30">
            NEMR INDUSTRIES
          </span>
        </motion.div>
      </aside>

      {/* RIGHT PANEL */}
      <section className="relative flex min-h-dvh items-center justify-center overflow-hidden px-5 py-10 sm:px-10">
        {/* Mobile background */}
        <div className="pointer-events-none absolute inset-0 lg:hidden">
          <div className="absolute -right-32 -top-32 size-80 rounded-full bg-indigo-200/40 blur-[90px]" />
          <div className="absolute -bottom-32 -left-32 size-80 rounded-full bg-blue-200/40 blur-[90px]" />
        </div>

        <div className="relative z-10 w-full max-w-[410px]">
          {/* Mobile logo */}
          <div className="mb-9 flex items-center justify-center gap-3 lg:hidden">
            <img
              src={brandMark} width="192" height="192"
              alt="NEMR ERP"
              className="size-12 rounded-xl object-cover shadow-md"
            />
            <div>
              <p className="font-display text-lg font-extrabold text-[#111827]">
                NEMR ERP
              </p>
              <p className="font-mono text-[9px] tracking-[0.15em] text-slate-500">
                ENTERPRISE RESOURCE PLATFORM
              </p>
            </div>
          </div>

          {/* Login card */}
          <motion.div
            initial={{ opacity: 0, y: 22 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.55, ease: EASE }}
            className="rounded-[28px] border border-slate-200/80 bg-white/95 p-7 shadow-[0_25px_80px_-25px_rgba(15,23,42,0.18)] backdrop-blur-xl sm:p-9"
          >
            {/* Login header */}
            <div className="mb-8">
              <div className="mb-5 flex size-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                <LockKeyhole className="size-5" />
              </div>

              <Eyebrow>SECURE ACCESS</Eyebrow>

              <h2 className="mt-3 font-display text-[29px] font-extrabold tracking-tight text-[#111827]">
                Welcome back.
              </h2>

              <p className="mt-2 text-[13px] leading-6 text-slate-500">
                {googleOnly
                  ? "Sign in to the private NEMR Group workspace using your verified Google Workspace email. Manual login IDs and passwords are disabled."
                  : "Sign in to the private NEMR Group employee workspace. Google sign-in opens the official Google website."}
              </p>
            </div>

            {!googleLoaded && (
              <div className="space-y-3 py-4" role="status" aria-label="Loading sign-in options">
                <div className="h-12 w-full animate-pulse rounded-xl bg-slate-100" />
                <div className="mx-auto h-3 w-44 animate-pulse rounded bg-slate-100" />
              </div>
            )}

            {googleLoaded && google.failed && (
              <div className="space-y-4">
                <Banner tone="risk">
                  Could not reach the NEMR sign-in service. Check your connection and try again.
                </Banner>
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  onClick={() => loadConfig(true)}
                  className="h-12 w-full justify-center rounded-xl !bg-[#292e83] hover:!bg-[#202568]"
                >
                  Retry connection
                </Button>
              </div>
            )}

            {/* Sign in with verified Google Workspace account (rounds 119, 121) */}
            {googleLoaded && google.enabled && (
              <div className={showPasswordForm ? "mb-6" : "space-y-4"}>
                {!showPasswordForm && error && (
                  <motion.div
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22, ease: EASE }}
                  >
                    <Banner tone="risk">{error}</Banner>
                  </motion.div>
                )}

                <motion.button
                  type="button"
                  whileTap={{ scale: 0.985 }}
                  onClick={withGoogle}
                  disabled={googleBusy}
                  className={`flex h-12 w-full items-center justify-center gap-3 rounded-xl text-[14px] font-semibold transition-all disabled:opacity-60 ${
                    googleOnly
                      ? "border border-slate-300/90 bg-white text-slate-800 shadow-[0_6px_20px_-8px_rgba(15,23,42,0.22)] hover:border-indigo-300 hover:bg-slate-50/90"
                      : "border border-slate-300 bg-white text-slate-700 shadow-sm hover:bg-slate-50"
                  }`}
                >
                  <GoogleMark />
                  {googleBusy ? "Opening Google…" : "Sign in with Google"}
                </motion.button>

                {googleOnly && (
                  <div className="rounded-2xl border border-emerald-200/70 bg-emerald-50/60 p-3.5 text-[12px] leading-5 text-slate-600">
                    <div className="flex items-center gap-2 font-semibold text-emerald-900">
                      <CheckCircle2 className="size-4 shrink-0 text-emerald-600" />
                      Verified work emails only
                    </div>
                    <p className="mt-1 text-slate-600">
                      Only active accounts verified by an administrator in{" "}
                      <span className="font-medium text-slate-800">Setup › Mail</span>{" "}
                      can sign in.
                    </p>
                    {google.domains?.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {google.domains.map((d) => (
                          <span
                            key={d}
                            className="inline-flex items-center rounded-full border border-emerald-200 bg-white px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-emerald-800"
                          >
                            @{d}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {!googleOnly && google.domains?.length > 0 && (
                  <p className="mt-2 text-center text-[11.5px] text-slate-500">
                    Use your work account ({google.domains.map((d) => `@${d}`).join(", ")})
                  </p>
                )}

                {showPasswordForm && (
                  <div className="mt-5 flex items-center gap-3 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-slate-400">
                    <span className="h-px flex-1 bg-slate-200" /> or with a password <span className="h-px flex-1 bg-slate-200" />
                  </div>
                )}
              </div>
            )}

            {/* Login form — only rendered when password login is enabled on the server */}
            {showPasswordForm && (
              <form onSubmit={submit} className="space-y-1">
                <Field label="Work e-mail or User ID">
                  <div className="relative">
                    <Mail className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />

                    <div className="[&_input]:!pl-11 [&_input]:!h-12 [&_input]:!rounded-xl [&_input]:!border-slate-200 [&_input]:!bg-slate-50/70 [&_input]:focus:!border-indigo-400">
                      <TextInput
                        type="text"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        autoComplete="username"
                        required
                      />
                    </div>
                  </div>
                </Field>

                <Field label="ERP password">
                  <div className="[&_input]:!h-12 [&_input]:!rounded-xl [&_input]:!border-slate-200 [&_input]:!bg-slate-50/70 [&_input]:focus:!border-indigo-400">
                    <TextInput
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete="current-password"
                      required
                    />
                  </div>
                </Field>

                {error && (
                  <motion.div
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22, ease: EASE }}
                    className="mb-4 pt-2"
                  >
                    <Banner tone="risk">{error}</Banner>
                  </motion.div>
                )}

                <div className="pt-4">
                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    disabled={busy}
                    className="group h-12 w-full justify-center rounded-xl !bg-[#292e83] shadow-lg shadow-indigo-900/15 transition-all hover:!bg-[#202568] hover:shadow-indigo-900/25"
                  >
                    {busy ? (
                      "Signing in…"
                    ) : (
                      <>
                        Sign in to workspace
                        <ArrowRight className="ml-2 size-4 transition-transform group-hover:translate-x-1" />
                      </>
                    )}
                  </Button>
                </div>
              </form>
            )}

            {/* Security footer */}
            <div className="mt-7 flex items-center justify-center gap-2 border-t border-slate-100 pt-5 text-[11px] text-slate-400">
              <ShieldCheck className="size-4 text-emerald-500" />
              {googleOnly ? "Google Workspace SSO · Verified emails only" : "Secure, role-based enterprise access"}
            </div>
          </motion.div>

          {/* Document verification */}
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.4 }}
          >
            <Link
              to="/verify"
              className="mt-6 flex items-center justify-center gap-2 text-[12px] font-medium text-slate-500 transition-colors hover:text-indigo-700"
            >
              <ShieldCheck className="size-4" />
              Received a document from us? Verify it
              <ArrowRight className="size-3" />
            </Link>
          </motion.div>

          <p className="mt-8 text-center font-mono text-[9px] tracking-[0.16em] text-slate-400">
            POWERED BY NEMR INDUSTRIES PRIVATE LIMITED
          </p>
        </div>
      </section>
    </main>
  );
}
