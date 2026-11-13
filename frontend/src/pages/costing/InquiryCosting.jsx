import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, CheckCircle2, FileSpreadsheet, Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useToast } from "../../context/ToastContext.jsx";
import { EmptyState, Modal, PageHeader, Panel, Skeleton, TableSkeleton, fmtDate, fmtMoney } from "../../components/primitives.jsx";
import { PanelReconciliation, WorkbookPicker } from "../../components/costing/WorkbookImport.jsx";
import { CostingPill } from "./CostingRequests.jsx";
import "../../styles/costing.css";
import "../../styles/cost-sheet.css";

/**
 * Order inquiries on the costing desk (round 67): every line of an inquiry at its costing, as the
 * costing workbook's Summary sheet lays it out — raw material, labour, cost, margin, price, total,
 * gain — with the total in words; each line opens its cost sheet. A whole workbook (one panel
 * sheet per line) can be imported at once: each panel becomes that line's working cost sheet.
 * Cost figures: the costing desk and those who may see cost only.
 */

const TABS = [["OPEN", "To cost"], ["DONE", "Costed"], ["ALL", "All"]];
/** Whole rupees without ".00" (prices are rounded up to ₹100) — the summary has many columns to fit. */
const money = (n) => (Number.isInteger(Math.round(Number(n || 0) * 100) / 100) ? fmtMoney(n).replace(/\.00$/, "") : fmtMoney(n));
const errText = (err) => err?.response?.data?.error?.message || err?.message || "Something went wrong.";

