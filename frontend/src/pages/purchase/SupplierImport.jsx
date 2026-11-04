import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Check, CheckCircle2, CircleAlert, Download, FileSpreadsheet, Info, Pencil, Search, TriangleAlert, Upload, X } from "lucide-react";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, EmptyState } from "../../components/primitives.jsx";
import "../../styles/supplierImport.css";

/**
 * Purchase › Suppliers › Import from Excel.
 *
 * Upload → Review → Done. Nothing is saved until the person confirms on the review step, and
 * the review shows, for every row, what will happen (new supplier, blanks filled on one already
 * in the ERP, already up to date, not imported) and why — the corrections made (GSTIN typo,
 * PAN read from the GSTIN …), the warnings, and what stops a row. The old system's export is
 * read as it is; the server does the reading (services/supplierIngest.js), so the preview is
 * exactly what the import will do.
 */

const ACTIONS = {
  NEW: { label: "New", tone: "new" },
  UPDATE: { label: "Fill blanks", tone: "update" },
  UNCHANGED: { label: "Up to date", tone: "same" },
  ERROR: { label: "Not imported", tone: "error" },
  SKIP: { label: "Skipped", tone: "skip" },
};
const FIELD = {
  name: "name", code: "code", gstin: "GSTIN", pan: "PAN", state: "state", stateCode: "state code", contactPerson: "contact", phone: "phone",
  alternatePhone: "alternate phone", email: "e-mail", billingAddress: "address", city: "city", pincode: "PIN", msmeCategory: "MSME",
  udyamNumber: "Udyam no.", tdsSection: "TDS", paymentTerms: "payment terms", paymentTermDays: "payment days", advancePercent: "advance %",
  deliveryLeadTime: "delivery time", buyerName: "buyer", notes: "notes", bankAccountNumber: "bank account", bankIfsc: "IFSC", bankName: "bank",
};
const fmtSize = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const masked = (a) => (a ? `•• ${String(a).slice(-4)}` : "");
const errText = (e) => e?.response?.data?.error?.message || e?.response?.data?.message || e?.message || "That did not work.";
const newKey = () => (globalThis.crypto?.randomUUID?.() || `si-${Date.now()}-${Math.random().toString(36).slice(2)}`);

