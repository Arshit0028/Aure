import { useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { FileUp, ShieldAlert, ShieldCheck } from "lucide-react";
import { Banner, Button, EASE, Eyebrow, Field, TextInput } from "../components/ui.jsx";

/**
 * Verify document — public, no sign-in. Anyone holding a PDF the ERP issued (a supplier with a
 * PO, a customer with a quotation or invoice) can check it is exactly what was issued.
 *
 * Every issued PDF is locked against editing and registered by its SHA-256 (backend
 * services/pdf/protect.js). The file is compared with that register on the server; nothing in it
 * is opened. A copy that matches is the original. Anything else was changed or re-made after it
 * was issued — that answer puts the company's logo watermark in front of the document details,
 * the way an altered copy should read.
 */
const API = import.meta.env.VITE_API_BASE_URL || "/api";
const LOGO = `${API}/settings/company/assets/LOGO`;
const MAX = 25 * 1024 * 1024;
const CHANNEL = { DOWNLOAD: "Downloaded from the ERP", EMAIL: "Sent by e-mail", PACKAGE: "Quotation package" };
const day = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const cleanId = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10).replace(/^(.{5})(.)/, "$1-$2");

function Logo({ className }) {
  const [src, setSrc] = useState(LOGO);
  return <img src={src} alt="" onError={() => setSrc("./nemr.jpg")} className={className} />;
}