export function InquiryCostingList() {
  const [tab, setTab] = useState("OPEN");
  const [q, setQ] = useState("");
  const { data, loading, error } = useResource("/costing/inquiries", { tab, q: q || undefined }, { quiet: true });
  const rows = data || [];
  if (error && !data) return <><PageHeader eyebrow="Costing & pricing" title="Inquiry costing" /><NotForYou error={error} /></>;
  return (
    <>
      <PageHeader eyebrow="Costing & pricing" title="Inquiry costing" subtitle="Order inquiries whose lines Design sent for costing — open one to cost every line and see its summary." />
      <div className="cr-row" role="tablist" aria-label="Which inquiries">
        {TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={`chip${tab === k ? " is-on" : ""}`} onClick={() => setTab(k)}>{l}</button>)}
        <label style={{ marginLeft: "auto", display: "inline-flex", gap: 6, alignItems: "center" }}><Search size={14} aria-hidden="true" /><input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Inquiry, title or customer" aria-label="Search inquiries" /></label>
      </div>
      <Panel padded={false}>
        {loading && !data ? <TableSkeleton rows={5} cols={6} /> : rows.length === 0 ? (
          <EmptyState title={tab === "OPEN" ? "Nothing waiting for costing" : "No inquiries here"} body="Design sends an inquiry's lines for costing from the inquiry (Have it costed)." />
        ) : (
          <div className="table-wrap">
            <table className="grid-table">
              <thead><tr><th>Inquiry</th><th>Customer</th><th>Status</th><th className="right">Lines</th><th>Costing</th><th>Needed by</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id}>
                    <td><Link to={`/costing/inquiries/${r._id}`}><b>{r.number}</b></Link><div className="cr-small muted">{r.title}</div></td>
                    <td>{r.customerName || "—"}</td>
                    <td className="muted">{String(r.status || "").toLowerCase().replace(/_/g, " ")}</td>
                    <td className="right">{r.lines}</td>
                    <td className="cr-small">
                      {r.costing.open > 0 && <span className="cr-pill cr-pill--work">{r.costing.open} to cost{r.costing.drafted ? ` · ${r.costing.drafted} drafted` : ""}</span>}{" "}
                      {r.costing.sent > 0 && <span className="cr-pill cr-pill--done">{r.costing.sent} sent</span>}
                    </td>
                    <td className="muted">{r.requiredBy ? fmtDate(r.requiredBy) : "—"}{r.priority === "URGENT" && <span className="cr-urgent"> · urgent</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}

/** The summary carries cost: a 403 says so plainly rather than leaving the page blank. */
function NotForYou({ error }) {
  const status = error?.response?.status || error?.status;
  return <Panel><EmptyState title={status === 403 ? "Cost figures are for the costing desk" : "This could not be loaded"} body={status === 403 ? "Inquiry costing shows cost, margin and gain. Sales sees the approved price and floor on the inquiry itself." : errText(error)} /></Panel>;
}

const norm = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
/** The line a panel most likely belongs to: same name, else one name contains the other. */
function guessLine(panel, lines, taken) {
  const t = norm(panel.title); const sn = norm(panel.sheetName);
  const free = lines.filter((l) => l.costing && !taken.has(String(l.lineId)));
  return free.find((l) => [norm(l.description), norm(l.productCode)].includes(t) || norm(l.description) === sn)
    || free.find((l) => { const d = norm(l.description); return d && (d.includes(t) || t.includes(d)); }) || null;
}

export default function InquiryCosting() {
  const { id } = useParams();
  const toast = useToast();
  const { data, loading, error, reload } = useResource(`/costing/inquiries/${id}/summary`, null, { quiet: true });
  const [importing, setImporting] = useState(false);

  if (loading && !data) return <div className="stack" style={{ padding: 16 }}><Skeleton height={60} /><Skeleton height={240} /></div>;
  if (error && !data) return <><PageHeader eyebrow="Costing & pricing · order inquiry" title="Inquiry costing" actions={<Link className="btn btn--ghost" to="/costing/inquiries"><ArrowLeft size={14} /> Inquiries</Link>} /><NotForYou error={error} /></>;
  if (!data) return null;
  const { inquiry: inq, lines, totals } = data;
  const costed = lines.filter((l) => l.unitPrice != null);
  const withOther = costed.some((l) => l.other > 0);

  return (
    <>
      <PageHeader
        eyebrow="Costing & pricing · order inquiry"
        title={`${inq.number} · ${inq.title}`}
        subtitle={`${inq.customerName || "No customer yet"} · ${String(inq.status || "").toLowerCase().replace(/_/g, " ")}${inq.requiredBy ? ` · needed by ${fmtDate(inq.requiredBy)}` : ""}${inq.ownerName ? ` · sales: ${inq.ownerName}` : ""}`}
        actions={(
          <>
            <Link className="btn btn--ghost" to="/costing/inquiries"><ArrowLeft size={14} /> Inquiry costing</Link>
            {lines.some((l) => l.costing && ["SUBMITTED", "IN_PROGRESS", "REVISION_REQUESTED"].includes(l.costing.status)) && (
              <button className="btn btn--primary" onClick={() => setImporting(true)}><FileSpreadsheet size={14} /> Import costing workbook</button>
            )}
          </>
        )}
      />
      <div className="ics-badges">
        {data.allSent ? <span className="cr-pill cr-pill--done"><CheckCircle2 size={12} /> Every line costed and sent to sales</span>
          : data.complete ? <span className="cr-pill cr-pill--work">Every line has a costing — {lines.filter((l) => !l.costing?.sent).length} still to send</span>
            : <span className="cr-pill cr-pill--warn">{lines.length - costed.length} of {lines.length} line(s) not costed yet</span>}
        <span className="muted cr-small">Figures are each line's latest costing version (a draft where one is being worked on). Sales sees the price and floor only.</span>
      </div>

      <Panel title="Summary" padded={false}>
        <div className="table-wrap">
          <table className="grid-table ics-table">
            <thead>
              <tr>
                <th>Line</th><th className="right">Qty</th>
                <th className="right">Raw material</th><th className="right">Labour</th>{withOther && <th className="right">Other</th>}<th className="right">Cost / unit</th>
                <th className="right">Price / unit</th><th className="right">Total</th><th className="right">Gain</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={l.lineId}>
                  <td className="ics-line">
                    {l.costing ? <Link to={`/costing/requests/${l.costing._id}`} title={l.costing.basis === "SHEET" ? "Open its cost sheet" : "Open its costing"}><b>{i + 1}. {l.title || l.description}</b></Link> : <b>{i + 1}. {l.title || l.description}</b>}
                    <div className="cr-small muted">{[l.productCode, l.title && l.title !== l.description ? l.description : null].filter(Boolean).join(" · ")}</div>
                    <div className="cr-small">{l.costing ? <><span className="mono-xs">{l.costing.number}</span> <CostingPill status={l.costing.status} />{l.costing.version ? <span className="muted"> v{l.costing.version} {l.costing.sent ? "sent" : "draft"}{l.costing.basis === "SHEET" ? " · cost sheet" : l.costing.basis === "BOM" ? " · BOM" : " · by hand"}</span> : null}</> : <span className="muted">not sent for costing by Design</span>}</div>
                    {l.warnings > 0 && <div className="cr-small cs-note--warn">{l.warnings} point(s) to check on its sheet</div>}
                  </td>
                  <td className="right">{l.quantity} {l.uom}</td>
                  {l.unitPrice != null ? (
                    <>
                      <td className="right cell-num">{money(l.material)}</td>
                      <td className="right cell-num">{money(l.labour)}{l.labourDays != null && <div className="ics-sub">{l.labourDays} d × {money(l.labourRate)}</div>}</td>
                      {withOther && <td className="right cell-num">{l.other ? money(l.other) : "—"}</td>}
                      <td className="right cell-num">{money(l.unitCost)}</td>
                      <td className="right cell-num"><b>{money(l.unitPrice)}</b><div className="ics-sub">{l.markupPct}% on cost{l.roundTo ? ` · ↑ ₹${l.roundTo}` : ""}</div></td>
                      <td className="right cell-num"><b>{money(l.total)}</b></td>
                      <td className={`right cell-num ${l.gain >= 0 ? "cs-gain" : "cs-loss"}`}>{money(l.gain)}<div className="ics-sub">{l.gainPctOnPrice}% of price</div></td>
                    </>
                  ) : <td colSpan={withOther ? 7 : 6} className="muted cr-small">{l.costing ? "Not costed yet" : "—"}</td>}
                </tr>
              ))}
            </tbody>
            {costed.length > 0 && (
              <tfoot>
                <tr className="ics-foot">
                  <td>Grand total{costed.length < lines.length ? ` (${costed.length} of ${lines.length} lines)` : ""}</td><td />
                  <td className="right cell-num">{money(totals.material)}</td>
                  <td className="right cell-num">{money(totals.labour)}{totals.labourDays ? <div className="ics-sub">{totals.labourDays} days</div> : null}</td>
                  {withOther && <td className="right cell-num">{totals.other ? money(totals.other) : "—"}</td>}
                  <td className="right cell-num">{money(totals.cost)}</td>
                  <td />
                  <td className="right cell-num">{money(totals.total)}</td>
                  <td className={`right cell-num ${totals.gain >= 0 ? "cs-gain" : "cs-loss"}`}>{money(totals.gain)}<div className="ics-sub">{totals.gainPctOnPrice}% of price</div></td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        {costed.length > 0 && <p className="ics-words">{data.totalInWords}{costed.length < lines.length ? " — for the lines costed so far" : ""}, before tax.</p>}
      </Panel>

      {importing && <ImportToLines lines={lines} onClose={() => setImporting(false)} onDone={() => { setImporting(false); reload(); toast.success("Cost sheets saved as drafts — check each and send it to sales."); }} />}
    </>
  );
}

/** A workbook with one panel sheet per line: map each panel to its line and save them as working cost sheets. */
function ImportToLines({ lines, onClose, onDone }) {
  const toast = useToast();
  const [book, setBook] = useState(null);
  const [map, setMap] = useState({}); // sheetName → lineId
  const [busy, setBusy] = useState(false);
  const open = lines.filter((l) => l.costing && ["SUBMITTED", "IN_PROGRESS", "REVISION_REQUESTED"].includes(l.costing.status));
  const read = (b) => {
    const taken = new Set(); const m = {};
    for (const p of b.panels) { const l = guessLine(p, open, taken); if (l) { m[p.sheetName] = String(l.lineId); taken.add(String(l.lineId)); } }
    setBook(b); setMap(m);
  };
  const chosen = useMemo(() => Object.entries(map).filter(([, v]) => v), [map]);
  const dup = new Set(chosen.map(([, v]) => v)).size !== chosen.length;
  const save = async () => {
    setBusy(true);
    const done = []; const failed = [];
    for (const [sheetName, lineId] of chosen) {
      const p = book.panels.find((x) => x.sheetName === sheetName);
      const l = open.find((x) => String(x.lineId) === lineId);
      try {
        await api.post(`/costing/requests/${l.costing._id}/versions`, {
          basis: "SHEET", sheet: p.sheet, markupPct: p.pricing.markupPct, roundTo: p.pricing.roundTo, heads: [],
          sheetSource: { fileName: book.fileName, sheetName: p.sheetName }, notes: `Imported from ${book.fileName} › ${p.sheetName.trim()}`,
        });
        done.push(l.costing.number);
      } catch (err) { failed.push(`${p.title}: ${errText(err)}`); }
    }
    setBusy(false);
    if (failed.length) toast.error(failed.join(" · "));
    if (done.length) onDone();
  };
  return (
    <Modal open onClose={onClose} title="Import a costing workbook into this inquiry" width={1040}>
      <div style={{ display: "grid", gap: 12 }}>
        {!book && <WorkbookPicker onRead={read} />}
        {book && (
          <>
            <p className="cs-note">{book.fileName}: {book.panels.length} panel sheet(s). Choose the line each panel costs — it is saved as that line's working cost sheet (a draft), with the workbook's labour and margin. Each costing is then checked and sent to sales from its own page.</p>
            {book.panels.map((p) => {
              const lineId = map[p.sheetName] || "";
              const line = open.find((l) => String(l.lineId) === lineId);
              return (
                <PanelReconciliation key={p.sheetName} panel={p} actions={(
                  <div className="cr-row">
                    <label className="cs-f" style={{ minWidth: 280 }}>Costs the line
                      <select className="input" value={lineId} onChange={(e) => setMap((m) => ({ ...m, [p.sheetName]: e.target.value }))}>
                        <option value="">— not imported —</option>
                        {open.map((l) => <option key={l.lineId} value={String(l.lineId)}>{l.description} · {l.quantity} {l.uom} · {l.costing.number}</option>)}
                      </select>
                    </label>
                    {line && Number(line.quantity) !== Number(p.pricing.quantity) && <span className="cs-note cs-note--warn">The workbook prices {p.pricing.quantity}; the line is for {line.quantity} — the sheet is per unit, the total follows the line.</span>}
                  </div>
                )} />
              );
            })}
            {!open.length && <div className="banner banner--warn">No line of this inquiry is open on the costing desk.</div>}
            {dup && <div className="banner banner--warn">Two panels are mapped to the same line — choose one.</div>}
            <div className="cr-row">
              <button className="btn btn--primary" disabled={busy || !chosen.length || dup} onClick={save}>{busy ? "Saving…" : `Save ${chosen.length} cost sheet${chosen.length === 1 ? "" : "s"} as drafts`}</button>
              <button className="btn btn--ghost" onClick={() => setBook(null)}>Another workbook</button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
