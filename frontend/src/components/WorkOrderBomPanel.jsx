import { useRef, useState } from "react";
import {
  GitBranch,
  Check,
  X,
  Plus,
  Trash2,
  ListChecks,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  Layers,
  Upload,
  PackagePlus,
  Search,
} from "lucide-react";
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
import "../styles/work-order-apple.css";

/**
 * Work-order BOM workspace:
 *   1. AI Free-Format BOM Upload (any Excel / CSV / PDF): reads arbitrary sheets,
 *      matches against the plant's Item Master by SKU, Catalogue No.+Make, Name,
 *      Specifications, Alias, and Groq AI, merges duplicates automatically, lets
 *      Production / Design / Store create genuinely missing ERP Item Master items
 *      inline, attaches directly to the WO, and auto-syncs the OrderPackage.
 *   2. Manual BOM line editor & change-order approval workflow.
 */
const BADGE = {
  ADDED: ["Added", "cr-pill--new"],
  CHANGED: ["Changed", "cr-pill--warn"],
  REMOVED: ["Removed", "cr-pill--bad"],
  SAME: ["As planned", "cr-pill--muted"],
};

const MATCH_LABEL = {
  EXACT_SKU: ["Exact SKU", "cr-pill--ok"],
  NORMALISED_SKU: ["Code Match", "cr-pill--ok"],
  CATALOGUE_NO: ["Catalogue Match", "cr-pill--ok"],
  EXACT_NAME: ["Item Name", "cr-pill--ok"],
  EXACT_NAME_DEDUPED: ["Name · Deduped", "cr-pill--new"],
  PLANT_ALIAS: ["Plant Alias", "cr-pill--ok"],
  FUZZY_NAME: ["Spec & Name Match", "cr-pill--new"],
  AI_NAME_MATCH: ["AI Matched", "cr-pill--new"],
  MANUAL_PICK: ["Selected", "cr-pill--ok"],
  CREATE_NEW: ["New Item", "cr-pill--new"],
  UNMATCHED: ["Unmatched", "cr-pill--warn"],
};

