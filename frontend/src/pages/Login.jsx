import { useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import { ArrowRight, ShieldCheck } from "lucide-react";
import { useAuth } from "../context/AuthContext.jsx";
import {
  Banner,
  Button,
  EASE,
  Eyebrow,
  Field,
  TextInput,
} from "../components/ui.jsx";

/* The pipelines are the product. They tell a new operator what this system
   does before they have an account to log into. */
const FLOWS = [
  "ENQUIRY → QUOTE → ORDER → WORK ORDER → QC → DISPATCH",
  "REQUISITION → RFQ → PO → GRN → INSPECTION → STOCK → BILL",
  "DESIGN REVISION → REVIEW → FREEZE → WORK ORDER RELEASE",
];

/* The seeded demo accounts and their shared password are shown — and the form pre-filled — only in
   local development, or where VITE_SHOW_DEMO_LOGINS=on. A live login page never prints a password:
   the condition is a build-time constant, so a production build drops the list and the password. */
const SHOW_DEMO = import.meta.env.DEV || import.meta.env.VITE_SHOW_DEMO_LOGINS === "on";
const DEMO_PASSWORD = "Admin@12345";

const DEMO = [
  ["admin@factory.local", "Everything"],
  ["management@factory.local", "Approver"],
  ["planner@factory.local", "Production"],
  ["store@factory.local", "Stores"],
  ["accounts@factory.local", "Finance"],
];

export default function Login() {
  const { signIn } = useAuth();
  const [email, setEmail] = useState(SHOW_DEMO ? "admin@factory.local" : "");
  const [password, setPassword] = useState(SHOW_DEMO ? DEMO_PASSWORD : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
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
    <div className="grid min-h-dvh lg:grid-cols-[1.05fr_0.95fr]">
      {/* ---- Left: gradient rail, aurora wash, drafting grid ---- */}
      <aside className="relative hidden flex-col justify-between overflow-hidden bg-rail p-12 lg:flex">
        <div className="absolute -inset-[20%] bg-aurora blur-[6px]" />
        <div className="absolute inset-0 bg-drafting" />

        <div className="relative flex items-center gap-3">
          <img
            src="./nemr.jpg"
            alt="NEMR ERP logo"
            className="size-50 rounded-[40px] object-cover shadow-iris"
          />
          <div>
            <div className="font-display text-[15px] font-bold text-white">
              NEMR ERP
            </div>
            <div className="font-mono text-[10px] tracking-wide text-white/55">
              Empowering the nation
            </div>
          </div>
        </div>

        <div className="relative">
          <motion.h1
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, ease: EASE }}
            className="max-w-[14ch] font-display text-[clamp(2rem,3.6vw,3.125rem)] font-extrabold leading-[1.02] tracking-[-0.035em] text-white"
          >
            Every movement of material, money and approval, on one ledger.
          </motion.h1>

          <div className="mt-7 space-y-1.5 font-mono text-[11.5px] leading-relaxed tracking-wide text-white/66">
            {FLOWS.map((line, i) => (
              <motion.div
                key={line}
                initial={{ opacity: 0, x: -8 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{
                  delay: 0.25 + i * 0.12,
                  duration: 0.4,
                  ease: EASE,
                }}
              >
                {line}
              </motion.div>
            ))}
          </div>
        </div>

        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.7, duration: 0.4 }}
          className="relative font-mono text-[11.5px] text-white/55"
        >
          Approvals are enforced on the server, not in the browser.
        </motion.p>
      </aside>

      {/* ---- Right: the form ---- */}
      <section className="grid place-items-center p-6 sm:p-8">
        <div className="flex w-[min(25rem,100%)] flex-col items-center">
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.42, ease: EASE }}
          className="w-[min(25rem,100%)] rounded-3xl border border-line surface p-8 shadow-lg"
        >
          <Eyebrow>Sign in</Eyebrow>
          <h1 className="mb-1.5 mt-2 text-[22px] text-primary">Welcome back</h1>
          <p className="mb-6 text-[13px] text-secondary">
            Use your plant account. Your role decides what you can see.
          </p>

          <form onSubmit={submit}>
            <Field label="Work e-mail or User ID">
              <TextInput
                type="text"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
              />
            </Field>

            <Field label="Password">
              <TextInput
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </Field>

            {error && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22, ease: EASE }}
                className="mb-3.5"
              >
                <Banner tone="risk">{error}</Banner>
              </motion.div>
            )}

            <Button
              type="submit"
              variant="primary"
              size="lg"
              disabled={busy}
              className="w-full"
            >
              {busy ? (
                "Signing in…"
              ) : (
                <>
                  Sign in <ArrowRight className="size-4" />
                </>
              )}
            </Button>
          </form>

          {SHOW_DEMO && (<>
          <hr className="my-5 border-line" />

          <Eyebrow className="mb-1">Seeded accounts</Eyebrow>
          <div className="flex flex-col">
            {DEMO.map(([mail, role]) => (
              <button
                key={mail}
                type="button"
                onClick={() => {
                  setEmail(mail);
                  setPassword(DEMO_PASSWORD);
                }}
                className="group flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-iris-50"
              >
                <span className="font-mono text-[11.5px] text-secondary group-hover:text-iris-700">
                  {mail}
                </span>
                <span className="text-[10px] font-bold uppercase tracking-[0.1em] text-tertiary">
                  {role}
                </span>
              </button>
            ))}
          </div>
          <p className="mt-2.5 px-2 text-[11.5px] text-tertiary">
            Seed password: <span className="font-mono">{DEMO_PASSWORD}</span>
          </p>
          </>)}
        </motion.div>
        <Link
          to="/verify"
          className="mt-4 inline-flex items-center gap-1.5 text-[12px] font-medium text-secondary transition-colors hover:text-iris-700"
        >
          <ShieldCheck className="size-3.5" /> Received a document from us? Verify it
        </Link>
        </div>
      </section>
    </div>
  );
}
