import { useState } from "react";
import { GitBranch, Check, X, Plus, Trash2, ListChecks, Sparkles, CheckCircle2, AlertTriangle, Layers } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { api } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { Panel, Skeleton, fmtNum } from "./primitives.jsx";
import ItemSearch from "./ItemSearch.jsx";
import ItemChooser from "./ItemChooser.jsx";
import ItemCell from "./ItemCell.jsx";
import { downloadXlsx } from "../lib/downloadXlsx.js";
import "../styles/costing.css";

/**
 * This work order's BOM against the BOM revision it was planned from (round 99: it used to be the
 * product's default BOM — for a work order on a customer's own BOM, somebody else's BOM).
 *
 * Supports both:
 *   1. AI Free-Format BOM Upload (any Excel / CSV / PDF — no rigid template): AI reads the file,
 *      auto-matches every line against the active plant's Item Master by SKU and item name,
 *      handles duplicates cleanly, attaches to the WO in one step, and auto-syncs OrderPackage.
 *   2. Manual editing / change-order proposal & approval workflow.
 */
const BADGE = { ADDED: ["Added", "cr-pill--new"], CHANGED: ["Changed", "cr-pill--warn"], REMOVED: ["Removed", "cr-pill--bad"], SAME: ["As planned", "cr-pill--muted"] };

const MATCH_LABEL = {
  EXACT_SKU: ["Exact SKU", "cr-pill--ok"],
  NORMALISED_SKU: ["Code Match", "cr-pill--ok"],
  EXACT_NAME: ["Item Name", "cr-pill--ok"],
  EXACT_NAME_DEDUPED: ["Name · Deduped", "cr-pill--new"],
  PLANT_ALIAS: ["Plant Alias", "cr-pill--ok"],
  FUZZY_NAME: ["Name Match", "cr-pill--new"],
  AI_NAME_MATCH: ["AI Matched", "cr-pill--new"],
  MANUAL_PICK: ["Selected", "cr-pill--ok"],
  UNMATCHED: ["Unmatched", "cr-pill--warn"],
};

/**
 * `bar`: the compact form shown above the work order's Components table — the
 * table itself carries the standard-vs-order column, so the BOM appears once.
 * `view`: the BOM view already loaded by the page (then `onChanged` reloads it).
 * `viewLoading`: the page is loading that view — wait for it rather than fetch a
 * second copy while the page's is on its way (round 117).
 */