export default function WorkOrderBomPanel({ woId, onChanged, view = null, viewLoading, bar = false }) {
  const { can } = useAuth();
  const toast = useToast();
  const fileInputRef = useRef(null);
  const fromPage = viewLoading !== undefined;
  const own = useResource(view || fromPage ? null : `/bom-engineering/work-orders/${woId}/bom`);
  const v = view || own.data;
  const loading = fromPage ? Boolean(viewLoading) && !view : !view && own.loading;
  const reload = view ? () => {} : own.reload;

  const [edit, setEdit] = useState(null);
  const [aiPreview, setAiPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [selection, setSelection] = useState(null);
  const [aiUploading, setAiUploading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [note, setNote] = useState("");

  /* Production, Design, and Store can upload/attach BOMs and create missing Item Master items on import. */
  const mayPropose = can("production.create");
  const mayAiUpload = can("production.create", "design.create", "design.update");
  const mayCreateItems = can("inventory.create", "production.create", "design.create");
  const mayApprove = can("production.approve") || can("design.approve");

  const call = async (fn, ok) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      setEdit(null);
      setNote("");
      reload();
      onChanged?.();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message);
    } finally {
      setBusy(false);
    }
  };

  if (loading && !v) return bar ? null : <Panel title="Work-order BOM"><Skeleton height={80} /></Panel>;
  if (!v) return null;

  const Wrap = bar
    ? ({ children }) => <div className="wob-bar">{children}</div>
    : ({ children }) => (
        <Panel
          title={
            <>
              <GitBranch size={15} /> Work-order BOM{" "}
              {v.workOrder.customised && <span className="cr-pill cr-pill--warn">Customised for this order</span>}
            </>
          }
        >
          {children}
        </Panel>
      );

  const closed = ["COMPLETED", "CLOSED", "CANCELLED"].includes(v.workOrder.status);
  const startEdit = () =>
    setEdit({
      source: "MANUAL",
      reason: "",
      rows: v.lines
        .filter((l) => l.woQty > 0)
        .map((l) => ({ item: l.item, sku: l.sku, name: l.name, requiredQty: String(l.woQty), issued: l.issuedQty || 0 })),
    });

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
        setSelection({ file, names: p.file.sheetNames, chosen: p.file.sheetNames, qtyMode });
        return;
      }
      setSelection(null);
      const ref = p.reference || { uoms: [], groups: [], taxes: [], itemTypes: ["RAW", "CONSUMABLE", "SPARE", "SERVICE", "ASSET"] };
      setAiPreview({
        file: p.file,
        summary: p.summary,
        reference: ref,
        mergedDuplicates: p.mergedDuplicates || [],
        skipped: p.skipped || [],
        qtyMode,
        lastFile: file,
        rows: (p.lines || []).map((l, idx) => {
          const isMatched = Boolean(l.item?._id);
          const draft = l.newItemDraft || {
            name: l.rawName || l.rawSku || "",
            specifications: l.remarks || "",
            catalogueMake: l.make || "",
            catalogueNo: l.rawSku || "",
            materialGroup: ref.groups?.[0]?._id || "",
            type: "RAW",
            uom: ref.uoms?.[0]?._id || "",
            hsnSac: "",
            tax: "",
          };
          return {
            key: `${l.row}-${idx}-${l.item?._id || l.rawName}`,
            row: l.row,
            sourceRows: l.sourceRows || [l.row],
            rawSku: l.rawSku || "",
            make: l.make || "",
            rawName: l.rawName || "",
            rawUom: l.rawUom || "",
            match: isMatched ? (l.match || "EXACT_NAME") : (mayCreateItems ? "CREATE_NEW" : "UNMATCHED"),
            matchReason: l.matchReason || (!isMatched && mayCreateItems ? "Not in Item Master — ready to create new item on import" : ""),
            confidence: l.confidence || 0,
            item: l.item || null,
            manualPick: false,
            createNew: !isMatched && mayCreateItems,
            newItem: draft,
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
          };
        }),
      });
      const dupMsg = p.summary?.duplicatesMerged ? ` · ${p.summary.duplicatesMerged} duplicate row(s) merged` : "";
      const missMsg = p.summary?.unmatched ? ` · ${p.summary.unmatched} ready to create or match` : "";
      toast.success(`AI read ${p.summary?.rows || 0} line(s) from ${file.name} (${p.summary?.resolved || 0} matched${missMsg}${dupMsg}).`);
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not read that BOM file.");
    } finally {
      setAiUploading(false);
    }
  };

  const attachAiBom = async () => {
    if (!aiPreview?.rows?.length) return;
    for (const r of aiPreview.rows) {
      if (!(Number(r.requiredQty) > 0)) {
        toast.error(`Enter a positive quantity for ${r.rawName || r.rawSku || "every component"}.`);
        return;
      }
      if (!r.item?._id && !(r.createNew && mayCreateItems && (r.newItem?.name || r.rawName)?.trim())) {
        toast.error(`Match "${r.rawName || r.rawSku}" to Item Master or switch it to "Create new item".`);
        return;
      }
    }
    const willCreateAny = aiPreview.rows.some((r) => !r.item?._id && r.createNew);
    setBusy(true);
    try {
      const res = await api.post(`/bom-engineering/work-orders/${woId}/ai-bom-attach`, {
        filename: aiPreview.file?.name || "",
        autoCreateMissing: willCreateAny,
        components: aiPreview.rows.map((r) => ({
          item: r.item?._id || null,
          manualPick: Boolean(r.item?._id && r.manualPick),
          createNew: Boolean(!r.item?._id && r.createNew),
          newItem: !r.item?._id && r.createNew ? r.newItem : undefined,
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
      const syncText = out?.orderPackage?.synced ? ` · Order Package ${out.orderPackage.ref} auto-updated` : "";
      const createdText = out?.createdItems?.length ? ` · ${out.createdItems.length} new item(s) added to Item Master` : "";
      toast.success(`BOM attached to ${v.workOrder.number}${out?.bom?.label ? ` (${out.bom.label})` : ""}${createdText}${syncText}.`);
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
        ...prev,
        rows: prev.rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
      };
    });
  };

  const updateNewItemField = (idx, field, value) => {
    setAiPreview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: prev.rows.map((r, i) => (i === idx ? { ...r, newItem: { ...(r.newItem || {}), [field]: value } } : r)),
      };
    });
  };

  const setAllUnmatchedMode = (createMode) => {
    setAiPreview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: prev.rows.map((r) =>
          r.item?._id
            ? r
            : {
                ...r,
                createNew: createMode,
                match: createMode ? "CREATE_NEW" : "UNMATCHED",
                matchReason: createMode ? "Ready to create new item on import" : "Choose an existing item from Plant Item Master",
              },
        ),
      };
    });
  };

  const matchedCount = aiPreview ? aiPreview.rows.filter((r) => Boolean(r.item?._id)).length : 0;
  const createCount = aiPreview ? aiPreview.rows.filter((r) => !r.item?._id && r.createNew).length : 0;
  const unresolvedCount = aiPreview ? aiPreview.rows.filter((r) => !r.item?._id && !r.createNew).length : 0;
  const ref = aiPreview?.reference || { uoms: [], groups: [], taxes: [], itemTypes: ["RAW", "CONSUMABLE", "SPARE", "SERVICE", "ASSET"] };

  return (
    <Wrap>
      <div className="muted cr-small wob-head" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <GitBranch size={13} />
          {v.bom ? <strong className="mono">{v.bom.label}</strong> : <strong>No BOM attached yet</strong>}
          {" · "}{v.workOrder.customised ? "customised for this order" : "as planned"} · {v.workOrder.quantity} unit(s)
        </span>
        <span className="woa-sync-pill">
          <Layers size={11} /> Auto-syncs to WO &amp; Order Package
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
          {!bar && (
            <div className="table-wrap" style={{ marginTop: 10 }}>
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
            </div>
          )}
          {!closed && (mayAiUpload || mayPropose) && !v.pending && (
            <div style={{ display: "grid", gap: 10, marginTop: 10 }}>
              {mayAiUpload && (
                <div
                  className={`woa-dropzone${dragActive ? " is-drag" : ""}`}
                  onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                    const f = e.dataTransfer?.files?.[0];
                    if (f) uploadAiBom(f, "PER_UNIT");
                  }}
                >
                  <div className="woa-dropzone__copy">
                    <span className="woa-dropzone__icon"><Sparkles size={18} /></span>
                    <div>
                      <strong>AI BOM Import — Drop any Excel, CSV, or PDF</strong>
                      <span>Auto-matches your plant Item Master by SKU, Catalogue No., Name &amp; Specs, creates missing items cleanly, and auto-updates the Order Package.</span>
                    </div>
                  </div>
                  <div className="woa-dropzone__actions">
                    <input
                      ref={fileInputRef}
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
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={aiUploading || busy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload size={13} /> {aiUploading ? "AI matching Item Master…" : "Upload BOM file"}
                    </button>
                    {mayPropose && <button type="button" className="btn btn--ghost btn--sm" onClick={startEdit}>Edit lines</button>}
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => downloadXlsx(`/bom-engineering/work-orders/${woId}/bom/export`).catch((e) => toast.error(e.message))}>Export Excel</button>
                  </div>
                </div>
              )}
              {!mayAiUpload && mayPropose && (
                <div className="cr-row" style={{ flexWrap: "wrap", gap: 8 }}>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={startEdit}>Edit BOM lines</button>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => downloadXlsx(`/bom-engineering/work-orders/${woId}/bom/export`).catch((e) => toast.error(e.message))}>Export BOM (Excel)</button>
                </div>
              )}
              {v.workOrder.customised && (can("production.create") || can("design.create")) && (
                <div>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm("Create the product's next DRAFT BOM version from this work order's BOM? It still needs BOM approval before it becomes the standard.")) {
                        call(() => api.post(`/bom-engineering/work-orders/${woId}/promote`, { reason: "Customer change adopted as standard" }), "Draft standard BOM created — submit it for approval under Bills of material");
                      }
                    }}
                  >
                    Promote as standard BOM
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {selection && (
        <fieldset disabled={aiUploading} className="ai-bom-preview" style={{ marginTop: 12 }}>
          <legend style={{ fontWeight: 650, padding: "0 6px" }}>Choose worksheets for {v.workOrder.number}</legend>
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>Select the sheets that belong to this work order. Duplicate components across sheets are summed automatically.</p>
          <div style={{ maxHeight: 240, overflow: "auto", display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(175px,1fr))", gap: 8 }}>
            {selection.names.map((n) => (
              <label key={n} style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, padding: "6px 10px", borderRadius: 9, background: "var(--surface-2)", border: "1px solid var(--line)", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={selection.chosen.includes(n)}
                  onChange={(e) =>
                    setSelection({
                      ...selection,
                      chosen: e.target.checked ? [...selection.chosen, n] : selection.chosen.filter((x) => x !== n),
                    })
                  }
                />{" "}
                {n}
              </label>
            ))}
          </div>
          <div className="cr-row" style={{ gap: 8 }}>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSelection({ ...selection, chosen: selection.names })}>Select all</button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSelection({ ...selection, chosen: [] })}>Clear</button>
            <button type="button" className="btn btn--primary btn--sm" disabled={!selection.chosen.length || aiUploading} onClick={() => uploadAiBom(selection.file, selection.qtyMode, selection.chosen)}>
              <Sparkles size={13} /> {aiUploading ? "Reading & matching…" : `Preview ${selection.chosen.length} sheet(s)`}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSelection(null)}>Cancel</button>
          </div>
        </fieldset>
      )}

      {aiPreview && (
        <div className="ai-bom-preview" style={{ marginTop: 12 }}>
          <div className="ai-bom-preview__head">
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Sparkles size={15} style={{ color: "var(--accent)" }} />
                <strong>AI BOM Match &amp; Item Master Sync</strong>
                <span className="mono-xs muted">{aiPreview.file?.name}{aiPreview.file?.sheet ? ` · ${aiPreview.file.sheet}` : ""}</span>
              </div>
              <div className="ai-bom-pills" style={{ marginTop: 7 }}>
                <span className="cr-pill cr-pill--ok"><CheckCircle2 size={11} /> {matchedCount} matched</span>
                {createCount > 0 && <span className="cr-pill cr-pill--new"><PackagePlus size={11} /> {createCount} new item(s) to create</span>}
                {aiPreview.mergedDuplicates.length > 0 && <span className="cr-pill cr-pill--new">{aiPreview.mergedDuplicates.length} duplicate(s) merged</span>}
                {unresolvedCount > 0 && <span className="cr-pill cr-pill--warn"><AlertTriangle size={11} /> {unresolvedCount} needs match</span>}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <label className="muted cr-small" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                Quantities:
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
              {mayCreateItems && (createCount + unresolvedCount) > 1 && (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => setAllUnmatchedMode(unresolvedCount > 0)}
                >
                  {unresolvedCount > 0 ? "Create all unmatched" : "Switch unmatched to search"}
                </button>
              )}
              {aiPreview.file.selected && aiPreview.file.sheetNames?.length > 1 && (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busy || aiUploading}
                  onClick={() => {
                    setSelection({ file: aiPreview.lastFile, names: aiPreview.file.sheetNames, chosen: aiPreview.file.selected, qtyMode: aiPreview.qtyMode });
                    setAiPreview(null);
                  }}
                >
                  Sheets
                </button>
              )}
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAiPreview(null)} disabled={busy}>Cancel</button>
            </div>
          </div>

          {aiPreview.mergedDuplicates.length > 0 && (
            <div className="banner info" style={{ margin: 0, fontSize: 12 }}>
              <strong>Duplicate lines merged automatically:</strong>{" "}
              {aiPreview.mergedDuplicates.slice(0, 4).map((d) => `${d.sku || d.name} (rows ${d.rows.join(" + ")} → ${d.combinedQty})`).join("; ")}
              {aiPreview.mergedDuplicates.length > 4 ? ` +${aiPreview.mergedDuplicates.length - 4} more` : ""}.
            </div>
          )}

          {aiPreview.skipped.length > 0 && (
            <details style={{ fontSize: 12 }}>
              <summary className="muted" style={{ cursor: "pointer" }}>{aiPreview.skipped.length} non-component / header row(s) skipped</summary>
              <div style={{ marginTop: 6, display: "grid", gap: 3 }}>
                {aiPreview.skipped.map((r, i) => <div key={i} className="muted">{r.sheet} #{r.row} {r.text} — {r.reason}</div>)}
              </div>
            </details>
          )}

          <div className="ai-bom-cards" style={{ maxHeight: 540 }}>
            {aiPreview.rows.map((r, i) => {
              const badgeKey = r.item?._id ? r.match : (r.createNew ? "CREATE_NEW" : "UNMATCHED");
              const badge = MATCH_LABEL[badgeKey] || MATCH_LABEL.UNMATCHED;
              const altOptions = [...(r.masterDuplicates || []), ...(r.candidates || [])].filter(
                (c, idx, arr) => c?._id && String(c._id) !== String(r.item?._id || "") && arr.findIndex((x) => String(x._id) === String(c._id)) === idx,
              );
              const draft = r.newItem || {};
              return (
                <div key={r.key} className={`ai-bom-card${!r.item?._id && !r.createNew ? " is-unmatched" : ""}`}>
                  <div className="ai-bom-card__top">
                    <div style={{ minWidth: 0 }}>
                      <div className="ai-bom-card__source">
                        <span className="mono-xs muted">Row {r.sourceRows.join("+")}</span>
                        {r.rawSku && <span className="mono-xs">{r.rawSku}</span>}
                        <strong>{r.rawName || r.rawSku}</strong>
                        {r.make && <span className="muted" style={{ fontSize: 11.5 }}>· {r.make}</span>}
                        {r.rawUom && <span className="muted cr-small">({r.rawUom})</span>}
                      </div>
                      {r.matchReason && <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>{r.matchReason}</div>}
                    </div>
                    <span className={`cr-pill ${badge[1]}`}>{badge[0]}</span>
                  </div>

                  <div className="ai-bom-card__body">
                    <div className="ai-bom-card__match" style={{ display: "grid", gap: 8 }}>
                      {r.item?._id ? (
                        <div className="ai-bom-matched-item">
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 600 }}>{r.item.name}</div>
                            <div className="mono-xs muted">
                              {r.item.sku}{r.item.uom ? ` · ${r.item.uom}` : ""}
                              {r.item.catalogueMake ? ` · ${r.item.catalogueMake}` : ""}
                              {r.item.catalogueNo ? ` · Cat: ${r.item.catalogueNo}` : ""}
                              {r.freeQty != null ? ` · Free: ${fmtNum(r.freeQty, 2)}` : ""}
                              {r.shortageQty > 0 ? <span style={{ color: "var(--alert)", fontWeight: 600 }}> · Short {fmtNum(r.shortageQty, 2)}</span> : ""}
                            </div>
                            {r.uomWarning && <div style={{ fontSize: 11, color: "var(--warn)", marginTop: 2 }}>{r.uomWarning}</div>}
                          </div>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            style={{ fontSize: 11, flex: "none" }}
                            onClick={() => updateAiRow(i, { item: null, manualPick: false, createNew: false, match: "UNMATCHED", matchReason: "Search Plant Item Master or create a new item" })}
                          >
                            Change
                          </button>
                        </div>
                      ) : (
                        <>
                          {mayCreateItems && (
                            <div className="woa-mode-seg" role="group" aria-label="Resolution mode">
                              <button
                                type="button"
                                className={!r.createNew ? "is-active" : ""}
                                onClick={() => updateAiRow(i, { createNew: false, match: "UNMATCHED", matchReason: "Pick an existing item from Plant Item Master" })}
                              >
                                <Search size={11} /> Match existing
                              </button>
                              <button
                                type="button"
                                className={r.createNew ? "is-active" : ""}
                                onClick={() => updateAiRow(i, { createNew: true, match: "CREATE_NEW", matchReason: "Will create in Plant Item Master on attach" })}
                              >
                                <PackagePlus size={11} /> Create new item
                              </button>
                            </div>
                          )}

                          {!r.createNew ? (
                            <ItemSearch
                              placeholder="Search Plant Item Master by name, SKU, or cat. no…"
                              onPick={(it) => updateAiRow(i, {
                                item: {
                                  _id: it._id,
                                  sku: it.sku,
                                  name: it.name,
                                  uom: it.uom?.code || it.uom || null,
                                  catalogueMake: it.catalogueMake || "",
                                  catalogueNo: it.catalogueNo || "",
                                },
                                manualPick: true,
                                createNew: false,
                                match: "MANUAL_PICK",
                                matchReason: "Matched manually to Plant Item Master",
                              })}
                            />
                          ) : (
                            <div className="woa-new-item-box">
                              <label className="woa-span-2">
                                Item Master Name *
                                <input
                                  className="input"
                                  value={draft.name || ""}
                                  onChange={(e) => updateNewItemField(i, "name", e.target.value)}
                                  placeholder="Clean standardized item name"
                                />
                              </label>
                              <label>
                                Stock UOM *
                                <select
                                  className="select"
                                  value={draft.uom || ""}
                                  onChange={(e) => updateNewItemField(i, "uom", e.target.value)}
                                >
                                  {ref.uoms.map((u) => (
                                    <option key={u._id} value={u._id}>{u.code}{u.name && u.name !== u.code ? ` — ${u.name}` : ""}</option>
                                  ))}
                                </select>
                              </label>
                              <label className="woa-span-3">
                                Specifications
                                <input
                                  className="input"
                                  value={draft.specifications || ""}
                                  onChange={(e) => updateNewItemField(i, "specifications", e.target.value)}
                                  placeholder="Rating, size, grade, voltage, standard…"
                                />
                              </label>
                              <label>
                                Make / Brand
                                <input
                                  className="input"
                                  value={draft.catalogueMake || ""}
                                  onChange={(e) => updateNewItemField(i, "catalogueMake", e.target.value)}
                                  placeholder="e.g. Schneider, ABB"
                                />
                              </label>
                              <label>
                                Catalogue No.
                                <input
                                  className="input"
                                  value={draft.catalogueNo || ""}
                                  onChange={(e) => updateNewItemField(i, "catalogueNo", e.target.value)}
                                  placeholder="Part / Cat no."
                                />
                              </label>
                              <label>
                                Material Group
                                <select
                                  className="select"
                                  value={draft.materialGroup || ""}
                                  onChange={(e) => updateNewItemField(i, "materialGroup", e.target.value)}
                                >
                                  <option value="">Auto SKU</option>
                                  {ref.groups.map((g) => (
                                    <option key={g._id} value={g._id}>{g.code} — {g.name}</option>
                                  ))}
                                </select>
                              </label>
                              <label>
                                Item Type
                                <select
                                  className="select"
                                  value={draft.type || "RAW"}
                                  onChange={(e) => updateNewItemField(i, "type", e.target.value)}
                                >
                                  {(ref.itemTypes || ["RAW", "CONSUMABLE", "SPARE", "SERVICE", "ASSET"]).map((t) => (
                                    <option key={t} value={t}>{t}</option>
                                  ))}
                                </select>
                              </label>
                              <label>
                                HSN / SAC
                                <input
                                  className="input"
                                  value={draft.hsnSac || ""}
                                  onChange={(e) => updateNewItemField(i, "hsnSac", e.target.value)}
                                  placeholder="e.g. 8536"
                                />
                              </label>
                              <label>
                                GST Tax
                                <select
                                  className="select"
                                  value={draft.tax || ""}
                                  onChange={(e) => updateNewItemField(i, "tax", e.target.value)}
                                >
                                  <option value="">Default</option>
                                  {ref.taxes.map((t) => (
                                    <option key={t._id} value={t._id}>{t.code} ({t.rate}%)</option>
                                  ))}
                                </select>
                              </label>
                            </div>
                          )}
                        </>
                      )}

                      {altOptions.length > 0 && (
                        <div className="ai-bom-alts">
                          <span className="muted" style={{ fontSize: 11 }}>{r.masterDuplicates?.length ? "Other master duplicate:" : "Suggestions:"}</span>
                          {altOptions.slice(0, 3).map((c) => (
                            <button
                              key={c._id}
                              type="button"
                              className="ai-bom-alt-chip"
                              onClick={() => updateAiRow(i, { item: c, manualPick: true, createNew: false, match: "MANUAL_PICK", matchReason: `Selected ${c.sku}` })}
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
                          style={{ width: 92, height: 32 }}
                          inputMode="decimal"
                          value={r.requiredQty}
                          onChange={(e) => updateAiRow(i, { requiredQty: e.target.value })}
                        />
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          aria-label={`Remove ${r.rawName || r.rawSku}`}
                          onClick={() => setAiPreview((prev) => ({ ...prev, rows: prev.rows.filter((_, j) => j !== i) }))}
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

          <div className="ai-bom-preview__foot">
            <span className="muted" style={{ fontSize: 12, display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Layers size={13} />
              Attaches directly to <strong>{v.workOrder.number}</strong>
              {createCount > 0 ? `, creates ${createCount} new Item Master record(s),` : ""} and auto-updates the linked Order Package.
            </span>
            <div className="cr-row" style={{ marginTop: 0, gap: 8 }}>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || aiUploading || !aiPreview.rows.length || unresolvedCount > 0}
                onClick={attachAiBom}
              >
                <Check size={14} />{" "}
                {busy
                  ? "Attaching & syncing…"
                  : `Attach BOM (${aiPreview.rows.length} item${aiPreview.rows.length === 1 ? "" : "s"})${createCount ? ` · Create ${createCount}` : ""} & Sync Package`}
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
          <div className="cr-row">
            <Plus size={13} />
            <div style={{ flex: 1 }}>
              <ItemSearch onPick={(it) => !edit.rows.some((r) => r.item === it._id) && setEdit({ ...edit, rows: [...edit.rows, { item: it._id, sku: it.sku, name: it.name, requiredQty: "1" }] })} />
            </div>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setChoosing(true)}><ListChecks size={13} /> Choose items</button>
          </div>
          {choosing && (
            <ItemChooser
              open
              onClose={() => setChoosing(false)}
              exclude={edit.rows.map((r) => r.item)}
              onAdd={(picked) => setEdit({ ...edit, rows: [...edit.rows, ...picked.filter((it) => !edit.rows.some((r) => r.item === it._id)).map((it) => ({ item: it._id, sku: it.sku, name: it.name, requiredQty: "1" }))] })}
            />
          )}
          <div className="cr-row">
            <input className="input" style={{ flex: 1 }} value={edit.reason} onChange={(e) => setEdit({ ...edit, reason: e.target.value })} placeholder="Why did this order's BOM change? (e.g. customer requested thicker plate)" />
            <button
              className="btn btn--primary btn--sm"
              disabled={busy || edit.reason.trim().length < 5 || !edit.rows.length}
              onClick={() => call(() => api.post(`/bom-engineering/work-orders/${woId}/bom`, { components: edit.rows.map((r) => ({ item: r.item, requiredQty: Number(r.requiredQty) })), reason: edit.reason, source: edit.source }), "BOM change saved")}
            >
              Save BOM change
            </button>
            <button className="btn btn--ghost btn--sm" onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </div>
      )}
    </Wrap>
  );
}