function Facts({ rows }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13px]">
      {rows.filter(([, v]) => v != null && v !== "").map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-tertiary">{k}</dt>
          <dd className="min-w-0 break-words font-semibold text-primary">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Genuine({ r }) {
  return (
    <div className="relative overflow-hidden rounded-2xl border border-emer-200 bg-emer-50 p-5">
      <Logo className="pointer-events-none absolute -right-6 top-1/2 w-44 -translate-y-1/2 opacity-[0.07]" />
      <div className="relative">
        <div className="flex items-center gap-2 text-emer-700">
          <ShieldCheck className="size-5" />
          <span className="font-display text-[15px] font-bold">Genuine — this is the original</span>
        </div>
        <p className="mb-4 mt-1 text-[13px] text-secondary">
          Byte for byte the file {r.company || "the company"} issued. Nothing in it has been changed.
        </p>
        <Facts rows={[["Document", r.document], ["Number", r.number], ["Issued on", day(r.issuedOn)], ["Issued as", CHANNEL[r.channel] || r.channel], ["Pages", r.pages], ["Verify ID", r.issueId]]} />
      </div>
    </div>
  );
}

function NotGenuine({ r }) {
  const c = r.claimed;
  return (
    <div className="relative overflow-hidden rounded-2xl border-2 border-rose-400 bg-rose-50 p-5" data-testid="not-genuine">
      <div className="relative">
        <div className="flex items-center gap-2 text-rose-700">
          <ShieldAlert className="size-5" />
          <span className="font-display text-[15px] font-bold">
            {r.reason === "CHANGED" ? "Not genuine — changed after it was issued" : "Not genuine — not a document we issued"}
          </span>
        </div>
        <p className="mb-4 mt-1 text-[13px] text-secondary">
          {r.reason === "CHANGED"
            ? `This copy carries the Verify ID of a real document, but its contents are not what ${r.company || "the company"} issued: it was edited, re-saved or re-made with another program. Do not rely on it — ask the sender for the original.`
            : `This file does not match any document ${r.company || "the company"} issued. It may have been edited or re-saved by another program, or it never came from the ERP. If its footer shows a Verify ID, enter it above to see which document it claims to be.`}
        </p>
        {c && <Facts rows={[["Claims to be", c.document], ["Number", c.number], ["Original issued on", day(c.issuedOn)], ["Verify ID", c.issueId]]} />}
      </div>
      {/* The watermark comes to the front on an altered copy. */}
      <div className="pointer-events-none absolute inset-0 grid place-items-center">
        <Logo className="w-[min(70%,15rem)] opacity-30 mix-blend-multiply" />
      </div>
      <div className="pointer-events-none absolute inset-0 grid place-items-center">
        <span className="-rotate-12 rounded-md border-[3px] border-rose-600/70 px-3 py-1 font-display text-[clamp(1.1rem,5vw,1.6rem)] font-extrabold tracking-[0.18em] text-rose-600/70">
          NOT GENUINE
        </span>
      </div>
    </div>
  );
}

export default function VerifyDocument() {
  const input = useRef(null);
  const [file, setFile] = useState(null);
  const [issueId, setIssueId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [over, setOver] = useState(false);

  const pick = (f) => {
    setResult(null);
    setError(null);
    if (!f) return setFile(null);
    if (f.size > MAX) { setFile(null); return setError("That file is larger than 25 MB."); }
    setFile(f);
  };

  const check = async (e) => {
    e.preventDefault();
    if (!file) return setError("Choose the PDF to check.");
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const fd = new FormData();
      fd.append("file", file, file.name);
      if (issueId.trim()) fd.append("issueId", issueId.trim());
      const res = await fetch(`${API}/document-verify`, { method: "POST", body: fd });
      let body = null;
      try { body = await res.json(); } catch { /* a gateway page is not JSON */ }
      if (!res.ok) throw new Error(body?.error?.message || "The check could not be completed. Try again in a minute.");
      setResult(body.data);
    } catch (err) {
      setError(err.message || "The check could not be completed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-dvh px-4 py-8 sm:py-14">
      <motion.main
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.42, ease: EASE }}
        className="mx-auto w-[min(34rem,100%)]"
      >
        <div className="mb-5 flex items-center gap-3">
          <Logo className="size-11 rounded-xl border border-line bg-white object-contain p-1" />
          <div>
            <Eyebrow>Aure ERP</Eyebrow>
            <h1 className="text-[20px] text-primary">Verify a document</h1>
          </div>
        </div>

        <div className="rounded-3xl border border-line surface p-5 shadow-lg sm:p-7">
          <p className="mb-5 text-[13px] text-secondary">
            Purchase orders, quotations, invoices and other documents issued by the ERP are locked against editing and
            carry a <strong className="text-primary">Verify ID</strong> in their footer. Choose the PDF you received to
            check it is exactly the one that was issued. The file is only compared, never kept.
          </p>

          <form onSubmit={check}>
            <label
              onDragOver={(e) => { e.preventDefault(); setOver(true); }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files?.[0]); }}
              className={`mb-4 flex cursor-pointer flex-col items-center gap-1.5 rounded-2xl border-2 border-dashed px-4 py-7 text-center transition-colors ${over ? "border-iris-500 bg-iris-50" : "border-line-strong hover:border-iris-300 hover:bg-iris-50/50"}`}
            >
              <FileUp className="size-6 text-iris-600" />
              <span className="max-w-full truncate text-[13px] font-semibold text-primary">{file ? file.name : "Choose or drop the PDF"}</span>
              <span className="text-[11.5px] text-tertiary">{file ? `${(file.size / 1024).toFixed(0)} KB` : "PDF, up to 25 MB"}</span>
              <input ref={input} type="file" accept="application/pdf,.pdf" className="sr-only" onChange={(e) => pick(e.target.files?.[0])} data-testid="verify-file" />
            </label>

            <Field label="Verify ID (optional)" hint="From the footer line, e.g. 7KQ2M-X9PAD. It names the document an altered copy claims to be.">
              <TextInput value={issueId} onChange={(e) => setIssueId(cleanId(e.target.value))} placeholder="XXXXX-XXXXX" autoComplete="off" inputMode="text" className="font-mono uppercase" />
            </Field>

            {error && <div className="mb-3.5"><Banner tone="risk">{error}</Banner></div>}

            <Button type="submit" variant="primary" size="lg" disabled={busy || !file} className="w-full">
              {busy ? "Checking…" : "Check document"}
            </Button>
          </form>

          <AnimatePresence mode="wait">
            {result && (
              <motion.div
                key={`${result.genuine}-${result.issueId || result.reason}`}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.26, ease: EASE }}
                className="mt-5"
                aria-live="polite"
              >
                {result.genuine ? <Genuine r={result} /> : <NotGenuine r={result} />}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <p className="mt-4 text-center text-[11.5px] text-tertiary">
          A printed copy cannot be checked here — ask the sender for the PDF.
        </p>
      </motion.main>
    </div>
  );
}
