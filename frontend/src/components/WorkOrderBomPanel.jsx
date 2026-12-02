import { useState } from "react";
import { GitBranch, Upload, Check, X, Plus, Trash2, ListChecks } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { api } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { Panel, Skeleton } from "./primitives.jsx";
import ItemSearch from "./ItemSearch.jsx";
import ItemChooser from "./ItemChooser.jsx";
import ItemCell from "./ItemCell.jsx";
import { downloadXlsx } from "../lib/downloadXlsx.js";
import "../styles/costing.css";

/**
 * This work order's BOM against the BOM revision it was planned from (round 99: it used to be the
 * product's default BOM — for a work order on a customer's own BOM, somebody else's BOM).
 *
 * Changing it changes THIS work order only: propose (edit, or upload the
 * customer-specific BOM as Excel) → an approver applies it → logged. Material
 * already issued cannot be dropped. "Make it the standard" turns it into the
 * product's next draft BOM version, which goes through normal BOM approval.
 */
const BADGE = { ADDED: ["Added", "cr-pill--new"], CHANGED: ["Changed", "cr-pill--warn"], REMOVED: ["Removed", "cr-pill--bad"], SAME: ["As planned", "cr-pill--muted"] };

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
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [note, setNote] = useState("");
  /* Only production changes what a work order is made from; approval is unchanged. */
  const mayPropose = can("production.create");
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
  const upload = async (file) => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("quantity", String(v.workOrder.quantity));
    setBusy(true);
    try {
      const res = await api.post("/bom-engineering/upload-preview", fd);
      const p = res.data?.data ?? res.data;
      if (p.template?.productSku && v.workOrder.item?.sku && p.template.productSku !== String(v.workOrder.item.sku).toUpperCase()) {
        toast.error(`This file is for ${p.template.productSku}, not ${v.workOrder.item.sku}. Nothing was loaded.`);
        return;
      }
      if (p.template?.workOrder && p.template.workOrder !== v.workOrder.number) {
        toast.error(`This file was exported from ${p.template.workOrder}. Check it is meant for ${v.workOrder.number} before sending it for approval.`);
      }
      const bad = p.lines.filter((l) => !l.resolved);
      setEdit({ source: "UPLOAD", reason: "", rows: p.lines.filter((l) => l.resolved).map((l) => ({ item: l.item._id, sku: l.item.sku, name: l.item.name, requiredQty: String(l.requiredQty) })) });
      /* Headings and totals the reader set aside (round 113) — said, so nothing goes missing silently. */
      const aside = (p.skipped || []).length ? ` ${p.skipped.length} heading/total row(s) set aside (${p.skipped.slice(0, 3).map((x) => `row ${x.row} “${x.text}”`).join(", ")}${p.skipped.length > 3 ? " …" : ""}).` : "";
      if (bad.length) toast.error(`${bad.length} row(s) not taken: ${bad.slice(0, 5).map((l) => `${l.rawSku || l.rawName}${l.problems?.length ? ` (${l.problems.join(", ")})` : ""}`).join("; ")} — fix the file or add them by hand.${aside}`);
      else toast.success(`${p.lines.length} component(s) read${p.file?.sheet ? ` from “${p.file.sheet}”` : ""}.${aside} Check the quantities, then send for approval.`);
    } catch (err) { toast.error(err.response?.data?.error?.message || err.message); }
    finally { setBusy(false); }
  };

  return (
    <Wrap>
      <div className="muted cr-small wob-head">
        <GitBranch size={13} />
        <span>
          {v.bom ? <strong className="mono">{v.bom.label}</strong> : <strong>No BOM attached</strong>}
          {" · "}{v.workOrder.customised ? "changed for this order" : "as planned"}
          {!v.bom ? " · attach one from this order's package to compare" : ""} · for {v.workOrder.quantity} unit(s).
          Changes here apply to this work order only and attach once approved.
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

      {!edit && (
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
          {!closed && mayPropose && !v.pending && (
            <div className="cr-row">
              <button className="btn btn--ghost btn--sm" onClick={startEdit}>Change for this order</button>
              <button className="btn btn--ghost btn--sm" onClick={() => downloadXlsx(`/bom-engineering/work-orders/${woId}/bom/export`).catch((e) => toast.error(e.message))}>Export this order's BOM (Excel)</button>
              <button className="btn btn--ghost btn--sm" onClick={() => downloadXlsx(`/bom-engineering/template?workOrder=${woId}`, "BOM-format.xlsx").catch((e) => toast.error(e.message))}>Download format</button>
              <label className="btn btn--ghost btn--sm" style={{ cursor: "pointer" }}><Upload size={13} /> Upload this order's BOM (Excel)
                <input type="file" accept=".xlsx,.xls,.csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
              </label>
              {v.workOrder.customised && (can("production.create") || can("design.create")) && (
                <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => { if (window.confirm("Create the product's next DRAFT BOM version from this work order's BOM? It still needs BOM approval before it becomes the standard.")) call(() => api.post(`/bom-engineering/work-orders/${woId}/promote`, { reason: "Customer change adopted as standard" }), "Draft standard BOM created — submit it for approval under Bills of material"); }}>Make it the standard BOM</button>
              )}
            </div>
          )}
        </>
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