export default function SupplierImport() {
  const { can } = useAuth();
  const toast = useToast();
  const fileRef = useRef(null);
  const [file, setFile] = useState(null);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [show, setShow] = useState("all");
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(100);
  const key = useRef(newKey());

  const allowed = can("purchase.create");
  const step = result ? 3 : preview ? 2 : 1;

  const pick = (f) => {
    if (!f) return;
    if (!/\.(xlsx|xlsm|xls|csv)$/i.test(f.name)) { toast.error(`"${f.name}" is not a spreadsheet — choose an .xlsx, .xls or .csv file.`); return; }
    setFile(f); setPreview(null); setResult(null); setShow("all"); setQ(""); key.current = newKey();
  };

  const send = async (url, headers = {}) => {
    const form = new FormData();
    form.append("file", file);
    if (preview?.sheet) form.append("sheet", preview.sheet);
    const res = await api.post(url, form, { headers: { "Content-Type": "multipart/form-data", ...headers } });
    return res.data?.data;
  };

  const check = async () => {
    if (!file || busy) return;
    setBusy(true);
    try {
      const data = await send("/masters/suppliers/import/preview");
      setPreview(data);
      setShow(data.counts.error ? "error" : "all");
    } catch (e) { toast.error(errText(e)); } finally { setBusy(false); }
  };

  const commit = async () => {
    if (!preview || busy) return;
    setBusy(true);
    try {
      const data = await send("/masters/suppliers/import", { "Idempotency-Key": key.current });
      setResult(data);
      toast.success(`${data.counts.created} supplier(s) created, ${data.counts.updated} updated`);
    } catch (e) { toast.error(errText(e)); } finally { setBusy(false); }
  };

  const template = async () => {
    try {
      const res = await api.get("/masters/suppliers/import/template", { responseType: "blob" });
      download(res.data, "supplier-import-template.xlsx");
    } catch (e) { toast.error(errText(e)); }
  };

  const rows = preview?.rows || [];
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows.filter((r) => {
      if (show === "warn" ? !r.problems.some((p) => p.level === "warning") : show !== "all" && r.action !== show.toUpperCase()) return false;
      if (!needle) return true;
      return [r.data.name, r.data.code, r.data.gstin, r.data.city, r.match?.code].some((v) => String(v || "").toLowerCase().includes(needle));
    });
  }, [rows, show, q]);
  const c = preview?.counts;
  const willImport = c ? c.new + c.update : 0;

  const problemRows = () => {
    const bad = rows.filter((r) => r.action === "ERROR" || r.problems.some((p) => p.level === "warning"));
    const csv = [["Row", "Supplier", "Code", "GSTIN", "What happens", "Problems"], ...bad.map((r) => [r.row, r.data.name, r.data.code, r.data.gstin, ACTIONS[r.action]?.label, r.problems.filter((p) => ["error", "warning"].includes(p.level)).map((p) => p.message).join(" | ")])]
      .map((line) => line.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
    download(new Blob([`﻿${csv}`], { type: "text/csv;charset=utf-8" }), `supplier-import-problems-${new Date().toISOString().slice(0, 10)}.csv`);
  };

  if (!allowed) {
    return (
      <>
        <PageHeader eyebrow="Purchase" title="Import suppliers" />
        <EmptyState title="Not available" body="Importing suppliers needs purchase.create. Ask an administrator if you should have it." action={<Link className="btn" to="/purchase/suppliers">Back to suppliers</Link>} />
      </>
    );
  }

  return (
    <div className="si">
      <Link to="/purchase/suppliers" className="si-back muted"><ArrowLeft size={14} /> Suppliers</Link>
      <PageHeader
        eyebrow="Purchase"
        title="Import suppliers"
        subtitle="Upload the supplier list from Excel — the old system's export works as it is. You review every row before anything is saved."
        actions={<button className="btn" onClick={template}><Download size={15} /> Template</button>}
      />

      <ol className="si-steps" aria-label="Import steps">
        {["Upload file", "Review", "Done"].map((label, i) => (
          <li key={label} className={`si-step${step === i + 1 ? " is-on" : ""}${step > i + 1 ? " is-done" : ""}`} aria-current={step === i + 1 ? "step" : undefined}>
            <span className="si-step__dot">{step > i + 1 ? <Check size={13} /> : i + 1}</span>
            <span>{label}</span>
          </li>
        ))}
      </ol>

      {step === 1 && (
        <div className="si-upload">
          <Panel title="Choose the supplier list">
            <div
              className={`si-drop${drag ? " is-drag" : ""}${file ? " has-file" : ""}`}
              onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => { e.preventDefault(); setDrag(false); pick(e.dataTransfer.files?.[0]); }}
              onClick={() => fileRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileRef.current?.click(); } }}
              aria-label="Choose the supplier spreadsheet"
            >
              <input ref={fileRef} type="file" accept=".xlsx,.xlsm,.xls,.csv" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
              <span className="si-drop__icon">{file ? <FileSpreadsheet size={26} /> : <Upload size={26} />}</span>
              {file ? (
                <span className="si-drop__text">
                  <strong>{file.name}</strong>
                  <span className="muted">{fmtSize(file.size)} · click to choose another file</span>
                </span>
              ) : (
                <span className="si-drop__text">
                  <strong>Drop the Excel file here, or browse</strong>
                  <span className="muted">.xlsx, .xls or .csv</span>
                </span>
              )}
            </div>
            <div className="si-upload__actions">
              <button className="btn btn-signal" onClick={check} disabled={!file || busy}>{busy ? "Checking…" : "Check the file"}</button>
              {file && <button className="btn btn--ghost" onClick={() => setFile(null)} disabled={busy}><X size={14} /> Remove</button>}
            </div>
          </Panel>

          <aside className="si-help">
            <h3>What happens</h3>
            <ul>
              <li><CheckCircle2 size={15} /> <span><b>Nothing is saved yet.</b> The next step shows every row and what will happen to it.</span></li>
              <li><CheckCircle2 size={15} /> <span><b>Your sheet as it is:</b> Slabname, Name, GSTNo, Supplier Code, ContactPerson, ContactNumber, EmailID, SupplierType, AddressLine1–3, PanNo, PaymentTerm, AddedBy, Bank Account, IFS Code — or the <button className="si-link" onClick={template}>template</button>.</span></li>
              <li><CheckCircle2 size={15} /> <span><b>No duplicates:</b> suppliers already here are matched on GSTIN (then code); only their blank fields are filled — nothing is overwritten.</span></li>
              <li><CheckCircle2 size={15} /> <span><b>Checked:</b> GSTIN (with its check digit), PAN, IFSC, phone and e-mail. Obvious typos are corrected and shown to you; placeholders like ***** or ABC are left out.</span></li>
            </ul>
          </aside>
        </div>
      )}

      {step === 2 && (
        <>
          <div className="si-file">
            <FileSpreadsheet size={18} aria-hidden="true" />
            <div className="si-file__name">
              <strong>{file?.name}</strong>
              <span className="muted">Sheet "{preview.sheet}" · {preview.format} · {c.rows} rows · header on row {preview.headerRow}</span>
            </div>
            <button className="btn btn--ghost btn--sm" onClick={() => { setPreview(null); }} disabled={busy}>Choose another file</button>
          </div>

          <div className="si-kpis" role="tablist" aria-label="Rows to show">
            {[
              ["all", "All rows", c.rows, "all"],
              ["new", "New suppliers", c.new, "new"],
              ["update", "Fill blanks", c.update, "update"],
              ["unchanged", "Already up to date", c.unchanged, "same"],
              ["warn", "With warnings", c.warnings, "warn"],
              ["error", "Not imported", c.error, "error"],
              ...(c.skip ? [["skip", "Skipped", c.skip, "skip"]] : []),
            ].map(([k, label, n, tone]) => (
              <button key={k} role="tab" aria-selected={show === k} className={`si-kpi si-kpi--${tone}${show === k ? " is-on" : ""}`} onClick={() => { setShow(k); setLimit(100); }}>
                <span className="si-kpi__n">{n}</span>
                <span className="si-kpi__label">{label}</span>
              </button>
            ))}
          </div>

          <details className="si-cols">
            <summary>{Object.keys(preview.columns).length} columns read{preview.unknownColumns?.length ? ` · ${preview.unknownColumns.length} not used` : ""}</summary>
            <div className="si-cols__list">
              {Object.entries(preview.columns).map(([f, h]) => <span key={f} className="si-col"><span className="muted">{h}</span> → {FIELD[f] || f}</span>)}
              {(preview.unknownColumns || []).map((h) => <span key={h} className="si-col si-col--unused">{h} — not used</span>)}
            </div>
          </details>

          <Panel padded={false}>
            <div className="si-toolbar">
              <label className="si-search">
                <Search size={14} aria-hidden="true" />
                <input value={q} onChange={(e) => { setQ(e.target.value); setLimit(100); }} placeholder="Search name, code, GSTIN or city" aria-label="Search rows" />
              </label>
              <span className="muted si-toolbar__count">{filtered.length} row{filtered.length === 1 ? "" : "s"}</span>
              {(c.error > 0 || c.warnings > 0) && <button className="btn btn--sm" onClick={problemRows}><Download size={13} /> Rows to fix (.csv)</button>}
            </div>
            {!filtered.length ? <EmptyState title="No rows here" body="Choose another filter." /> : (
              <div className="table-wrap">
                <table className="grid-table si-table">
                  <thead>
                    <tr>
                      <th className="right">Row</th><th>What happens</th><th>Supplier</th><th>GSTIN</th><th>MSME · TDS</th><th>Payment terms</th><th>Bank</th><th>Checks</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.slice(0, limit).map((r) => <Row key={r.row} r={r} />)}
                  </tbody>
                </table>
              </div>
            )}
            {filtered.length > limit && (
              <div className="si-more"><button className="btn btn--sm" onClick={() => setLimit((n) => n + 200)}>Show {Math.min(200, filtered.length - limit)} more</button></div>
            )}
          </Panel>

          <div className="si-commit" role="region" aria-label="Import">
            <div>
              <strong>{willImport ? `${c.new} new supplier${c.new === 1 ? "" : "s"}${c.update ? ` and ${c.update} filled in` : ""}` : "Nothing to import"}</strong>
              <span className="muted">
                {c.error ? `${c.error} row${c.error === 1 ? "" : "s"} not imported — fix ${c.error === 1 ? "it" : "them"} in the file and upload again. ` : ""}
                {c.unchanged ? `${c.unchanged} already up to date. ` : ""}Every supplier imported is recorded in the audit trail.
              </span>
            </div>
            <button className="btn btn-signal" onClick={commit} disabled={!willImport || busy}>{busy ? "Importing…" : `Import ${willImport} supplier${willImport === 1 ? "" : "s"}`}</button>
          </div>
        </>
      )}

      {step === 3 && (
        <Panel>
          <div className="si-done">
            <CheckCircle2 size={40} className="si-done__icon" aria-hidden="true" />
            <h2>{result.counts.created} supplier{result.counts.created === 1 ? "" : "s"} created{result.counts.updated ? `, ${result.counts.updated} filled in` : ""}</h2>
            <p className="muted">
              From {file?.name}.
              {result.counts.unchanged ? ` ${result.counts.unchanged} were already up to date.` : ""}
              {result.notImported.length + result.failed.length ? ` ${result.notImported.length + result.failed.length} not imported — listed below.` : ""}
            </p>
            <div className="si-done__actions">
              <Link className="btn btn-signal" to="/purchase/suppliers">View suppliers</Link>
              <button className="btn" onClick={() => { setFile(null); setPreview(null); setResult(null); }}>Import another file</button>
            </div>
          </div>
          {(result.notImported.length > 0 || result.failed.length > 0) && (
            <div className="si-left">
              <h3>Not imported</h3>
              <ul>
                {[...result.notImported.map((x) => ({ ...x, message: x.problems.join(" · ") })), ...result.failed].map((x) => (
                  <li key={`${x.row}-${x.name}`}><span className="mono-xs">Row {x.row}</span> <b>{x.name || "(no name)"}</b> — {x.message}</li>
                ))}
              </ul>
            </div>
          )}
          {result.created.length > 0 && (
            <div className="si-left">
              <h3>Created</h3>
              <div className="si-chips">
                {result.created.slice(0, 40).map((x) => <Link key={x._id} className="si-chip" to={`/purchase/suppliers/${x._id}`}><span className="mono-xs">{x.code}</span> {x.name}</Link>)}
                {result.created.length > 40 && <span className="muted">+ {result.created.length - 40} more</span>}
              </div>
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}

function Row({ r }) {
  const d = r.data || {};
  const a = ACTIONS[r.action] || ACTIONS.NEW;
  const errors = r.problems.filter((p) => p.level === "error");
  const warnings = r.problems.filter((p) => p.level === "warning");
  const notes = r.problems.filter((p) => p.level === "info" || p.level === "skip");
  const gstFix = r.corrections.find((x) => x.field === "gstin");
  return (
    <tr className={r.action === "ERROR" ? "is-error" : r.action === "UNCHANGED" || r.action === "SKIP" ? "is-muted" : ""}>
      <td className="right mono-xs" data-label="Row">{r.row}</td>
      <td data-label="What happens">
        <span className={`si-pill si-pill--${a.tone}`}>{a.label}</span>
        {r.match && <div className="muted si-small">{r.action === "UNCHANGED" ? "same as" : "matches"} <Link to={`/purchase/suppliers/${r.match._id}`}>{r.match.code}</Link> by {r.match.by}</div>}
      </td>
      <td data-label="Supplier">
        <div className="si-name">{d.name || <span className="muted">(no name)</span>}</div>
        <div className="muted si-small">{[d.code, d.city, d.state].filter(Boolean).join(" · ")}</div>
      </td>
      <td data-label="GSTIN" className="mono-xs">
        {d.gstin || <span className="muted">{errors.some((p) => p.field === "gstin") ? "invalid" : "unregistered"}</span>}
        {gstFix && <div className="si-fix" title={gstFix.why}><Pencil size={10} /> was {gstFix.from}</div>}
      </td>
      <td data-label="MSME · TDS" className="si-small">
        {d.msmeCategory ? String(d.msmeCategory).replace(/^MSME-/, "") : "—"}
        <div className="muted">{d.tdsSection || ""}</div>
      </td>
      <td data-label="Payment terms" className="si-small">
        {d.paymentTerms || "—"}
        {d.paymentTermDays != null && <div className="muted">{d.paymentTermDays} days{d.advancePercent ? ` · ${d.advancePercent}% advance` : ""}</div>}
      </td>
      <td data-label="Bank" className="si-small">
        {d.bankAccountNumber ? <>{d.bankName || "Bank"} <span className="mono-xs">{masked(d.bankAccountNumber)}</span><div className="muted mono-xs">{d.bankIfsc}</div></> : <span className="muted">—</span>}
      </td>
      <td data-label="Checks" className="si-checks">
        {errors.map((p, i) => <div key={`e${i}`} className="si-msg si-msg--error"><CircleAlert size={12} /> {p.message}</div>)}
        {warnings.map((p, i) => <div key={`w${i}`} className="si-msg si-msg--warn"><TriangleAlert size={12} /> {p.message}</div>)}
        {r.corrections.filter((x) => x.field !== "gstin").map((x, i) => (
          <div key={`c${i}`} className="si-msg si-msg--fix"><Pencil size={11} /> {FIELD[x.field] || x.field}: {x.to ? <>"{x.from}" → "{x.to}"</> : <>"{x.from}"</>} — {x.why}</div>
        ))}
        {r.action === "UPDATE" && r.fill?.length > 0 && <div className="si-msg si-msg--fill"><Check size={12} /> fills {r.fill.map((f) => FIELD[f] || f).join(", ")}</div>}
        {notes.map((p, i) => <div key={`n${i}`} className="si-msg"><Info size={12} /> {p.message}</div>)}
        {!errors.length && !warnings.length && !r.corrections.length && !notes.length && r.action !== "UPDATE" && <span className="si-msg si-msg--ok"><Check size={12} /> all good</span>}
      </td>
    </tr>
  );
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