export default function WorkOrderBomPanel({ woId, onChanged, view = null, viewLoading, bar = false }) {
  const { can } = useAuth();
  const toast = useToast();
  const fromPage = viewLoading !== undefined;
  const own = useResource(view || fromPage ? null : `/bom-engineering/work-orders/${woId}/bom`);
  const v = view || own.data;
  const loading = fromPage ? Boolean(viewLoading) && !view : !view && own.loading;
  const reload = view ? () => {} : own.reload;
  const [edit, setEdit] = useState(null); // { rows:[{item, sku, name, requiredQty}], reason, source }
  const [aiPreview, setAiPreview] = useState(null); // { file, summary, mergedDuplicates, skipped, rows, autoCreateMissing, qtyMode, lastFile }
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState(null);
  const [aiUploading, setAiUploading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [note, setNote] = useState("");
  /* Production & design can upload/attach a BOM on a work order. */
  const mayPropose = can("production.create");
  const mayAiUpload = can("production.create", "design.create", "design.update");
  const mayApprove = can("production.approve") || can("design.approve");

  const call = async (fn, ok) => {
    setBusy(true);
    try { await fn(); toast.success(ok); setEdit(null); setNote(""); reload(); onChanged?.(); }
    catch (err) { toast.error(err.response?.data?.error?.message || err.message); }
    finally { setBusy(false); }
  };
  if (loading && !v) return bar ? null : <Panel title="Work-order BOM"><Skeleton height={80} /></Panel>;
  if (!v) return null;
  const Wrap = bar
    ? ({ children }) => <div className="wob-bar">{children}</div>
    : ({ children }) => <Panel title={<><GitBranch size={15} /> Work-order BOM {v.workOrder.customised && <span className="cr-pill cr-pill--warn">Customised for this order</span>}</>}>{children}</Panel>;
  const closed = ["COMPLETED", "CLOSED", "CANCELLED"].includes(v.workOrder.status);
  const startEdit = () => setEdit({ source: "MANUAL", reason: "", rows: v.lines.filter((l) => l.woQty > 0).map((l) => ({ item: l.item, sku: l.sku, name: l.name, requiredQty: String(l.woQty), issued: l.issuedQty || 0 })) });

  const uploadAiBom = async (file, qtyMode = "PER_UNIT", sheets) => {
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    fd.append("qtyMode", qtyMode);
    if (sheets) fd.append("sheets", JSON.stringify(sheets));
    setAiUploading(true);
    try {
      const res = await api.post(`/bom-engineering/work-orders/${woId}/ai-bom-preview`, fd);
      const p = res.data?.data ?? res.data;
      setEdit(null);
      if (p.chooseSheets) {
        setAiPreview(null);
        setSelection({ file, names: p.file.sheetNames, chosen: [], qtyMode });
        return;
      }
      setSelection(null);
      setAiPreview({
        reviewed: false,
        file: p.file,
        summary: p.summary,
        mergedDuplicates: p.mergedDuplicates || [],
        skipped: p.skipped || [],
        qtyMode,
        lastFile: file,
        autoCreateMissing: false,
        rows: (p.lines || []).map((l, idx) => ({
          key: `${l.row}-${idx}-${l.item?._id || l.rawName}`,
          row: l.row,
          sourceRows: l.sourceRows || [l.row],
          rawSku: l.rawSku || "",
          make: l.make,
          rawName: l.rawName || "",
          rawUom: l.rawUom || "",
          match: l.match || "UNMATCHED",
          matchReason: l.matchReason || "",
          confidence: l.confidence || 0,
          item: l.item || null,
          candidates: l.candidates || [],
          masterDuplicates: l.masterDuplicates || [],
          quantity: l.quantity,
          requiredQty: String(l.requiredQty ?? l.quantity ?? 1),
          scrapPct: l.scrapPct || 0,
          rate: l.rate ?? null,
          remarks: l.remarks || "",
          freeQty: l.freeQty,
          shortageQty: l.shortageQty,
          uomWarning: l.uomWarning || null,
        })),
      });
      const dupMsg = p.summary?.duplicatesMerged ? ` · ${p.summary.duplicatesMerged} duplicate row(s) merged` : "";
      toast.success(`AI read ${p.summary?.rows || 0} component(s) from ${file.name} (${p.summary?.resolved || 0} matched on plant Item Master${dupMsg}).`);
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not read that BOM file.");
    } finally {
      setAiUploading(false);
    }
  };

  const attachAiBom = async () => {
    if (!aiPreview?.rows?.length) return;
    const valid = aiPreview.rows.filter((r) => Number(r.requiredQty) > 0 && (r.item?._id || (aiPreview.autoCreateMissing && r.rawName)));
    if (!valid.length || valid.length !== aiPreview.rows.length) {
      toast.error("Review every quantity and resolve every missing material before attaching.");
      return;
    }
    setBusy(true);
    try {
      const res = await api.post(`/bom-engineering/work-orders/${woId}/ai-bom-attach`, {
        filename: aiPreview.file?.name || "",
        autoCreateMissing: Boolean(aiPreview.autoCreateMissing),
        components: valid.map((r) => ({
          item: r.item?._id || null,
          make: r.make,
          rawName: r.rawName,
          rawSku: r.rawSku,
          rawUom: r.rawUom,
          requiredQty: Number(r.requiredQty),
          scrapPct: Number(r.scrapPct || 0),
          rate: r.rate,
          remarks: r.remarks,
        })),
      });
      const out = res.data?.data ?? res.data;
      const syncText = out?.orderPackage?.synced ? ` and Order Package ${out.orderPackage.ref} auto-updated` : "";
      const createdText = out?.createdItems?.length ? ` (${out.createdItems.length} new raw material(s) added to Item Master)` : "";
      toast.success(`BOM attached to ${v.workOrder.number}${out?.bom?.label ? ` (${out.bom.label})` : ""}${syncText}${createdText}.`);
      setAiPreview(null);
      reload();
      onChanged?.();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not attach BOM to this work order.");
    } finally {
      setBusy(false);
    }
  };

  const updateAiRow = (idx, patch) => {
    setAiPreview((prev) => {
      if (!prev) return prev;
      return {
        ...prev, reviewed: false,
        rows: prev.rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
      };
    });
  };

  const matchedCount = aiPreview ? aiPreview.rows.filter((r) => Boolean(r.item?._id)).length : 0;
  const unmatchedCount = aiPreview ? aiPreview.rows.filter((r) => !r.item?._id).length : 0;

  return (
    <Wrap>
      <div className="muted cr-small wob-head">
        <GitBranch size={13} />
        <span>
          {v.bom ? <strong className="mono">{v.bom.label}</strong> : <strong>No BOM attached</strong>}
          {" · "}{v.workOrder.customised ? "changed for this order" : "as planned"}
          {!v.bom ? " · upload any Excel/CSV/PDF BOM — AI auto-matches your plant Item Master & updates the Order Package" : ""} · for {v.workOrder.quantity} unit(s).
        </span>
      </div>

      {v.pending && (
        <div className="cr-send" style={{ marginTop: 10 }}>
          <div><strong>Change waiting for approval</strong> — {v.pending.proposedByName}{v.pending.source === "UPLOAD" ? " (from Excel)" : ""}: {v.pending.reason}</div>
          <ul className="cr-small" style={{ margin: 0 }}>{v.pending.diff.map((d, i) => <li key={i}>{d.name ? `${d.name} (${d.sku})` : d.sku}: {d.change.toLowerCase()} {d.from} → {d.to}</li>)}</ul>
          {mayApprove && (
            <div className="cr-row">
              <input className="input" style={{ flex: 1 }} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (required to reject)" />
              <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => call(() => api.post(`/bom-engineering/changes/${v.pending._id}/decision`, { approve: true, note }), "BOM change applied to the work order")}><Check size={13} /> Apply</button>
              <button className="btn btn--ghost btn--sm" disabled={busy || note.trim().length < 5} onClick={() => call(() => api.post(`/bom-engineering/changes/${v.pending._id}/decision`, { approve: false, note }), "Rejected")}><X size={13} /> Reject</button>
            </div>
          )}
        </div>
      )}

      {!edit && !aiPreview && !selection && (
        <>
          {!bar && <div className="table-wrap" style={{ marginTop: 10 }}>
            <table className="grid-table">
              <thead><tr><th>Item</th><th className="right" title="What the BOM revision this work order was planned from needs for this quantity">Planned</th><th className="right">This order</th><th className="right">Issued</th><th /></tr></thead>
              <tbody>
                {v.lines.map((l) => (
                  <tr key={l.item}>
                    <td><ItemCell name={l.name} sku={l.sku} /></td>
                    <td className="right cell-num">{l.standardQty || "—"}</td>
                    <td className="right cell-num">{l.woQty || "—"}</td>
                    <td className="right cell-num muted">{l.issuedQty || ""}</td>
                    <td><span className={`cr-pill ${BADGE[l.change][1]}`}>{BADGE[l.change][0]}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
          {!closed && (mayAiUpload || mayPropose) && !v.pending && (
            <div className="cr-row" style={{ flexWrap: "wrap", gap: 8 }}>
              {mayAiUpload && (
                <label className="btn btn--primary btn--sm" style={{ cursor: aiUploading ? "wait" : "pointer" }}>
                  <Sparkles size={13} /> {aiUploading ? "AI reading BOM & matching Item Master…" : "AI Upload BOM (Any Excel / CSV / PDF)"}
                  <input
                    type="file"
                    accept=".xlsx,.xls,.csv,.pdf"
                    hidden
                    disabled={aiUploading || busy}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) uploadAiBom(f, "PER_UNIT");
                    }}
                  />
                </label>
              )}
              {mayPropose && <button className="btn btn--ghost btn--sm" onClick={startEdit}>Edit BOM lines</button>}
              <button className="btn btn--ghost btn--sm" onClick={() => downloadXlsx(`/bom-engineering/work-orders/${woId}/bom/export`).catch((e) => toast.error(e.message))}>Export BOM (Excel)</button>
              {v.workOrder.customised && (can("production.create") || can("design.create")) && (
                <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => { if (window.confirm("Create the product's next DRAFT BOM version from this work order's BOM? It still needs BOM approval before it becomes the standard.")) call(() => api.post(`/bom-engineering/work-orders/${woId}/promote`, { reason: "Customer change adopted as standard" }), "Draft standard BOM created — submit it for approval under Bills of material"); }}>Make it the standard BOM</button>
              )}
            </div>
          )}
        </>
      )}

      {selection && (
        <fieldset disabled={aiUploading} className="ai-bom-preview">
          <legend>Choose sheets for {v.workOrder.number}</legend>
          <p>Only combine sheets belonging to this work order. Check feeder quantities and the panel count before attaching.</p>
          <div style={{maxHeight: 280, overflow: "auto", display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(175px,1fr))", gap: 10}}>
            {selection.names.map(n => <label key={n}><input type="checkbox" checked={selection.chosen.includes(n)}
              onChange={e => setSelection({...selection, chosen: e.target.checked ? [...selection.chosen,n] : selection.chosen.filter(x => x !== n)})}/> {n}</label>)}
          </div>
          <div className="cr-row">
            <button type="button" className="btn" onClick={() => setSelection({...selection, chosen: selection.names})}>Select all sheets</button>
            <button type="button" className="btn btn--primary" disabled={!selection.chosen.length} onClick={() => uploadAiBom(selection.file, selection.qtyMode, selection.chosen)}>
              {aiUploading ? "Reading sheets…" : "Preview " + selection.chosen.length + " sheets"}
            </button>
            <button type="button" className="btn" onClick={() => setSelection(null)}>Cancel</button>
          </div>
        </fieldset>
      )}
      {aiPreview && (
        <div className="ai-bom-preview" style={{ marginTop: 12 }}>
          <div className="ai-bom-preview__head">
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Sparkles size={15} style={{ color: "var(--accent)" }} />
                <strong>AI BOM Match Preview</strong>
                <span className="mono-xs muted">{aiPreview.file?.name}{aiPreview.file?.sheet ? ` · ${aiPreview.file.sheet}` : ""}</span>
              </div>
              <div className="ai-bom-pills" style={{ marginTop: 6 }}>
                <span className="cr-pill cr-pill--ok"><CheckCircle2 size={11} /> {matchedCount} matched to Plant Item Master</span>
                {aiPreview.summary?.aiMatched > 0 && <span className="cr-pill cr-pill--new">{aiPreview.summary.aiMatched} matched by AI name check</span>}
                {aiPreview.mergedDuplicates.length > 0 && <span className="cr-pill cr-pill--new">{aiPreview.mergedDuplicates.length} duplicate row(s) merged</span>}
                {aiPreview.summary?.masterDuplicatesHandled > 0 && <span className="cr-pill cr-pill--new">{aiPreview.summary.masterDuplicatesHandled} Item Master duplicate(s) auto-resolved</span>}
                {unmatchedCount > 0 && <span className="cr-pill cr-pill--warn"><AlertTriangle size={11} /> {unmatchedCount} unmatched</span>}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <label className="muted cr-small" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                File quantities are:
                <select
                  className="select"
                  style={{ height: 30, fontSize: 12 }}
                  value={aiPreview.qtyMode}
                  disabled={aiUploading || busy}
                  onChange={(e) => aiPreview.lastFile && uploadAiBom(aiPreview.lastFile, e.target.value, aiPreview.file.selected)}
                >
                  <option value="PER_UNIT">Per 1 unit (× {v.workOrder.quantity})</option>
                  <option value="TOTAL">Total for this WO</option>
                </select>
              </label>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAiPreview(null)} disabled={busy}>Cancel</button>
            </div>
          </div>

          {aiPreview.mergedDuplicates.length > 0 && (
            <div className="banner info" style={{ margin: "8px 0", fontSize: 12.5 }}>
              <strong>Duplicate lines merged automatically:</strong>{" "}
              {aiPreview.mergedDuplicates.slice(0, 4).map((d) => `${d.sku || d.name} (rows ${d.rows.join(" + ")} → ${d.combinedQty})`).join("; ")}
              {aiPreview.mergedDuplicates.length > 4 ? ` +${aiPreview.mergedDuplicates.length - 4} more` : ""}.
            </div>
          )}

          {aiPreview.file.selected && aiPreview.file.sheetNames?.length > 1 && <button type="button" className="btn" disabled={busy || aiUploading} onClick={() => {
            setSelection({ file: aiPreview.lastFile, names: aiPreview.file.sheetNames, chosen: aiPreview.file.selected, qtyMode: aiPreview.qtyMode });
            setAiPreview(null);
          }}>Change sheets</button>}
          {aiPreview.skipped.length > 0 && <details open><summary>Review {aiPreview.skipped.length} skipped rows</summary>
            {aiPreview.skipped.map((r,i) => <div key={i}>{r.sheet} #{r.row} {r.text} — {r.reason}</div>)}</details>}
          <div className="ai-bom-cards">
            {aiPreview.rows.map((r, i) => {
              const badge = MATCH_LABEL[r.match] || MATCH_LABEL.UNMATCHED;
              const altOptions = [...(r.masterDuplicates || []), ...(r.candidates || [])].filter(
                (c, idx, arr) => c?._id && String(c._id) !== String(r.item?._id || "") && arr.findIndex((x) => String(x._id) === String(c._id)) === idx,
              );
              return (
                <div key={r.key} className={`ai-bom-card${r.item?._id ? "" : " is-unmatched"}`}>
                  <div className="ai-bom-card__top">
                    <div style={{ minWidth: 0 }}>
                      <div className="ai-bom-card__source">
                        <span className="mono-xs muted">Row {r.sourceRows.join("+")}</span>
                        {r.rawSku && <span className="mono-xs">{r.rawSku}</span>}
                        <strong>{r.rawName || r.rawSku}</strong>{r.make && <span>{r.make}</span>}
                        {r.rawUom && <span className="muted cr-small">({r.rawUom})</span>}
                      </div>
                      {r.matchReason && <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>{r.matchReason}</div>}
                    </div>
                    <span className={`cr-pill ${badge[1]}`}>{badge[0]}</span>
                  </div>

                  <div className="ai-bom-card__body">
                    <div className="ai-bom-card__match">
                      {r.item?._id ? (
                        <div className="ai-bom-matched-item">
                          <div>
                            <div style={{ fontSize: 12.5, fontWeight: 600 }}>{r.item.name}</div>
                            <div className="mono-xs muted">
                              {r.item.sku}{r.item.uom ? ` · ${r.item.uom}` : ""}
                              {r.freeQty != null ? ` · Free stock: ${fmtNum(r.freeQty, 2)}` : ""}
                              {r.shortageQty > 0 ? <span style={{ color: "var(--alert)", fontWeight: 600 }}> · Short {fmtNum(r.shortageQty, 2)}</span> : ""}
                            </div>
                            {r.uomWarning && <div style={{ fontSize: 11, color: "var(--warn)", marginTop: 2 }}>{r.uomWarning}</div>}
                          </div>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            style={{ fontSize: 11 }}
                            onClick={() => updateAiRow(i, { item: null, match: "UNMATCHED", matchReason: "Choose another item from Plant Item Master" })}
                          >
                            Change
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: "grid", gap: 6 }}>
                          <ItemSearch
                            placeholder="Search Plant Item Master to match…"
                            onPick={(it) => updateAiRow(i, {
                              item: { _id: it._id, sku: it.sku, name: it.name, uom: it.uom?.code || it.uom || null },
                              match: "MANUAL_PICK",
                              matchReason: "Matched manually to plant Item Master",
                            })}
                          />
                        </div>
                      )}
                      {altOptions.length > 0 && (
                        <div className="ai-bom-alts">
                          <span className="muted" style={{ fontSize: 11 }}>{r.masterDuplicates?.length ? "Other master duplicate:" : "Suggestions:"}</span>
                          {altOptions.slice(0, 3).map((c) => (
                            <button
                              key={c._id}
                              type="button"
                              className="ai-bom-alt-chip"
                              onClick={() => updateAiRow(i, { item: c, match: "MANUAL_PICK", matchReason: `Switched to ${c.sku}` })}
                            >
                              {c.sku} · {c.name}{c.uom ? ` (${c.uom})` : ""}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="ai-bom-card__qty">
                      <label className="muted" style={{ fontSize: 11, display: "block", marginBottom: 3 }}>WO Req. Qty</label>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <input
                          className="input num-input"
                          style={{ width: 96, height: 32 }}
                          inputMode="decimal"
                          value={r.requiredQty}
                          onChange={(e) => updateAiRow(i, { requiredQty: e.target.value })}
                        />
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          aria-label={`Remove ${r.rawName || r.rawSku}`}
                          onClick={() => setAiPreview((prev) => ({ ...prev, reviewed: false, rows: prev.rows.filter((_, j) => j !== i) }))}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <label><input type="checkbox" checked={aiPreview.reviewed} onChange={e => setAiPreview({...aiPreview, reviewed:e.target.checked})}/> I checked the sheets, skipped rows, quantities, matches and proposed new items.</label>
          <div className="ai-bom-preview__foot">
            <div style={{ display: "grid", gap: 4 }}>
              {unmatchedCount > 0 && can("inventory.create") && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={Boolean(aiPreview.autoCreateMissing)}
                    onChange={(e) => setAiPreview((prev) => ({ ...prev, reviewed: false, autoCreateMissing: e.target.checked }))}
                  />
                  <span>Auto-add {unmatchedCount} unmatched item(s) to this plant&apos;s Item Master (checked for duplicates first)</span>
                </label>
              )}
              <span className="muted" style={{ fontSize: 12, display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Layers size={12} /> Attaches directly to {v.workOrder.number} and automatically updates the linked Order Package BOM.
              </span>
            </div>
            <div className="cr-row" style={{ marginTop: 0 }}>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || aiUploading || !aiPreview.reviewed || !aiPreview.rows.length || (unmatchedCount > 0 && !aiPreview.autoCreateMissing)}
                onClick={attachAiBom}
              >
                <Check size={14} /> {busy ? "Attaching & syncing…" : `Attach BOM (${aiPreview.autoCreateMissing ? aiPreview.rows.length : matchedCount} items) & Sync Order Package`}
              </button>
              <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => setAiPreview(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {edit && (
        <div style={{ marginTop: 10 }}>
          <table className="grid-table">
            <thead><tr><th>Item</th><th className="right">Required for this order</th><th /></tr></thead>
            <tbody>
              {edit.rows.map((r, i) => (
                <tr key={r.item}>
                  <td><ItemCell name={r.name} sku={r.sku} />{r.issued ? <div className="muted cr-small">{r.issued} already issued</div> : null}</td>
                  <td className="right"><input className="input num-input" style={{ width: 110 }} inputMode="decimal" value={r.requiredQty} onChange={(e) => setEdit({ ...edit, rows: edit.rows.map((x, j) => (j === i ? { ...x, requiredQty: e.target.value } : x)) })} /></td>
                  <td><button className="btn btn--ghost btn--sm" aria-label={`Remove ${r.sku}`} onClick={() => setEdit({ ...edit, rows: edit.rows.filter((_, j) => j !== i) })}><Trash2 size={13} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="cr-row"><Plus size={13} /><div style={{ flex: 1 }}><ItemSearch onPick={(it) => !edit.rows.some((r) => r.item === it._id) && setEdit({ ...edit, rows: [...edit.rows, { item: it._id, sku: it.sku, name: it.name, requiredQty: "1" }] })} /></div>
            <button type="button" className="btn btn--sm" onClick={() => setChoosing(true)}><ListChecks size={13} /> Choose materials</button></div>
          {/* Tick several materials on the Item Master and add them at once (round 101). */}
          <ItemChooser
            open={choosing}
            onClose={() => setChoosing(false)}
            exclude={edit.rows.map((r) => r.item)}
            heading="Item Master materials for this order"
            includeProducts={false}
            onAdd={(items) => setEdit((e) => ({ ...e, rows: [...e.rows, ...items.filter((it) => !e.rows.some((r) => String(r.item) === String(it._id))).map((it) => ({ item: it._id, sku: it.sku, name: it.name, requiredQty: "1" }))] }))}
          />
          <label className="cr-field cr-field--wide"><span>Why does this order need it? (goes to the approver)</span>
            <textarea className="input" rows={2} value={edit.reason} onChange={(e) => setEdit({ ...edit, reason: e.target.value })} placeholder="e.g. Customer spec asks for copper winding and ONAF fans" />
          </label>
          <div className="cr-row">
            <button className="btn btn--primary btn--sm" disabled={busy || edit.reason.trim().length < 5}
              onClick={() => call(() => api.post(`/bom-engineering/work-orders/${woId}/bom`, { source: edit.source, reason: edit.reason, components: edit.rows.map((r) => ({ item: r.item, requiredQty: Number(r.requiredQty) })) }), "Sent for approval")}>
              Send for approval
            </button>
            <button className="btn btn--ghost btn--sm" onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </div>
      )}

      {v.changes.filter((c) => c.status !== "PROPOSED").length > 0 && (
        <details style={{ marginTop: 10 }} className="cr-small">
          <summary>History ({v.changes.filter((c) => c.status !== "PROPOSED").length})</summary>
          <ul>{v.changes.filter((c) => c.status !== "PROPOSED").map((c) => <li key={c._id}>{c.status === "APPLIED" ? "Applied" : "Rejected"} by {c.decidedByName} — {c.reason}{c.decisionNote ? ` (${c.decisionNote})` : ""}: {c.diff.map((d) => `${d.sku} ${d.from}→${d.to}`).join(", ")}</li>)}</ul>
        </details>
      )}
    </Wrap>
  );
}
