import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, X } from "lucide-react";
import CostSheetEditor from "../costing/CostSheetEditor.jsx";
import { SheetReading } from "../costing/WorkbookImport.jsx";
import { quotationsApi } from "../../api/salesApi.js";
import { panelCalc } from "../../lib/panelPricing.js";
import { money } from "./primitives.jsx";
import "../../styles/panel-sheet.css";

/**
 * The HT / LT panel cost sheet of one quotation line (round 100) — the costing workbook's panel
 * sheet as a screen: enclosure, busbars and item groups ("+ Add a line", "+ Add a group"),
 * labour days × ₹/day and the margin, priced live with the workbook's formulas. The price it
 * calculates is the reference; the salesperson may quote another on the line.
 *
 * Also takes the costing department's workbook (.xlsx): each costing sheet in it — the LEH HOTEL
 * layout or any rearrangement of it, or a plain itemised sheet — is read with the costing desk's
 * importer, how it was read and the workbook's own mistakes listed, and the chosen one loaded here.
 *
 *   <PanelSheetDialog open line={draft} uom="Set" currency="INR" onClose onApply={(panel) => …} />
 */
export default function PanelSheetDialog({ open, line, uom = "", currency = "INR", onClose, onApply }) {
  const [panel, setPanel] = useState(null);
  const [imported, setImported] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const fileRef = useRef(null);

  /* Copied once each time the dialog opens: a re-render of the line form behind it never resets
     what is being typed here. */
  const lineRef = useRef(line);
  lineRef.current = line;
  useEffect(() => {
    if (open && lineRef.current?.panel) { setPanel(structuredClone(lineRef.current.panel)); setImported(null); setError(null); }
    if (!open) setPanel(null);
  }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [open, onClose]);

  const calc = useMemo(() => (panel ? panelCalc(panel, line?.quantity) : null), [panel, line?.quantity]);
  if (!open || !panel) return null;
  const set = (k) => (e) => setPanel((p) => ({ ...p, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));

  const readWorkbook = async (file) => {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const res = await quotationsApi.importPanelWorkbook(file);
      const panels = res.data?.panels || [];
      if (!panels.length) throw new Error("No panel sheet was found in that workbook.");
      setImported({ fileName: res.data.fileName, panels, skipped: res.data.skipped || [] });
      if (panels.length === 1) load(panels[0]);
    } catch (e) { setError(e.message || "The workbook could not be read."); }
    finally { setBusy(false); if (fileRef.current) fileRef.current.value = ""; }
  };
  const load = (p) => {
    setPanel((cur) => ({ ...cur, title: cur.title || p.title, sheet: { ...p.sheet, title: p.title }, markupPct: p.pricing?.markupPct ?? cur.markupPct, roundTo: p.pricing?.roundTo ?? cur.roundTo, loadedFrom: p.sheetName }));
    setImported((x) => (x ? { ...x, chosen: p } : x));
  };

  const rate = calc?.calculatedRate ?? 0;
  const follow = panel.followCalculated !== false;
  const typed = Number(line?.rate) || 0;

  /* On document.body: the line form behind it slides in with a transform, which would make a
     fixed-position child scroll with the form instead of covering the screen. */
  return createPortal(
    <div className="psd-backdrop" role="dialog" aria-modal="true" aria-label="Panel cost sheet">
      <div className="psd">
        <header className="psd__head">
          <div>
            <span className="psd__eyebrow">Panel cost sheet · same formulas as the costing workbook</span>
            <h2>{panel.title || line?.productName || "Panel"}</h2>
          </div>
          <div className="psd__acts">
            <input ref={fileRef} type="file" accept=".xlsx,.xlsm" hidden onChange={(e) => readWorkbook(e.target.files?.[0])} />
            <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => fileRef.current?.click()}>
              <FileSpreadsheet size={14} /> {busy ? "Reading…" : "Load from costing workbook"}
            </button>
            <button type="button" className="li__icon" onClick={onClose} aria-label="Close"><X size={18} /></button>
          </div>
        </header>

        <div className="psd__body" style={{ "--cs-top": "0px" }}>
          {error && <div className="banner banner--warn" role="alert">{error}</div>}
          {imported && imported.panels.length > 1 && (
            <section className="psd-pick" aria-label="Panel sheets in the workbook">
              <strong>{imported.fileName}</strong> has {imported.panels.length} panel sheets — load one:
              <div className="psd-pick__list">
                {imported.panels.map((p) => (
                  <button key={p.sheetName} type="button" className={`psd-pick__item${imported.chosen?.sheetName === p.sheetName ? " is-on" : ""}`} onClick={() => load(p)}>
                    <b>{p.title}</b>
                    <span>{money(p.recalculated.unitPrice, currency)} recalculated{p.workbook.unitPrice != null && p.workbook.unitPrice !== p.recalculated.unitPrice ? ` · workbook said ${money(p.workbook.unitPrice, currency)}` : ""}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
          {imported?.chosen && <SheetReading panel={imported.chosen} skipped={imported.skipped} />}
          {imported?.chosen && (imported.chosen.differences.length > 0 || imported.chosen.notes.length > 0) && (
            <details className="psd-diff" open>
              <summary><AlertTriangle size={14} /> {imported.chosen.differences.length
                ? <>{imported.chosen.differences.length} correction{imported.chosen.differences.length === 1 ? "" : "s"} to the workbook in “{imported.chosen.title}” — the sheet below uses each line’s own quantity</>
                : <>Notes on “{imported.chosen.title}” — every line agrees with the workbook</>}</summary>
              <ul>
                {imported.chosen.differences.slice(0, 12).map((d) => <li key={`${d.row}${d.label}`}>Row {d.row} · {d.label}: {d.reasons.join("; ")}{d.workbook != null ? ` (${money(d.workbook, currency)} → ${money(d.recalculated, currency)})` : ""}</li>)}
                {imported.chosen.notes.map((n) => <li key={n}>{n}</li>)}
              </ul>
            </details>
          )}

          <section className="psd-bom" aria-label="Bill of material heading">
            <label className="s-field"><span>Title on the bill of material</span><input value={panel.title || ""} maxLength={120} onChange={set("title")} placeholder="e.g. 11kV VCB PANEL" /></label>
            <label className="s-field"><span>Feeder description</span><input value={panel.feederDescription || ""} maxLength={120} onChange={set("feederDescription")} placeholder="e.g. ICOG" /></label>
            <label className="s-field"><span>Feeder rating</span><input value={panel.feederRating || ""} maxLength={60} onChange={set("feederRating")} placeholder="e.g. 100A" /></label>
            <label className="psd-check"><input type="checkbox" checked={panel.printBom !== false} onChange={set("printBom")} /> Print its bill of material in the quotation</label>
          </section>

          <CostSheetEditor
            sheet={panel.sheet}
            onSheet={(sheet) => setPanel((p) => ({ ...p, sheet }))}
            pricing={{ markupPct: panel.markupPct, roundTo: panel.roundTo }}
            onPricing={(pr) => setPanel((p) => ({ ...p, markupPct: pr.markupPct, roundTo: pr.roundTo }))}
            quantity={Number(line?.quantity) || 1}
            uom={uom}
            showOtherHeads={false}
            footer={(
              <div className="psd-use">
                <span>Calculated price per {uom || "unit"}</span>
                <b className="num">{money(rate, currency)}</b>
                {follow
                  ? <small><CheckCircle2 size={12} /> The line is quoted at this price.</small>
                  : <small>The line is quoted at {money(typed, currency)} ({typed >= rate ? "+" : "−"}{money(Math.abs(typed - rate), currency)}).</small>}
              </div>
            )}
          />
        </div>

        <footer className="psd__foot">
          <span className="psd__sum">Calculated <b className="num">{money(rate, currency)}</b> per {uom || "unit"}{calc?.error ? ` — ${calc.error}` : ""}</span>
          <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
          {!follow && <button type="button" className="btn btn--ghost" onClick={() => onApply({ ...panel, followCalculated: true })}>Quote the calculated price</button>}
          <button type="button" className="btn btn--primary" disabled={Boolean(calc?.error)} onClick={() => onApply(panel)}>{follow ? "Apply — quote the calculated price" : "Apply the sheet"}</button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
