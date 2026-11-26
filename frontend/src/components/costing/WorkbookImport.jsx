import { useEffect, useMemo, useRef, useState } from "react";
import { FileSpreadsheet, Search, Upload } from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { Modal, fmtMoney, fmtDate } from "../primitives.jsx";
import "../../styles/cost-sheet.css";

const errText = (err) => err?.response?.data?.error?.message || err?.message || "Something went wrong.";

/** Workbook figure → recalculated, with the change coloured (dearer red, cheaper green). */
export function Delta({ from, to }) {
  if (from == null) return <b>{fmtMoney(to)}</b>;
  const d = Math.round((Number(to) - Number(from)) * 100) / 100;
  return (
    <span>
      <s className="muted" aria-label={`workbook ${fmtMoney(from)}`}>{fmtMoney(from)}</s> → <b>{fmtMoney(to)}</b>
      {d !== 0 && <> <span className={d > 0 ? "cs-delta--up" : "cs-delta--down"}>({d > 0 ? "+" : "−"}{fmtMoney(Math.abs(d))})</span></>}
    </span>
  );
}

/**
 * How a sheet of the workbook was read (round 104): the heading row, which column was taken for
 * what — in the person's own column letters and headings — and the sheets that were not read, with
 * the reason. Shown wherever a workbook is imported, so a surprising figure can be traced to a column.
 */
export function SheetReading({ panel, skipped = [] }) {
  const l = panel?.layout;
  if (!l) return null;
  const plain = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  return (
    <div className="cs-read" aria-label="How the sheet was read">
      <span className="cs-read__title"><FileSpreadsheet size={13} aria-hidden="true" /> Read “{panel.sheetName.trim()}” — headings on row {l.headerRow}</span>
      <span className="cs-read__cols">
        {(l.columns || []).map((c) => (
          <span key={c.field} className="cs-read__col"><b>{c.label}</b> {c.column}{c.header && plain(c.header) !== plain(c.label) ? ` “${c.header}”` : ""}</span>
        ))}
      </span>
      <span className="cs-note">
        {l.lines} line{l.lines === 1 ? "" : "s"} in {l.groups} group{l.groups === 1 ? "" : "s"}
        {l.enclosure ? ` · enclosure, ${panel.sheet.enclosure.sections.length} sections` : ""}
        {l.busbars ? ` · ${l.busbars} busbar${l.busbars === 1 ? "" : "s"}` : ""}
      </span>
      {skipped.length > 0 && <span className="cs-note">Not read: {skipped.map((s) => `“${s.sheet.trim()}” — ${s.reason}`).join("; ")}.</span>}
    </div>
  );
}

