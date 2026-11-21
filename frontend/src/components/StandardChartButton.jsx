import { useState } from "react";
import { ListChecks, CircleAlert } from "lucide-react";
import { get, post } from "../api/client.js";
import { Modal } from "./primitives.jsx";
import "../styles/procurement.css";

/**
 * Chart of accounts › "Standard accounts": shows which standard codes are
 * missing (postings look accounts up by code — 1200 receivables, 1300
 * inventory, 2000 payables, 4000 sales …) and creates only those. Nothing that
 * exists is renamed, retyped or deleted. Bank accounts created as INCOME /
 * EXPENSE can be set to ASSET here while nothing has been posted to them.
 */
export default function StandardChartButton({ onDone, canApply }) {
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState(null);
  const [fixBanks, setFixBanks] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);

  const load = async () => {
    setErr(null); setDone(null); setPlan(null);
    try { setPlan((await get("/accounts/chart-setup", undefined, { silent: true })).data); }
    catch (e) { setErr(e?.response?.data?.error?.message || e.message); }
  };
  const apply = async () => {
    setBusy(true); setErr(null);
    try {
      const out = (await post("/accounts/chart-setup", { fixBanks }, { silent: true })).data;
      setPlan(out.plan);
      setDone(`${out.created.length} account${out.created.length === 1 ? "" : "s"} created${out.retyped.length ? `; ${out.retyped.join(", ")}` : ""}.`);
      onDone?.();
    } catch (e) { setErr(e?.response?.data?.error?.message || e.message); } finally { setBusy(false); }
  };
  const missing = plan?.accounts.filter((a) => a.action === "CREATE") || [];
  const fixable = plan?.bankIssues.filter((b) => b.fix !== "NEEDS_JOURNAL") || [];

  return (
    <>
      <button className="btn" onClick={() => { setOpen(true); load(); }} title="Add the standard accounts that postings need"><ListChecks size={14} /> Standard accounts</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Standard chart of accounts"
        footer={<>
          <button className="btn" onClick={() => setOpen(false)}>{done ? "Close" : "Cancel"}</button>
          {canApply && plan && (missing.length > 0 || (fixBanks && fixable.length > 0)) && (
            <button className="btn btn-signal" disabled={busy} onClick={apply}>{busy ? "Creating…" : `Create ${missing.length} missing${fixBanks && fixable.length ? ` · fix ${fixable.length} bank account${fixable.length === 1 ? "" : "s"}` : ""}`}</button>
          )}
        </>}>
        <p className="muted" style={{ marginTop: 0 }}>Sales invoices, receipts, vendor bills and payments post to these codes. Only missing codes are created — your existing accounts are not renamed, retyped or deleted.</p>
        {!plan && !err && <p className="muted">Checking the chart…</p>}
        {plan && (
          <>
            {plan.summary.requiredMissing.length > 0
              ? <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> Postings are blocked until these exist: {plan.summary.requiredMissing.join(", ")}.</div>
              : <div className="banner tone-ok" role="status">Every code postings need is in the chart.</div>}
            {plan.bankIssues.length > 0 && (
              <div style={{ margin: "10px 0" }}>
                <b className="cr-small">Bank / cash accounts</b>
                <ul className="pc-issues">{plan.bankIssues.map((b) => <li key={b._id}><b>{b.code} {b.name}</b>: {b.problem} → {b.fixText}</li>)}</ul>
                {fixable.length > 0 && (
                  <label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 36 }}>
                    <input type="checkbox" checked={fixBanks} onChange={(e) => setFixBanks(e.target.checked)} /> Correct these {fixable.length} bank account{fixable.length === 1 ? "" : "s"} (nothing is posted to them yet)
                  </label>
                )}
              </div>
            )}
            <div className="table-wrap" style={{ maxHeight: 340, overflow: "auto" }}><table className="grid-table compact grid-table--stack">
              <thead><tr><th>Code</th><th>Account</th><th>Type</th><th>Status</th></tr></thead>
              <tbody>{plan.accounts.map((a) => (
                <tr key={a.code}>
                  <td data-label="Code" className="mono-xs">{a.code}</td>
                  <td data-label="Account">{a.existing?.name || a.name}{a.required && <span className="muted cr-small"> · needed by postings</span>}{a.similar && <div className="muted cr-small">similar: {a.similar.code} {a.similar.name}</div>}</td>
                  <td data-label="Type">{a.existing?.type || a.type}{a.isBank ? " · cash/bank" : ""}</td>
                  <td data-label="Status">{a.action === "EXISTS" ? <span className="pill pill--ok">in chart</span> : <span className={`pill${a.required ? " pill--bad" : ""}`}>to create</span>}</td>
                </tr>
              ))}</tbody>
            </table></div>
            {!canApply && missing.length > 0 && <p className="muted cr-small">An administrator or accounts approver creates them.</p>}
          </>
        )}
        {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
        {done && <div className="banner tone-ok" role="status">{done}</div>}
      </Modal>
    </>
  );
}
