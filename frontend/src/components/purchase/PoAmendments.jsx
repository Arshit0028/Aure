import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { FilePenLine, History, Eye, Save, ShieldCheck } from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { Panel, Modal, Field, fmtDate, fmtDateTime, fmtMoney, fmtNum } from "../primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import "../../styles/approvals.css";

/**
 * A purchase order's amendments — what Finance reads, and where an authorised management user
 * amends the order (services/procurement/poAmendment.js).
 *
 *   history   the original order, each amendment (before → after per line, the money difference,
 *             reason, date, who), and the GRNs, vendor bills, payments and journals linked to it
 *   amend     only for users on the PO amendment authority list (Setup › Approval configuration);
 *             the server checks it again. A price change on a line with goods already received
 *             moves the rest to a new line at the new price — received stock and posted bills keep
 *             theirs.
 */

const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const problemsOf = (e) => e?.response?.data?.error?.details?.problems || null;
const AMENDABLE = ["APPROVED", "PARTIAL", "COMPLETED"];
const delta = (n) => (n > 0.004 ? "pa-up" : n < -0.004 ? "pa-down" : "pa-flat");
const signed = (n) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${fmtMoney(Math.abs(n || 0))}`;
const key = () => (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);

function Change({ from, to, money = false }) {
  const same = from === to || (from == null && to == null);
  const f = money ? fmtMoney(from) : fmtNum(from, 3);
  const t = money ? fmtMoney(to) : fmtNum(to, 3);
  if (from == null) return <span>{t}</span>;
  return same ? <span>{t}</span> : <span><span className="pa-from">{f}</span>{t}</span>;
}

function MoneyDiff({ before, after, impact }) {
  const rows = [
    ["Taxable value", "subTotal"], ["GST", "taxTotal"], ["CGST", "cgstTotal"], ["SGST", "sgstTotal"], ["IGST", "igstTotal"], ["Order total", "grandTotal"],
  ].filter(([, k]) => k === "grandTotal" || k === "subTotal" || k === "taxTotal" || Number(before?.[k] || 0) || Number(after?.[k] || 0));
  return (
    <div className="pa-money">
      {rows.map(([label, k]) => (
        <div key={k}>
          <span>{label}</span>
          <b>{fmtMoney(after?.[k])}</b>
          <span className="pa-at"><span className="pa-from">{fmtMoney(before?.[k])}</span><span className={delta(impact?.[k])}>{signed(impact?.[k])}</span></span>
        </div>
      ))}
    </div>
  );
}

function LineChanges({ changes }) {
  /* The discount column only when a discount is involved — the table stays readable on a narrow column. */
  const disc = changes.some((c) => Number(c.discountPct?.from || 0) || Number(c.discountPct?.to || 0));
  return (
    <div className="table-wrap">
      <table className="grid-table pa-changes">
        <thead><tr><th>Item</th><th className="right">Qty</th><th className="right">Rate</th>{disc && <th className="right">Disc %</th>}<th className="right">GST %</th><th className="right">GST</th><th className="right">Line total</th><th className="right">Difference</th></tr></thead>
        <tbody>
          {changes.map((c, i) => (
            <tr key={i}>
              <td>
                <div>{c.name || c.sku}</div>
                <div className="pa-at">{c.sku}{" "}<span className={`pa-kind${c.kind !== "CHANGED" ? " pa-kind--split" : ""}`}>{c.kind === "SPLIT" ? "kept at old price" : c.kind === "ADDED_BY_SPLIT" ? "new line, new price" : "changed"}</span></div>
                {c.note && <div className="pa-at">{c.note}</div>}
              </td>
              <td className="right cell-num"><Change from={c.quantity?.from} to={c.quantity?.to} /></td>
              <td className="right cell-num"><Change from={c.rate?.from} to={c.rate?.to} money /></td>
              {disc && <td className="right cell-num"><Change from={c.discountPct?.from} to={c.discountPct?.to} /></td>}
              <td className="right cell-num"><Change from={c.taxRate?.from} to={c.taxRate?.to} /></td>
              <td className="right cell-num"><Change from={c.taxAmount?.from} to={c.taxAmount?.to} money /></td>
              <td className="right cell-num"><Change from={c.lineTotal?.from} to={c.lineTotal?.to} money /></td>
              <td className={`right cell-num ${delta(c.difference)}`}>{signed(c.difference)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Links({ links }) {
  if (!links) return null;
  return (
    <div className="pa-links">
      <section aria-label="Goods receipts">
        <h4>Goods receipts ({links.grns.length})</h4>
        {links.grns.length ? <ul>{links.grns.map((g) => <li key={g._id}><Link className="mono" to={`/inventory/grns/${g._id}`}>{g.number}</Link><span className="pa-at">{fmtDate(g.date)} · {g.status.toLowerCase()} · {fmtMoney(g.value)}</span></li>)}</ul> : <p className="pa-at">None yet.</p>}
      </section>
      <section aria-label="Vendor bills">
        <h4>Vendor bills ({links.bills.length})</h4>
        {links.bills.length ? <ul>{links.bills.map((b) => <li key={b._id}><Link className="mono" to={`/purchase/bills/${b._id}`}>{b.number}</Link><span className="pa-at">{b.supplierBillNo ? `${b.supplierBillNo} · ` : ""}{b.status.toLowerCase()} · {fmtMoney(b.total)} · paid {fmtMoney(b.paid)}{b.acceptedDifference ? ` · accepted diff ${fmtMoney(b.acceptedDifference)}` : ""}</span></li>)}</ul> : <p className="pa-at">None yet.</p>}
      </section>
      <section aria-label="Payments">
        <h4>Payments ({links.payments.length})</h4>
        {links.payments.length ? <ul>{links.payments.map((p) => <li key={p._id}><Link className="mono" to={`/accounts/supplier-payments/${p._id}`}>{p.number}</Link><span className="pa-at">{fmtDate(p.date)} · {p.status.toLowerCase()} · {fmtMoney(p.againstThisOrder)} on this order{p.referenceNo ? ` · ${p.referenceNo}` : ""}</span></li>)}</ul> : <p className="pa-at">None yet.</p>}
      </section>
      <section aria-label="Journal entries">
        <h4>Journal entries ({links.journals.length})</h4>
        {links.journals.length ? <ul>{links.journals.map((j) => <li key={j._id}><Link className="mono" to={`/accounts/journals?q=${encodeURIComponent(j.number)}`}>{j.number}</Link><span className="pa-at">{fmtDate(j.date)} · {String(j.type || "").toLowerCase()} · {fmtMoney(j.amount)} · {j.for}</span></li>)}</ul> : <p className="pa-at">None yet.</p>}
      </section>
    </div>
  );
}

export function PoAmendmentPanel({ poId, onChanged }) {
  const toast = useToast();
  const [hist, setHist] = useState(null);
  const [authority, setAuthority] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    api.get(`/procurement/purchase-orders/${poId}/amendments`, { silent: true }).then((r) => { setHist(unwrap(r)); setError(null); }).catch((e) => setError(err(e)));
  }, [poId]);
  useEffect(() => { load(); api.get("/procurement/po-amendment-authority/me").then((r) => setAuthority(unwrap(r))).catch(() => setAuthority({ authorised: false })); }, [load]);

  if (error) return <Panel title={<><History size={15} /> Amendments</>}><p className="muted" style={{ margin: 0 }}>{error}</p></Panel>;
  if (!hist) return <Panel title={<><History size={15} /> Amendments</>}><p className="muted" style={{ margin: 0 }}>Loading…</p></Panel>;
  const po = hist.purchaseOrder;
  const amendable = AMENDABLE.includes(po.status);
  const list = [...(hist.amendments || [])].reverse();

  return (
    <Panel
      title={<><History size={15} /> Amendments {po.revision ? <span className="pa-at">· revision A{po.revision}</span> : null}</>}
      actions={authority?.authorised && amendable ? <button type="button" className="btn btn-signal btn-sm" onClick={() => setOpen(true)}><FilePenLine size={14} /> Amend order</button> : null}
    >
      <div className="pa-form">
        <div className="pa-sum">
          <div className="pa-stat"><span>Original order (as approved)</span><b>{fmtMoney(hist.original?.grandTotal)}</b></div>
          <div className="pa-stat"><span>Current order</span><b>{fmtMoney(hist.current?.grandTotal)}</b></div>
          <div className="pa-stat"><span>Change since the original</span><b className={delta(hist.totalChange)}>{signed(hist.totalChange)}</b></div>
          <div className="pa-stat"><span>Billed · paid · payable</span><b>{fmtMoney(hist.finance?.billedTotal)} · {fmtMoney(hist.finance?.paid)} · {fmtMoney(hist.finance?.payable)}</b></div>
        </div>
        {!list.length && <p className="muted" style={{ margin: 0 }}>No changes to prices, quantities or delivery dates.{authority?.authorised ? "" : " Only management users authorised in Setup › Approval configuration can amend it."}</p>}
        {list.length > 0 && (
          <div className="pa-list">
            {list.map((a, i) => (
              <details key={a._id} className="pa-card" open={i === 0}>
                <summary>
                  <span className="pa-label">A{a.revision}</span>
                  <span className="pa-meta">{fmtDateTime(a.at)} · by {a.amendedByName}{a.approvedByName && a.approvedByName !== a.amendedByName ? ` · approved by ${a.approvedByName}` : " (management authority)"}</span>
                  <span className={delta(a.impact?.grandTotal)}><b>{signed(a.impact?.grandTotal)}</b>{a.impact?.percent != null ? <span className="pa-at"> ({a.impact.percent > 0 ? "+" : ""}{a.impact.percent}%)</span> : null}</span>
                </summary>
                <div className="pa-body">
                  <p className="pa-reason"><b>Reason:</b> {a.reason}</p>
                  <MoneyDiff before={a.before} after={a.after} impact={a.impact} />
                  <LineChanges changes={a.lineChanges || []} />
                  {a.expectedDate?.to && <p className="pa-at" style={{ margin: 0 }}>Expected date: {fmtDate(a.expectedDate.from)} → {fmtDate(a.expectedDate.to)}</p>}
                  {(a.released || []).length > 0 && <p className="pa-at" style={{ margin: 0 }}>Given back to requisitions: {a.released.map((x) => `${fmtNum(x.quantity, 3)} to ${x.materialRequestNumber}`).join(", ")}</p>}
                  <p className="pa-at" style={{ margin: 0 }}>
                    When amended: receipt {String(a.position?.receiptStatus || "—").toLowerCase().replace(/_/g, " ")}, billing {String(a.position?.billingStatus || "—").toLowerCase().replace(/_/g, " ")};
                    {" "}{fmtNum(a.position?.accepted, 3)} received, {fmtNum(a.position?.billed, 3)} billed; billed {fmtMoney(a.position?.billedTotal)}, paid {fmtMoney(a.position?.paid)}.
                    {(a.position?.grns || []).length ? ` GRNs: ${a.position.grns.map((g) => g.number).join(", ")}.` : ""}{(a.position?.bills || []).length ? ` Bills: ${a.position.bills.map((b) => b.number).join(", ")}.` : ""}
                    {" "}<span><ShieldCheck size={12} style={{ verticalAlign: -2 }} /> {a.authority}</span>
                  </p>
                </div>
              </details>
            ))}
          </div>
        )}
        <Links links={hist.links} />
      </div>
      {open && <AmendDialog poId={poId} hist={hist} onClose={() => setOpen(false)} onDone={() => { setOpen(false); load(); onChanged?.(); toast.success("Purchase order amended — the original is kept in its history"); }} />}
    </Panel>
  );
}

function AmendDialog({ poId, hist, onClose, onDone }) {
  const [position, setPosition] = useState(null);
  const [edits, setEdits] = useState({});
  const [expectedDate, setExpectedDate] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState(null);
  const [problem, setProblem] = useState(null);
  const [busy, setBusy] = useState(false);
  const requestKey = useRef(key());

  useEffect(() => { api.get(`/procurement/purchase-orders/${poId}/position`).then((r) => setPosition(unwrap(r))).catch(() => setPosition({ lines: [] })); }, [poId]);
  const posOf = useMemo(() => new Map((position?.lines || []).map((l) => [String(l._id), l])), [position]);
  const lines = hist.current?.lines || [];
  const set = (id, k, v) => { setEdits((e) => ({ ...e, [id]: { ...(e[id] || {}), [k]: v } })); setPreview(null); };
  const changes = lines.map((l) => {
    const e = edits[String(l.line)] || {};
    const c = { line: l.line };
    for (const [k, cur] of [["quantity", l.quantity], ["rate", l.rate], ["discountPct", l.discountPct], ["taxRate", l.taxRate]]) {
      if (e[k] !== undefined && e[k] !== "" && Number(e[k]) !== Number(cur)) c[k] = Number(e[k]);
    }
    return c;
  }).filter((c) => Object.keys(c).length > 1);
  const body = { changes, reason: reason.trim(), expectedDate: expectedDate || undefined };

  const run = async (save) => {
    setBusy(true); setProblem(null);
    try {
      if (save) {
        await api.post(`/procurement/purchase-orders/${poId}/amendments`, { ...body, baseRevision: hist.purchaseOrder.revision || 0, requestKey: requestKey.current });
        onDone();
      } else {
        setPreview(unwrap(await api.post(`/procurement/purchase-orders/${poId}/amendments/preview`, body)));
      }
    } catch (e) {
      setProblem({ message: err(e), problems: problemsOf(e) });
      setPreview(null);
    } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} width={980} title={`Amend ${hist.purchaseOrder.number} (now A${hist.purchaseOrder.revision || 0})`}
      footer={<div className="pa-foot">
        <button type="button" className="btn" onClick={onClose}>Back</button>
        <button type="button" className="btn" disabled={busy || (!changes.length && !expectedDate)} onClick={() => run(false)}><Eye size={14} /> Preview the difference</button>
        <button type="button" className="btn btn-signal" disabled={busy || !preview || reason.trim().length < 10} onClick={() => run(true)}><Save size={14} /> Save amendment A{(hist.purchaseOrder.revision || 0) + 1}</button>
      </div>}>
      <div className="pa-form">
        <div className="ac-note"><ShieldCheck size={15} aria-hidden="true" /><span>You are amending under management authority. The original order is kept; Finance sees every change. A quantity cannot go below what is received, in process, closed or billed. A new price applies only to what is still to come — received goods and posted bills keep the price they were booked at.</span></div>
        <div className="table-wrap pa-lines">
          <table className="grid-table grid-table--stack">
            <thead><tr><th>Item</th><th className="right">Received · in process · billed</th><th className="right">Quantity</th><th className="right">Rate</th><th className="right">Disc %</th><th className="right">GST %</th></tr></thead>
            <tbody>
              {lines.map((l) => {
                const p = posOf.get(String(l.line));
                const e = edits[String(l.line)] || {};
                return (
                  <tr key={l.line}>
                    <td data-label="Item"><div>{l.name || l.sku}</div><div className="pa-at">{l.sku}</div></td>
                    <td className="right small" data-label="Received · in process · billed">{p ? `${fmtNum(p.accepted, 3)} · ${fmtNum(p.inProcess, 3)} · ${fmtNum(p.billed, 3)}${p.shortClosed ? ` · ${fmtNum(p.shortClosed, 3)} closed` : ""}` : "—"}</td>
                    <td data-label="Quantity"><input className="input num-input" inputMode="decimal" aria-label={`Quantity of ${l.sku}`} value={e.quantity ?? l.quantity} onChange={(ev) => set(String(l.line), "quantity", ev.target.value)} /></td>
                    <td data-label="Rate"><input className="input num-input" inputMode="decimal" aria-label={`Rate of ${l.sku}`} value={e.rate ?? l.rate} onChange={(ev) => set(String(l.line), "rate", ev.target.value)} /></td>
                    <td data-label="Disc %"><input className="input num-input" inputMode="decimal" aria-label={`Discount of ${l.sku}`} value={e.discountPct ?? l.discountPct} onChange={(ev) => set(String(l.line), "discountPct", ev.target.value)} /></td>
                    <td data-label="GST %"><input className="input num-input" inputMode="decimal" aria-label={`GST rate of ${l.sku}`} value={e.taxRate ?? l.taxRate} onChange={(ev) => set(String(l.line), "taxRate", ev.target.value)} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: 10 }}>
          <Field label="Expected date (optional)"><input className="input" type="date" value={expectedDate} onChange={(e) => { setExpectedDate(e.target.value); setPreview(null); }} /></Field>
          <Field label="Reason for the amendment *" hint={`At least 10 characters (${reason.trim().length} so far). Kept on the order, in Finance's history and the audit log.`}>
            <textarea className="textarea" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Supplier price revision for the balance quantity (letter dated …)" />
          </Field>
        </div>
        {problem && <div className="ac-error" role="alert">{problem.problems?.length ? <><b>Not possible as it stands:</b><ul>{problem.problems.map((p) => <li key={p}>{p}</li>)}</ul></> : problem.message}</div>}
        {preview && (
          <div className="pa-preview" aria-label="Preview">
            <b>What A{(hist.purchaseOrder.revision || 0) + 1} does</b>
            {(preview.warnings || []).map((w) => <div key={w} className="ac-note ac-note--warn">{w}</div>)}
            <MoneyDiff before={preview.before} after={preview.after} impact={preview.impact} />
            <LineChanges changes={preview.lineChanges || []} />
            <p className="pa-at" style={{ margin: 0 }}>Still to come: {fmtMoney(preview.impact?.openValueBefore)} → {fmtMoney(preview.impact?.openValueAfter)} (incl. GST). Nothing in stock or the books changes.</p>
          </div>
        )}
      </div>
    </Modal>
  );
}

export default PoAmendmentPanel;