/** One panel of an imported workbook: the figures, every difference and its reason, the notes. */
export function PanelReconciliation({ panel, actions = null }) {
  const [all, setAll] = useState(false);
  const diffs = panel.differences || [];
  const shown = all ? diffs : diffs.slice(0, 8);
  return (
    <div className="cs-recon">
      <h4>{panel.title} <span className="cs-note">sheet "{panel.sheetName.trim()}" · {panel.sheet.enclosure.sections.length} sections · {panel.sheet.busbars.lines.length} busbars · {panel.sheet.groups.reduce((t, g) => t + g.lines.length, 0)} lines</span></h4>
      <SheetReading panel={panel} />
      <div className="cs-recon__figs">
        <span>Raw material <Delta from={panel.workbook.rmCost} to={panel.recalculated.rmCost} /></span>
        <span>Price <Delta from={panel.workbook.unitPrice} to={panel.recalculated.unitPrice} /></span>
        <span>Labour <b>{fmtMoney(panel.recalculated.labour)}</b> · margin <b>{panel.pricing.markupPct}%</b> · rounded up to ₹{panel.pricing.roundTo || 1}</span>
        <span>Gain on price <b>{panel.recalculated.gainPctOnPrice}%</b>{panel.workbook.typedGainPct != null && <span className="cs-note"> (the workbook typed {panel.workbook.typedGainPct}%)</span>}</span>
      </div>
      {diffs.length > 0 ? (
        <>
          <div className="cs-table-wrap">
            <table className="cs-table">
              <thead><tr><th>Row</th><th>Line</th><th className="r">Workbook</th><th className="r">Recalculated</th><th className="r">Change</th><th>Why</th></tr></thead>
              <tbody>
                {shown.map((d) => (
                  <tr key={d.row}>
                    <td className="cs-calc">{d.row}</td>
                    <td style={{ minWidth: 180 }}>{d.label}{!d.counted && <div className="cs-note">below the total — not counted</div>}</td>
                    <td className="r cs-n">{d.workbook == null ? "—" : fmtMoney(d.workbook)}</td>
                    <td className="r cs-n">{fmtMoney(d.recalculated)}</td>
                    <td className={`r cs-n ${d.change > 0 ? "cs-delta--up" : d.change < 0 ? "cs-delta--down" : ""}`}>{d.change ? `${d.change > 0 ? "+" : "−"}${fmtMoney(Math.abs(d.change))}` : "—"}</td>
                    <td><ul className="cs-reasons">{d.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {diffs.length > 8 && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show all ${diffs.length} differences`}</button>}
        </>
      ) : <p className="cs-note">Every line agrees with the workbook.</p>}
      {(panel.notes || []).length > 0 && <ul className="cs-reasons">{panel.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
      {panel.differencesBelowTotal > 0 && <p className="cs-note">{panel.differencesBelowTotal} line(s) below the workbook's total (a list it does not count) take another row's quantity; they are kept on the sheet as a group that is not counted.</p>}
      {actions}
    </div>
  );
}

/** Choose and read a costing workbook. `onRead(result)` gets the server's reading (panels, reconciliation). */
export function WorkbookPicker({ onRead }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [over, setOver] = useState(false);
  const input = useRef(null);
  const read = async (file) => {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const fd = new FormData(); fd.append("file", file);
      const res = await api.post("/costing/sheet/import", fd, { headers: { "Content-Type": "multipart/form-data" } });
      onRead(unwrap(res));
    } catch (err) { setError(errText(err)); }
    finally { setBusy(false); }
  };
  return (
    <div className={`cs-drop${over ? " is-over" : ""}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); read(e.dataTransfer.files?.[0]); }}>
      <FileSpreadsheet size={26} aria-hidden="true" />
      <div><b>Your costing workbook</b> (.xlsx) — the panel sheets (Item Description · LP · Amount) and the Summary</div>
      <div className="cs-note">Inputs are read and every figure recalculated; where the workbook's own total differs, each line says why. Nothing is saved until you save the costing.</div>
      <input ref={input} type="file" accept=".xlsx,.xlsm,.xls" hidden onChange={(e) => read(e.target.files?.[0])} />
      <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => input.current?.click()}><Upload size={14} /> {busy ? "Reading…" : "Choose the workbook"}</button>
      {error && <div className="banner banner--warn" role="alert">{error}</div>}
    </div>
  );
}

/** For one costing: read a workbook and use one of its panels. */
export function WorkbookImportDialog({ open, onClose, onUse }) {
  const [book, setBook] = useState(null);
  useEffect(() => { if (!open) setBook(null); }, [open]);
  return (
    <Modal open={open} onClose={onClose} title="Import from a costing workbook" width={980}>
      <div style={{ display: "grid", gap: 12 }}>
        {!book && <WorkbookPicker onRead={setBook} />}
        {book && (
          <>
            <div className="cs-note">{book.fileName}: {book.panels.length} panel sheet{book.panels.length === 1 ? "" : "s"}. Grand total <Delta from={book.grandTotal.workbook} to={book.grandTotal.recalculated} /></div>
            {(book.skipped || []).length > 0 && <div className="cs-note">Not read: {book.skipped.map((s) => `“${s.sheet.trim()}” — ${s.reason}`).join("; ")}.</div>}
            {book.panels.map((p) => (
              <PanelReconciliation key={p.sheetName} panel={p} actions={<div><button type="button" className="btn btn--primary btn--sm" onClick={() => onUse(p, book.fileName)}>Use this panel</button></div>} />
            ))}
            <div><button type="button" className="btn btn--ghost btn--sm" onClick={() => setBook(null)}>Another workbook</button></div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Earlier cost sheets to start from. `onPick({ sheet, markupPct, roundTo, heads, number, version })`. */
export function SheetSourceDialog({ open, onClose, onPick }) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(async () => {
      try { setRows(unwrap(await api.get("/costing/sheet-sources", { params: { q: q || undefined } }))); setError(null); }
      catch (err) { setError(errText(err)); }
    }, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [open, q]);
  const pick = async (r) => {
    setBusy(r._id);
    try { onPick(unwrap(await api.get(`/costing/requests/${r._id}/sheet`, { params: { version: r.version } }))); }
    catch (err) { setError(errText(err)); }
    finally { setBusy(null); }
  };
  const list = useMemo(() => rows || [], [rows]);
  return (
    <Modal open={open} onClose={onClose} title="Start from an earlier cost sheet" width={760}>
      <div style={{ display: "grid", gap: 10 }}>
        <label className="cs-f">Search<span style={{ display: "flex", gap: 6, alignItems: "center" }}><Search size={14} aria-hidden="true" /><input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Panel, product, customer or costing number" autoFocus /></span></label>
        {error && <div className="banner banner--warn" role="alert">{error}</div>}
        {rows && !list.length && <p className="cs-note">No cost sheet saved yet{q ? " matches that" : ""}.</p>}
        {list.length > 0 && (
          <div className="cs-table-wrap">
            <table className="cs-table">
              <thead><tr><th>Costing</th><th>Panel</th><th>Customer</th><th className="r">Raw material</th><th>Prepared</th><th /></tr></thead>
              <tbody>
                {list.map((r) => (
                  <tr key={`${r._id}-${r.version}`}>
                    <td className="cs-n">{r.number} v{r.version}{r.sent ? "" : <span className="cs-note"> draft</span>}</td>
                    <td>{r.title}<div className="cs-note">{r.productCode || ""} · {r.sections ?? 0} sections · {r.lines ?? 0} lines</div></td>
                    <td>{r.customerName || "—"}</td>
                    <td className="r cs-n">{r.rmCost != null ? fmtMoney(r.rmCost) : "—"}</td>
                    <td className="cs-note">{r.preparedByName}<br />{fmtDate(r.preparedAt)}</td>
                    <td><button type="button" className="btn btn--ghost btn--sm" disabled={busy === r._id} onClick={() => pick(r)}>{busy === r._id ? "Loading…" : "Start from this"}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Modal>
  );
}
