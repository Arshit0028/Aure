import { useMemo, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, Box, CheckCircle2, ChevronDown, ChevronRight, Copy, Layers, Plus, Settings2, Trash2, Zap } from "lucide-react";
import { normalizeSheet, computeSheet, sectionDefaults, ROUND_STEPS, DEFAULT_RATES, DEFAULT_CONSTANTS } from "../../lib/costSheetEngine.js";
import { fmtMoney } from "../primitives.jsx";
import "../../styles/cost-sheet.css";

/**
 * The panel cost sheet (round 67): the costing workbook's panel sheet and its Summary row as one
 * screen — enclosure (sheet steel by section), busbars, item groups, labour and margin — computed
 * live with the same engine the server saves with (lib/costSheetEngine.js).
 *
 *   <CostSheetEditor sheet={draft} onSheet={setDraft} pricing={{ markupPct, roundTo, otherHeads }}
 *     onPricing={…} quantity={2} uom="Set" readOnly={false} footer={…} />
 *
 * `sheet` is the draft as typed (numbers may be strings while typing); the editor normalises it
 * for the figures. `otherHeads` are per-unit amounts beside the sheet (overhead, transport …).
 */

export const newKey = () => `k${Math.random().toString(36).slice(2, 10)}`;
const num = (v) => { const n = Number(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : 0; };
const kg = (n) => `${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })} kg`;
const qtyFmt = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const OTHER_HEADS = [["manufacturing", "Manufacturing / machine"], ["overhead", "Factory overhead"], ["transport", "Transport / freight"], ["packing", "Packing"], ["testing", "Testing & certification"], ["other", "Other"]];
const ROUND_LABEL = { 0: "No rounding", 1: "₹1", 10: "₹10", 100: "₹100", 1000: "₹1,000" };

/** A blank group line / section / busbar, with a stable key for the screen. */
export const blankLine = () => ({ key: newKey(), itemKey: "", description: "", make: "", catalogueNo: "", qtyPer: 1, perSection: false, uom: "Nos", listPrice: "", discountPct: 0 });
const blankSection = (i) => ({ key: newKey(), label: "", width: 600, modules: 3, glandDepth: 300, ...sectionDefaults(i) });
const blankBar = () => ({ key: newKey(), label: "Busbar", material: "AL", phases: 3, runs: 1, width: 50, thickness: 10, spanAll: true, span: [], heightMultiple: 0, extraMm: 0, qty: 1, discountPct: 0, make: "" });
const blankGroup = (code) => ({ key: newKey(), code, title: "", count: 1, include: true, lines: [blankLine()] });

/** A draft the screen can edit: every list item has a key (imported and saved sheets keep theirs). */
export function editableSheet(sheet) {
  const s = normalizeSheet(sheet || {});
  return s;
}

function safeNormalize(draft) {
  try { return { sheet: normalizeSheet(draft), error: null }; } catch (e) { return { sheet: normalizeSheet({}), error: e.message }; }
}

const N = ({ value, onChange, ro, className = "cs-in-s", label, step }) => (
  <input className={`input cs-num ${className}`} inputMode="decimal" value={value ?? ""} disabled={ro} aria-label={label} step={step}
    onChange={(e) => onChange(e.target.value)} />
);
const T = ({ value, onChange, ro, className = "", label, placeholder, maxLength = 200 }) => (
  <input className={`input ${className}`} value={value ?? ""} disabled={ro} aria-label={label} placeholder={placeholder} maxLength={maxLength} onChange={(e) => onChange(e.target.value)} />
);
/* A description that may run to several lines (a bill of material prints them as written):
   grows with its text; Enter starts a new line. */
const D = ({ value, onChange, ro, className = "", label, placeholder, maxLength = 600 }) => (
  <textarea className={`input cs-ta ${className}`} value={value ?? ""} disabled={ro} aria-label={label} placeholder={placeholder} maxLength={maxLength}
    rows={Math.min(8, Math.max(1, String(value ?? "").split("\n").length))} onChange={(e) => onChange(e.target.value)} />
);

export default function CostSheetEditor({ sheet: draft, onSheet, pricing = {}, onPricing, quantity = 1, uom = "", readOnly = false, footer = null, toolbar = null, showOtherHeads = true }) {
  const ro = readOnly;
  const { sheet, error } = useMemo(() => safeNormalize(draft), [draft]);
  const result = useMemo(() => computeSheet(sheet, { quantity, markupPct: pricing.markupPct, roundTo: pricing.roundTo, otherHeads: showOtherHeads ? OTHER_HEADS.reduce((t, [k]) => t + num(pricing.otherHeads?.[k]), 0) : 0 }), [sheet, quantity, pricing, showOtherHeads]);
  const [showRates, setShowRates] = useState(false);
  const [closed, setClosed] = useState(() => new Set((draft?.groups || []).filter((g, i, all) => g.include === false || all.length > 8).map((g) => g.key)));
  const [flash, setFlash] = useState(null);

  /** Changes go through a copy: the draft the parent holds is never mutated. */
  const edit = (fn) => { const next = structuredClone(draft); fn(next); onSheet(next); };
  const warnAt = useMemo(() => new Set(result.warnings.flatMap((w) => String(w.where || "").split(" "))), [result.warnings]);
  const go = (where) => {
    const first = String(where || "").split(" ")[0];
    const [kind, a, b] = first.split(":");
    if (kind === "line") setClosed((c) => { const n = new Set(c); n.delete(a); return n; });
    const id = kind === "line" ? `cs-line-${a}-${b}` : kind === "busbar" ? `cs-busbar-${a}` : kind === "section" ? `cs-section-${a}` : `cs-${kind}`;
    setFlash(id);
    setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "center" }), 30);
    setTimeout(() => setFlash(null), 1800);
  };
  const enc = draft?.enclosure || {};
  const sections = enc.sections || [];
  const secLabel = (s, i) => s.label || `S${i + 1}`;
  const gross = result.enclosure.amount + result.busbars.amount;
  const rowClass = (id, where) => `${warnAt.has(where) ? "cs-row-warn" : ""}${flash === id ? " cs-flash" : ""}`;

  return (
    <div className={`cs${ro ? " cs-ro" : ""}`}>
      <div className="cs-main">
        <div className="cs-strip" aria-label="Cost sheet figures">
          <span>Raw material <b>{fmtMoney(result.rmCost)}</b></span>
          <span>Cost <b>{fmtMoney(result.unitCost)}</b></span>
          <span>Price <b>{fmtMoney(result.unitPrice)}</b></span>
          <span>Total <b>{fmtMoney(result.total)}</b></span>
          <span className={result.gain >= 0 ? "cs-gain" : "cs-loss"}>Gain {result.gainPctOnPrice}%</span>
          {result.warnings.length > 0 && <span className="cs-note--warn"><AlertTriangle size={12} /> {result.warnings.length} to check</span>}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => document.getElementById("cs-summary")?.scrollIntoView({ behavior: "smooth", block: "start" })}>{ro ? "Summary" : "Summary & save"}</button>
        </div>
        <div className="cs-bar">
          <label className="cs-bar__title"><span className="sr-only">Panel name</span>
            <input className="input" value={draft?.title ?? ""} disabled={ro} maxLength={120} placeholder="Panel name, e.g. MAIN LT PANEL" aria-label="Panel name" onChange={(e) => edit((s) => { s.title = e.target.value; })} />
          </label>
          {toolbar}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setShowRates((v) => !v)} aria-expanded={showRates}><Settings2 size={14} /> Rates &amp; constants</button>
        </div>
        {error && <div className="banner banner--warn" role="alert">{error}</div>}

        {showRates && (
          <section className="cs-card" id="cs-rates">
            <div className="cs-card__head"><h3><Settings2 size={15} /> Rates &amp; constants</h3><span className="cs-note">Used by the enclosure and busbar calculators on this sheet</span></div>
            <div className="cs-card__body">
              <div className="cs-fields">
                {[["steelPerKg", "Sheet steel ₹/kg"], ["baseFramePerKg", "Base frame ₹/kg"], ["aluminiumPerKg", "Aluminium ₹/kg"], ["copperPerKg", "Copper ₹/kg"]].map(([k, l]) => (
                  <label key={k} className="cs-f">{l}<N value={draft?.rates?.[k] ?? DEFAULT_RATES[k]} ro={ro} className="" label={l} onChange={(v) => edit((s) => { s.rates = { ...(s.rates || {}), [k]: v }; })} /></label>
                ))}
                {[["steelDensity", "Steel density g/cm³", ""], ["aluminiumDensity", "Aluminium density g/cm³", "Pure EC-grade aluminium is 2.70; the workbook used 2.8"], ["copperDensity", "Copper density g/cm³", ""]].map(([k, l, hint]) => (
                  <label key={k} className="cs-f">{l}<N value={draft?.constants?.[k] ?? DEFAULT_CONSTANTS[k]} ro={ro} className="" label={l} onChange={(v) => edit((s) => { s.constants = { ...(s.constants || {}), [k]: v }; })} />{hint && <small>{hint}</small>}</label>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* Enclosure */}
        <section className={`cs-card${enc.include === false ? " cs-card--off" : ""}`} id="cs-enclosure">
          <div className="cs-card__head">
            <h3><Box size={15} /> Enclosure</h3>
            <label className="cs-toggle cs-only-edit"><input type="checkbox" checked={enc.include !== false} disabled={ro} onChange={(e) => edit((s) => { s.enclosure.include = e.target.checked; })} /> Counted</label>
            <span className="cs-calc">{kg(result.enclosure.sheetKg)} sheet · {kg(result.enclosure.baseKg)} base</span>
            <span className="cs-sum">{fmtMoney(result.enclosure.amount)}</span>
          </div>
          <div className="cs-card__body">
            <div className="cs-fields">
              <label className="cs-f cs-f--wide">Description<D value={enc.description} ro={ro} label="Enclosure description" maxLength={1200} onChange={(v) => edit((s) => { s.enclosure.description = v; })} /></label>
              <label className="cs-f">Make<T value={enc.make} ro={ro} label="Enclosure make" maxLength={60} onChange={(v) => edit((s) => { s.enclosure.make = v; })} /></label>
              <label className="cs-f">Height H (mm)<N value={enc.height} ro={ro} className="" label="Height" onChange={(v) => edit((s) => { s.enclosure.height = v; })} /></label>
              <label className="cs-f">Depth W (mm)<N value={enc.depth} ro={ro} className="" label="Depth" onChange={(v) => edit((s) => { s.enclosure.depth = v; })} /></label>
              <label className="cs-f">Discount %<N value={enc.discountPct ?? 0} ro={ro} className="" label="Enclosure discount" onChange={(v) => edit((s) => { s.enclosure.discountPct = v; })} /></label>
            </div>
            <details className="cs-only-edit">
              <summary className="cs-note">Sheet thicknesses and base frame — {enc.thickness ? Object.values(enc.thickness).join(" / ") : "2 / 2 / 2 / 1.6 / 3"} mm · base {enc.baseWidth ?? 155} mm × {enc.baseThickness ?? 1} mm</summary>
              <div className="cs-fields" style={{ marginTop: 8 }}>
                {[["shell", "Top, bottom & sides (mm)"], ["partition", "Vertical partitions (mm)"], ["door", "Door / cover (mm)"], ["shelf", "Horizontal partitions (mm)"], ["gland", "Gland plate (mm)"]].map(([k, l]) => (
                  <label key={k} className="cs-f">{l}<N value={enc.thickness?.[k] ?? ""} ro={ro} className="" label={l} onChange={(v) => edit((s) => { s.enclosure.thickness = { ...(s.enclosure.thickness || {}), [k]: v }; })} /></label>
                ))}
                <label className="cs-f">Base developed width B (mm)<N value={enc.baseWidth ?? 155} ro={ro} className="" label="Base width" onChange={(v) => edit((s) => { s.enclosure.baseWidth = v; })} /><small>75 + 40 + 40 in the workbook</small></label>
                <label className="cs-f">Base thickness (mm)<N value={enc.baseThickness ?? 1} ro={ro} className="" label="Base thickness" onChange={(v) => edit((s) => { s.enclosure.baseThickness = v; })} /><small>The workbook formula has none (= 1 mm)</small></label>
                <label className="cs-f">Extra base length R (mm)<N value={enc.baseExtra ?? 0} ro={ro} className="" label="R" onChange={(v) => edit((s) => { s.enclosure.baseExtra = v; })} /></label>
                <label className="cs-f">Extra partitions O<N value={enc.extraPartitions ?? 0} ro={ro} className="" label="O" onChange={(v) => edit((s) => { s.enclosure.extraPartitions = v; })} /></label>
                <label className="cs-f">Door factor F<N value={enc.doorFactor ?? 1} ro={ro} className="" label="F" onChange={(v) => edit((s) => { s.enclosure.doorFactor = v; })} /></label>
              </div>
            </details>
            <div className="cs-table-wrap">
              <table className="cs-table">
                <thead><tr><th>Section</th><th className="r">Width (mm)</th><th className="r">Modules</th><th className="r">Gland depth</th><th className="r" title="Side sheets: 2 for the first section, 1 for the second, 0.35 after — 1.35 where a shipping split starts">Side factor</th><th title="A vertical partition between this section and the one before">Partition</th><th className="r">Sheet</th><th className="r">Base</th><th className="cs-only-edit" /></tr></thead>
                <tbody>
                  {sections.map((x, i) => (
                    <tr key={x.key} id={`cs-section-${x.key}`} className={rowClass(`cs-section-${x.key}`, `section:${x.key}`)}>
                      <td><T value={x.label} ro={ro} className="cs-in-xs" label={`Section ${i + 1} label`} placeholder={`S${i + 1}`} maxLength={40} onChange={(v) => edit((s) => { s.enclosure.sections[i].label = v; })} /></td>
                      <td className="r"><N value={x.width} ro={ro} label={`Section ${i + 1} width`} onChange={(v) => edit((s) => { s.enclosure.sections[i].width = v; })} /></td>
                      <td className="r"><N value={x.modules} ro={ro} className="cs-in-xs" label={`Section ${i + 1} modules`} onChange={(v) => edit((s) => { s.enclosure.sections[i].modules = v; })} /></td>
                      <td className="r"><N value={x.glandDepth} ro={ro} label={`Section ${i + 1} gland depth`} onChange={(v) => edit((s) => { s.enclosure.sections[i].glandDepth = v; })} /></td>
                      <td className="r"><N value={x.sideFactor} ro={ro} className="cs-in-xs" label={`Section ${i + 1} side factor`} onChange={(v) => edit((s) => { s.enclosure.sections[i].sideFactor = v; })} /></td>
                      <td><input type="checkbox" checked={Boolean(x.sectionPartition)} disabled={ro} aria-label={`Section ${i + 1} partition`} onChange={(e) => edit((s) => { s.enclosure.sections[i].sectionPartition = e.target.checked; })} /></td>
                      <td className="r cs-calc">{kg(result.enclosure.sections[i]?.sheetKg)}</td>
                      <td className="r cs-calc">{kg(result.enclosure.sections[i]?.baseKg)}</td>
                      <td className="cs-only-edit">
                        <span className="cs-acts">
                          <button type="button" className="cs-icon" title="Duplicate" aria-label={`Duplicate section ${i + 1}`} disabled={ro} onClick={() => edit((s) => { s.enclosure.sections.splice(i + 1, 0, { ...structuredClone(x), key: newKey(), ...sectionDefaults(i + 1), label: "" }); })}><Copy size={13} /></button>
                          <button type="button" className="cs-icon" title="Remove" aria-label={`Remove section ${i + 1}`} disabled={ro} onClick={() => edit((s) => { s.enclosure.sections.splice(i, 1); (s.busbars?.lines || []).forEach((b) => { b.span = (b.span || []).filter((k) => k !== x.key); }); })}><Trash2 size={13} /></button>
                        </span>
                      </td>
                    </tr>
                  ))}
                  {sections.length > 0 && (
                    <tr><td className="cs-strong">{sections.length} sections</td><td className="r cs-calc">{qtyFmt(sections.reduce((t, x) => t + num(x.width), 0))} mm</td><td colSpan={4} /><td className="r cs-strong cs-n">{kg(result.enclosure.sheetKg)}</td><td className="r cs-strong cs-n">{kg(result.enclosure.baseKg)}</td><td className="cs-only-edit" /></tr>
                  )}
                </tbody>
              </table>
            </div>
            {!ro && <div className="cs-add"><button type="button" className="btn btn--ghost btn--sm" onClick={() => edit((s) => { s.enclosure.sections = [...(s.enclosure.sections || []), blankSection((s.enclosure.sections || []).length)]; })}><Plus size={13} /> Add a section</button></div>}
            <p className="cs-note">Sheet steel {kg(result.enclosure.sheetKg)} × {fmtMoney(sheet.rates.steelPerKg)}/kg = {fmtMoney(result.enclosure.sheetAmount)} · base frame {kg(result.enclosure.baseKg)} × {fmtMoney(sheet.rates.baseFramePerKg)}/kg = {fmtMoney(result.enclosure.baseAmount)}. Each section is rounded up to a whole kg, as in the workbook.</p>
          </div>
        </section>

        {/* Busbars */}
        <section className={`cs-card${draft?.busbars?.include === false ? " cs-card--off" : ""}`} id="cs-busbars">
          <div className="cs-card__head">
            <h3><Zap size={15} /> Busbars</h3>
            <label className="cs-toggle cs-only-edit"><input type="checkbox" checked={draft?.busbars?.include !== false} disabled={ro} onChange={(e) => edit((s) => { s.busbars = { ...(s.busbars || { lines: [] }), include: e.target.checked }; })} /> Counted</label>
            <span className="cs-calc">{result.busbars.kg.AL ? `Al ${kg(result.busbars.kg.AL)}` : ""}{result.busbars.kg.AL && result.busbars.kg.CU ? " · " : ""}{result.busbars.kg.CU ? `Cu ${kg(result.busbars.kg.CU)}` : ""}</span>
            <span className="cs-sum">{fmtMoney(result.busbars.amount)}</span>
          </div>
          <div className="cs-card__body">
            {(draft?.busbars?.lines || []).length > 0 && (
              <div className="cs-table-wrap">
                <table className="cs-table">
                  <thead><tr><th>Busbar</th><th>Metal</th><th className="r" title="Bars across (phases + neutral)">Bars</th><th className="r">Runs</th><th className="r">W × T (mm)</th><th>Length = sections + n × H + mm</th><th className="r">Length</th><th className="r">kg / set</th><th className="r">₹ / set</th><th className="r">Sets</th><th className="r">Disc %</th><th className="r">Amount</th><th className="cs-only-edit" /></tr></thead>
                  <tbody>
                    {draft.busbars.lines.map((b, i) => {
                      const out = result.busbars.lines[i] || {};
                      return (
                        <tr key={b.key} id={`cs-busbar-${b.key}`} className={rowClass(`cs-busbar-${b.key}`, `busbar:${b.key}`)}>
                          <td><T value={b.label} ro={ro} className="cs-in-m" label={`Busbar ${i + 1} name`} maxLength={120} onChange={(v) => edit((s) => { s.busbars.lines[i].label = v; })} /></td>
                          <td><select className="input cs-in-xs" value={b.material} disabled={ro} aria-label={`Busbar ${i + 1} metal`} onChange={(e) => edit((s) => { s.busbars.lines[i].material = e.target.value; })}><option value="AL">Al</option><option value="CU">Cu</option></select></td>
                          <td className="r"><N value={b.phases} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} bars`} onChange={(v) => edit((s) => { s.busbars.lines[i].phases = v; })} /></td>
                          <td className="r"><N value={b.runs} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} runs`} onChange={(v) => edit((s) => { s.busbars.lines[i].runs = v; })} /></td>
                          <td className="r"><span className="cs-acts"><N value={b.width} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} width`} onChange={(v) => edit((s) => { s.busbars.lines[i].width = v; })} />×<N value={b.thickness} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} thickness`} onChange={(v) => edit((s) => { s.busbars.lines[i].thickness = v; })} /></span></td>
                          <td>
                            <div className="cs-span">
                              <button type="button" className={`cs-chip${b.spanAll ? " is-on" : ""}`} disabled={ro} aria-pressed={Boolean(b.spanAll)} onClick={() => edit((s) => { s.busbars.lines[i].spanAll = !b.spanAll; })}>All</button>
                              {!b.spanAll && sections.map((x, si) => {
                                const on = (b.span || []).includes(x.key);
                                return <button key={x.key} type="button" className={`cs-chip${on ? " is-on" : ""}`} disabled={ro} aria-pressed={on} title={`${secLabel(x, si)}: ${x.width} mm`} onClick={() => edit((s) => { const sp = new Set(s.busbars.lines[i].span || []); if (on) sp.delete(x.key); else sp.add(x.key); s.busbars.lines[i].span = sections.map((y) => y.key).filter((k) => sp.has(k)); })}>{secLabel(x, si)}</button>;
                              })}
                              <span className="cs-note">+</span><N value={b.heightMultiple} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} height multiple`} onChange={(v) => edit((s) => { s.busbars.lines[i].heightMultiple = v; })} /><span className="cs-note">× H +</span>
                              <N value={b.extraMm} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} extra mm`} onChange={(v) => edit((s) => { s.busbars.lines[i].extraMm = v; })} /><span className="cs-note">mm</span>
                            </div>
                            {!b.spanAll && (b.span || []).length > 0 && (b.span || []).length < sections.length && <div className="cs-note cs-note--warn">Runs through {(b.span || []).length} of {sections.length} sections</div>}
                          </td>
                          <td className="r cs-calc">{qtyFmt(out.lengthMm)} mm</td>
                          <td className="r cs-calc">{qtyFmt(out.weightKg)}</td>
                          <td className="r cs-calc">{fmtMoney(out.unitPrice)}</td>
                          <td className="r"><N value={b.qty} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} sets`} onChange={(v) => edit((s) => { s.busbars.lines[i].qty = v; })} /></td>
                          <td className="r"><N value={b.discountPct} ro={ro} className="cs-in-xs" label={`Busbar ${i + 1} discount`} onChange={(v) => edit((s) => { s.busbars.lines[i].discountPct = v; })} /></td>
                          <td className="r cs-n cs-strong">{fmtMoney(out.amount)}</td>
                          <td className="cs-only-edit"><span className="cs-acts">
                            <button type="button" className="cs-icon" title="Duplicate" aria-label={`Duplicate busbar ${i + 1}`} disabled={ro} onClick={() => edit((s) => { s.busbars.lines.splice(i + 1, 0, { ...structuredClone(b), key: newKey() }); })}><Copy size={13} /></button>
                            <button type="button" className="cs-icon" title="Remove" aria-label={`Remove busbar ${i + 1}`} disabled={ro} onClick={() => edit((s) => { s.busbars.lines.splice(i, 1); })}><Trash2 size={13} /></button>
                          </span></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {!ro && <div className="cs-add"><button type="button" className="btn btn--ghost btn--sm" onClick={() => edit((s) => { s.busbars = { include: s.busbars?.include !== false, lines: [...(s.busbars?.lines || []), blankBar()] }; })}><Plus size={13} /> Add a busbar</button></div>}
            <p className="cs-note">kg = bars × runs × width × thickness × length × density; the price per set = kg × ₹/kg rounded up to the rupee (Al {fmtMoney(sheet.rates.aluminiumPerKg)}/kg at {sheet.constants.aluminiumDensity}, Cu {fmtMoney(sheet.rates.copperPerKg)}/kg at {sheet.constants.copperDensity}).</p>
          </div>
        </section>

        {/* Item groups */}
        {(draft?.groups || []).map((g, gi) => {
          const out = result.groups[gi] || { lines: [], amount: 0 };
          const isClosed = closed.has(g.key);
          const toggle = () => setClosed((c) => { const n = new Set(c); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; });
          return (
            <section key={g.key} className={`cs-card${g.include === false ? " cs-card--off" : ""}`} id={`cs-group-${g.key}`}>
              <div className="cs-card__head">
                <button type="button" className="cs-collapse" onClick={toggle} aria-expanded={!isClosed} aria-label={isClosed ? `Open ${g.title || "group"}` : `Close ${g.title || "group"}`}>{isClosed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}</button>
                <T value={g.code} ro={ro} className="cs-gcode" label="Group code" placeholder="C" maxLength={6} onChange={(v) => edit((s) => { s.groups[gi].code = v; })} />
                <T value={g.title} ro={ro} className="cs-gtitle" label="Group title" placeholder="e.g. 100A TP feeders for DB-1F…" onChange={(v) => edit((s) => { s.groups[gi].title = v; })} />
                <span className="cs-note" title="How many of this group (feeders, incomers …)">count ×</span>
                <N value={g.count} ro={ro} className="cs-gcount" label={`${g.title || "Group"} count`} onChange={(v) => edit((s) => { s.groups[gi].count = v; })} />
                <label className="cs-toggle cs-only-edit"><input type="checkbox" checked={g.include !== false} disabled={ro} onChange={(e) => edit((s) => { s.groups[gi].include = e.target.checked; })} /> Counted</label>
                <span className="cs-note">{g.lines.length} line{g.lines.length === 1 ? "" : "s"}</span>
                <span className="cs-sum">{g.include === false ? <span className="cs-note">not counted · {fmtMoney(out.amount)}</span> : fmtMoney(out.amount)}</span>
                {!ro && (
                  <span className="cs-acts">
                    <button type="button" className="cs-icon" title="Move up" aria-label="Move group up" disabled={gi === 0} onClick={() => edit((s) => { const [x] = s.groups.splice(gi, 1); s.groups.splice(gi - 1, 0, x); })}><ArrowUp size={13} /></button>
                    <button type="button" className="cs-icon" title="Move down" aria-label="Move group down" disabled={gi === draft.groups.length - 1} onClick={() => edit((s) => { const [x] = s.groups.splice(gi, 1); s.groups.splice(gi + 1, 0, x); })}><ArrowDown size={13} /></button>
                    <button type="button" className="cs-icon" title="Duplicate the group" aria-label="Duplicate group" onClick={() => edit((s) => { const c = structuredClone(g); c.key = newKey(); c.lines = c.lines.map((l) => ({ ...l, key: newKey() })); s.groups.splice(gi + 1, 0, c); })}><Copy size={13} /></button>
                    <button type="button" className="cs-icon" title="Remove the group" aria-label="Remove group" onClick={() => { if (g.lines.length < 2 || window.confirm(`Remove "${g.title || "this group"}" and its ${g.lines.length} lines?`)) edit((s) => { s.groups.splice(gi, 1); }); }}><Trash2 size={13} /></button>
                  </span>
                )}
              </div>
              {!isClosed && (
                <div className="cs-card__body">
                  {g.lines.length > 0 && (
                    <div className="cs-table-wrap">
                      <table className="cs-table">
                        <thead><tr><th>#</th><th>Type</th><th>Description</th><th className="r" title="Per group unit">Qty / unit</th><th title="Multiplied by the number of enclosure sections">× sect.</th><th className="r">Qty</th><th>UOM</th><th className="r">List price</th><th className="r">Disc %</th><th className="r">Amount</th><th>Make</th><th>Catalogue no.</th><th className="cs-only-edit" /></tr></thead>
                        <tbody>
                          {g.lines.map((l, li) => {
                            const o = out.lines[li] || {};
                            const id = `cs-line-${g.key}-${l.key}`;
                            const set = (k) => (v) => edit((s) => { s.groups[gi].lines[li][k] = v; });
                            return (
                              <tr key={l.key} id={id} className={rowClass(id, `line:${g.key}:${l.key}`)}>
                                <td className="cs-calc">{li + 1}</td>
                                <td><T value={l.itemKey} ro={ro} className="cs-in-s" label={`Line ${li + 1} type`} placeholder="MCCB" maxLength={40} onChange={set("itemKey")} /></td>
                                <td><D value={l.description} ro={ro} className="cs-in-l" label={`Line ${li + 1} description`} maxLength={600} onChange={set("description")} /></td>
                                <td className="r"><N value={l.qtyPer} ro={ro} className="cs-in-xs" label={`Line ${li + 1} quantity per unit`} onChange={set("qtyPer")} /></td>
                                <td><input type="checkbox" checked={Boolean(l.perSection)} disabled={ro} aria-label={`Line ${li + 1} per section`} onChange={(e) => edit((s) => { s.groups[gi].lines[li].perSection = e.target.checked; })} /></td>
                                <td className="r cs-calc" title={`${qtyFmt(l.qtyPer)} × ${qtyFmt(g.count)}${l.perSection ? ` × ${sections.length} sections` : ""}`}>{qtyFmt(o.qty)}</td>
                                <td><T value={l.uom} ro={ro} className="cs-in-xs" label={`Line ${li + 1} unit`} maxLength={20} onChange={set("uom")} /></td>
                                <td className="r"><N value={l.listPrice} ro={ro} className="cs-in-m" label={`Line ${li + 1} list price`} onChange={set("listPrice")} /></td>
                                <td className="r"><N value={l.discountPct} ro={ro} className="cs-in-xs" label={`Line ${li + 1} discount`} onChange={set("discountPct")} /></td>
                                <td className="r cs-n cs-strong" title={`Net rate ${fmtMoney(o.net)} × ${qtyFmt(o.qty)}`}>{fmtMoney(o.amount)}</td>
                                <td><T value={l.make} ro={ro} className="cs-in-s" label={`Line ${li + 1} make`} maxLength={80} onChange={set("make")} /></td>
                                <td><T value={l.catalogueNo} ro={ro} className="cs-in-cat" label={`Line ${li + 1} catalogue number`} maxLength={60} onChange={set("catalogueNo")} /></td>
                                <td className="cs-only-edit"><span className="cs-acts">
                                  <button type="button" className="cs-icon" title="Move up" aria-label={`Move line ${li + 1} up`} disabled={ro || li === 0} onClick={() => edit((s) => { const [x] = s.groups[gi].lines.splice(li, 1); s.groups[gi].lines.splice(li - 1, 0, x); })}><ArrowUp size={13} /></button>
                                  <button type="button" className="cs-icon" title="Duplicate" aria-label={`Duplicate line ${li + 1}`} disabled={ro} onClick={() => edit((s) => { s.groups[gi].lines.splice(li + 1, 0, { ...structuredClone(l), key: newKey() }); })}><Copy size={13} /></button>
                                  <button type="button" className="cs-icon" title="Remove" aria-label={`Remove line ${li + 1}`} disabled={ro} onClick={() => edit((s) => { s.groups[gi].lines.splice(li, 1); })}><Trash2 size={13} /></button>
                                </span></td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {!ro && <div className="cs-add"><button type="button" className="btn btn--ghost btn--sm" onClick={() => edit((s) => { s.groups[gi].lines.push(blankLine()); })}><Plus size={13} /> Add a line</button></div>}
                </div>
              )}
            </section>
          );
        })}
        {!ro && (
          <div className="cs-add">
            <button type="button" className="btn btn--ghost" onClick={() => edit((s) => { const code = String.fromCharCode(65 + Math.min(25, (s.groups || []).length + 2)); s.groups = [...(s.groups || []), blankGroup(code)]; })}><Layers size={14} /> Add a group</button>
            {(draft?.groups || []).length > 3 && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setClosed(new Set())}>Open all groups</button>}
            {(draft?.groups || []).length > 3 && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setClosed(new Set((draft?.groups || []).map((g) => g.key)))}>Close all groups</button>}
          </div>
        )}
      </div>

      <aside className="cs-side">
        <div className="cs-summary" id="cs-summary">
          <h3>Summary — per {uom || "unit"}</h3>
          <dl className="cs-dl">
            <dt>Enclosure</dt><dd>{fmtMoney(result.enclosure.amount)}</dd>
            <dt>Busbars</dt><dd>{fmtMoney(result.busbars.amount)}</dd>
            <dt>Items</dt><dd>{fmtMoney(result.rmCost - gross)}</dd>
            <dt className="cs-sub">Raw material</dt><dd className="cs-sub">{fmtMoney(result.rmCost)}</dd>
          </dl>
          <div className="cs-pricing">
            <label className="cs-f">Labour days<N value={draft?.labour?.days ?? ""} ro={ro} className="" label="Labour days" onChange={(v) => edit((s) => { s.labour = { ...(s.labour || {}), days: v }; })} /></label>
            <label className="cs-f">₹ per day<N value={draft?.labour?.ratePerDay ?? ""} ro={ro} className="" label="Labour rate per day" onChange={(v) => edit((s) => { s.labour = { ...(s.labour || {}), ratePerDay: v }; })} /></label>
          </div>
          {onPricing && showOtherHeads && (
            <details className="cs-only-edit" open={OTHER_HEADS.some(([k]) => num(pricing.otherHeads?.[k]) > 0)}>
              <summary className="cs-note">Other heads per unit{result.otherHeads ? ` — ${fmtMoney(result.otherHeads)}` : ""}</summary>
              <div className="cs-pricing" style={{ marginTop: 6 }}>
                {OTHER_HEADS.map(([k, l]) => <label key={k} className="cs-f">{l}<N value={pricing.otherHeads?.[k] ?? ""} ro={ro} className="" label={l} onChange={(v) => onPricing({ ...pricing, otherHeads: { ...(pricing.otherHeads || {}), [k]: v } })} /></label>)}
              </div>
            </details>
          )}
          <dl className="cs-dl">
            <dt>Labour</dt><dd>{fmtMoney(result.labour)}</dd>
            {result.otherHeads > 0 && <><dt>Other heads</dt><dd>{fmtMoney(result.otherHeads)}</dd></>}
            <dt className="cs-sub">Cost</dt><dd className="cs-sub">{fmtMoney(result.unitCost)}</dd>
          </dl>
          {onPricing && (
            <div className="cs-pricing">
              <label className="cs-f">Margin on cost %<N value={pricing.markupPct ?? ""} ro={ro} className="" label="Margin on cost" onChange={(v) => onPricing({ ...pricing, markupPct: v })} /></label>
              <label className="cs-f">Round price up to
                <select className="input" value={pricing.roundTo ?? 100} disabled={ro} onChange={(e) => onPricing({ ...pricing, roundTo: Number(e.target.value) })}>
                  {ROUND_STEPS.map((x) => <option key={x} value={x}>{ROUND_LABEL[x]}</option>)}
                </select>
              </label>
            </div>
          )}
          <dl className="cs-dl">
            <dt>Price per {uom || "unit"}</dt><dd className="cs-strong">{fmtMoney(result.unitPrice)}</dd>
            <dt>Quantity</dt><dd>{qtyFmt(result.quantity)} {uom}</dd>
            <dt className="cs-total">Total</dt><dd className="cs-total">{fmtMoney(result.total)}</dd>
            <dt>{result.gain >= 0 ? "Gain" : "Loss"}</dt><dd className={result.gain >= 0 ? "cs-gain" : "cs-loss"}>{fmtMoney(result.gain)}</dd>
            <dt title="Gain as a share of the selling price">Gain on price</dt><dd className={result.gain >= 0 ? "cs-gain" : "cs-loss"}>{result.gainPctOnPrice}%</dd>
            {result.effectiveMarkupPct !== result.markupPct && <><dt title="After rounding the price up">Markup achieved</dt><dd>{result.effectiveMarkupPct}%</dd></>}
          </dl>
          <p className="cs-words">{result.totalInWords}</p>
          {footer}
        </div>
        {result.warnings.length > 0 ? (
          <div className="cs-warns" role="status">
            <h4><AlertTriangle size={14} /> {result.warnings.length} point{result.warnings.length === 1 ? "" : "s"} to check</h4>
            <ul>{result.warnings.map((w, i) => <li key={i}><button type="button" onClick={() => go(w.where)}>{w.message}</button></li>)}</ul>
          </div>
        ) : (
          <div className="cs-ok"><CheckCircle2 size={14} /> Every counted line has a price; no catalogue number is priced two ways.</div>
        )}
      </aside>
    </div>
  );
}

/** What a saved version's sheet, heads and pricing become in the editor. */
export function fromVersion(v) {
  const heads = Object.fromEntries(OTHER_HEADS.map(([k]) => [k, String(v?.heads?.find((h) => h.key === k)?.amount || "")]).filter(([, x]) => x && x !== "0"));
  return { sheet: editableSheet(v?.sheet), pricing: { markupPct: String(v?.markupPct ?? 10), roundTo: v?.roundTo ?? 100, otherHeads: heads } };
}
export const OTHER_HEAD_KEYS = OTHER_HEADS.map(([k]) => k);
