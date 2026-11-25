import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Boxes, Layers, PencilRuler, Search, X, CheckCircle2, AlertTriangle } from "lucide-react";
import { api } from "../api/client.js";
import { useToast } from "../context/ToastContext.jsx";
import { Field, Select, Skeleton } from "./primitives.jsx";
import "../styles/wo-package.css";

/**
 * New full package (round 102) — an order line's BOM and drawing in one step, from the Order
 * packages screen. Production and design only.
 *
 *   1  the order line: confirmed orders whose package is missing or lacks a BOM or a drawing
 *   2  the package: a ready-made BOM + drawing (this order's, an earlier order of the same
 *      customer, the product standard) or a BOM and drawing chosen side by side
 *   3  optionally, attach it to the line's work orders that have nothing yet
 *
 * Each half keeps its owner: production adds the BOM (it decides the material) and attaches work
 * orders; design (or production) adds the drawing. A design user sees the BOM half but adds the
 * drawing only — the server refuses the rest. Both halves are checked before either is recorded.
 */
const SOURCE = { PACKAGE: "This order", EARLIER: "Same customer, earlier order", STANDARD: "Product standard" };
const unwrap = (res) => res?.data?.data;

export default function NewFullPackageDialog({ open, onClose }) {
  const toast = useToast();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [lines, setLines] = useState(null);
  const [may, setMay] = useState({ bom: false, drawing: false });
  const [line, setLine] = useState(null);
  const [opts, setOpts] = useState(null);
  const [choice, setChoice] = useState("CUSTOM");
  const [bomId, setBomId] = useState("");
  const [designId, setDesignId] = useState("");
  const [revisionId, setRevisionId] = useState("");
  const [apply, setApply] = useState(true);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  /* Reset only when it opens: the list behind it re-renders on live updates, and its onClose is a
     new function each time — that must not wipe a choice half made. */
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    setLine(null); setOpts(null); setQ("");
    const onKey = (e) => { if (e.key === "Escape") closeRef.current?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  /* Order lines, searched as you type. */
  useEffect(() => {
    if (!open) return undefined;
    const mine = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const res = await api.get("/order-packages/new/lines", { params: { q: q.trim() || undefined, limit: 40 } });
        if (mine !== seq.current) return;
        setLines(unwrap(res) || []);
        if (res?.data?.meta?.may) setMay(res.data.meta.may);
      } catch { if (mine === seq.current) setLines([]); }
    }, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [open, q]);

  /* What can go into the chosen line's package. */
  useEffect(() => {
    if (!line) return undefined;
    let live = true;
    setOpts(null); setBomId(""); setDesignId(""); setRevisionId("");
    api.get("/order-packages/new/options", { params: { salesOrder: line.salesOrder._id, line: line.lineId } })
      .then((res) => {
        if (!live) return;
        const o = unwrap(res) || {};
        setOpts(o);
        const usable = (o.kits || []).find((k) => k.bom && k.design);
        setChoice(usable ? usable.key : "CUSTOM");
      })
      .catch((e) => { if (live) { setOpts({ boms: [], designs: [], kits: [] }); toast.error(e.message); } });
    return () => { live = false; };
  }, [line]); // eslint-disable-line react-hooks/exhaustive-deps

  const kits = opts?.kits || [];
  const kit = kits.find((k) => k.key === choice) || null;
  const design = (opts?.designs || []).find((d) => String(d._id) === String(designId));
  const pick = useMemo(() => (kit
    ? { bomId: kit.bom?._id, designPackageId: kit.design?.packageId, designRevisionId: kit.design?.revisionId }
    : { bomId: bomId || undefined, designPackageId: designId || undefined, designRevisionId: revisionId || undefined }), [kit, bomId, designId, revisionId]);
  /* What this person sends: a design user adds the drawing only. */
  const send = { ...(may.bom ? { bomId: pick.bomId } : {}), ...(may.drawing ? { designPackageId: pick.designPackageId, designRevisionId: pick.designRevisionId } : {}) };
  const missing = !line ? "Choose the order line."
    : may.bom && !send.bomId ? "Choose the BOM."
      : may.drawing && !send.designPackageId ? "Choose the drawing."
        : null;

  const create = async () => {
    setBusy(true);
    try {
      const res = await api.post("/order-packages/new", {
        salesOrder: line.salesOrder._id, lineId: line.lineId, ...send, applyToWorkOrders: Boolean(may.bom && apply),
      });
      const out = unwrap(res);
      const done = (out?.applied || []).filter((a) => a.ok).map((a) => a.workOrder);
      const skipped = (out?.applied || []).filter((a) => !a.ok);
      toast.success(`Package ${out?.package?.ref || ""} is complete${done.length ? ` — attached to ${done.join(", ")}` : ""}${skipped.length ? `; not attached: ${skipped.map((a) => `${a.workOrder} (${a.reason})`).join("; ")}` : ""}`);
      onClose();
      if (out?.package?._id) navigate(`/engineering/packages/${out.package._id}`);
    } catch (e) {
      toast.error(e.message || "The package could not be created");
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;
  const bomLine = (b) => (b ? `${b.number || b.code} v${b.version} · ${b.componentCount} component${b.componentCount === 1 ? "" : "s"}${b.isDefault ? " · product default" : ""}` : "—");
  const designLine = (d) => (d ? `${d.number}${d.revisionNo ? ` · ${d.revisionNo}` : ""}${d.title ? ` · ${d.title}` : ""}` : "no approved drawing");
  const needs = (n) => [n.bom && "BOM", n.design && "drawing"].filter(Boolean).join(" + ");

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal nfp" role="dialog" aria-modal="true" aria-labelledby="nfp-title" onClick={(e) => e.stopPropagation()}>
        <div className="nfp__head">
          <h3 className="s-modal__title" id="nfp-title"><Boxes size={17} style={{ verticalAlign: "-3px" }} /> New full package</h3>
          <button type="button" className="li__icon" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>
        <p className="wop-lead">
          An order line's BOM and approved drawing, recorded together.
          {!may.bom && may.drawing ? " You add the drawing; production adds the BOM." : " Both are checked before either is recorded."}
        </p>

        <div className="nfp__step"><b>1</b> Order line</div>
        {line ? (
          <div className="wop-kit is-on">
            <span className="wop-kit__body">
              <span className="wop-kit__head"><b>{line.salesOrder.number} · line {line.lineNo}</b><span className="wop-tag">{line.package?.ref || "new package"}</span></span>
              <span className="wop-kit__row">{line.customer?.name || "—"} · <span className="mono-xs">{line.item.sku}</span> {line.item.name} · {line.quantity} off</span>
            </span>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setLine(null)}>Change</button>
          </div>
        ) : (
          <>
            <label className="opk-search nfp__search"><Search size={14} aria-hidden="true" />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Order, customer or product" aria-label="Search order lines" />
            </label>
            <div className="nfp__lines">
              {lines == null ? <Skeleton height={60} /> : !lines.length ? (
                <p className="muted" style={{ margin: 8 }}>{q ? "Nothing matches." : "Every open order line already has its BOM and drawing."}</p>
              ) : lines.map((l) => (
                <button key={`${l.salesOrder._id}${l.lineId}`} type="button" className="wop-kit nfp__line" onClick={() => setLine(l)}>
                  <span className="wop-kit__body">
                    <span className="wop-kit__head"><b>{l.salesOrder.number} · line {l.lineNo}</b><span className="wop-tag">needs {needs(l.needs)}</span></span>
                    <span className="wop-kit__row">{l.customer?.name || "—"} · <span className="mono-xs">{l.item.sku}</span> {l.item.name} · {l.quantity} off{l.package ? ` · ${l.package.ref}` : ""}</span>
                  </span>
                </button>
              ))}
            </div>
          </>
        )}

        {line && (
          <>
            <div className="nfp__step"><b>2</b> BOM + drawing</div>
            {!opts ? <Skeleton height={90} /> : (
              <div className="wop-list" role="radiogroup" aria-label="Package">
                {kits.map((k) => {
                  const ok = Boolean(k.bom && k.design);
                  return (
                    <label key={k.key} className={`wop-kit${choice === k.key ? " is-on" : ""}${ok ? "" : " is-off"}`}>
                      <input type="radio" name="nfp" disabled={!ok} checked={choice === k.key} onChange={() => setChoice(k.key)} />
                      <span className="wop-kit__body">
                        <span className="wop-kit__head"><b>{k.label}</b><span className="wop-tag">{SOURCE[k.source] || k.source}</span></span>
                        <span className={`wop-kit__row${may.bom ? "" : " is-muted"}`}><Layers size={13} aria-hidden="true" /> BOM {bomLine(k.bom)}{!may.bom ? " — production adds it" : ""}</span>
                        <span className={`wop-kit__row${k.design ? "" : " is-bad"}`}><PencilRuler size={13} aria-hidden="true" /> Drawing {designLine(k.design)}</span>
                      </span>
                    </label>
                  );
                })}
                <label className={`wop-kit${choice === "CUSTOM" ? " is-on" : ""}`}>
                  <input type="radio" name="nfp" checked={choice === "CUSTOM"} onChange={() => setChoice("CUSTOM")} />
                  <span className="wop-kit__body">
                    <span className="wop-kit__head"><b>Choose the BOM and drawing myself</b></span>
                    {choice === "CUSTOM" && (
                      <span className="wop-custom">
                        <Field label={may.bom ? "BOM" : "BOM (production adds it)"}>
                          <Select value={bomId} disabled={!may.bom} onChange={(e) => setBomId(e.target.value)}
                            options={(opts.boms || []).map((b) => ({ value: b._id, label: `${bomLine(b)}${b.scope === "PACKAGE" ? " · this order" : b.salesOrderNumber ? ` · from ${b.salesOrderNumber}` : " · library"}` }))} />
                        </Field>
                        <Field label="Drawing">
                          <Select value={designId} onChange={(e) => { setDesignId(e.target.value); setRevisionId(""); }}
                            options={(opts.designs || []).map((d) => ({ value: d._id, label: `${d.number || d.code} — ${d.title}${d.scope === "PACKAGE" ? " · this order" : ""}` }))} />
                        </Field>
                        <Field label="Revision" hint="Approved revisions only; the newest if left empty.">
                          <Select value={revisionId} disabled={!design} onChange={(e) => setRevisionId(e.target.value)}
                            options={(design?.revisions || []).map((r) => ({ value: r._id, label: `Rev ${r.revisionNo}` }))} />
                        </Field>
                      </span>
                    )}
                  </span>
                </label>
                {!(opts.boms || []).length && <p className="wop-miss"><AlertTriangle size={13} /> No approved BOM of {line.item.sku} yet — create one under Bills of material first.</p>}
                {!(opts.designs || []).length && <p className="wop-miss"><AlertTriangle size={13} /> No approved drawing of {line.item.sku} yet — upload one on the work order (or under Design packages) and have it approved.</p>}
              </div>
            )}

            {may.bom && (
              <label className="wop-send">
                <input type="checkbox" checked={apply} onChange={(e) => setApply(e.target.checked)} />
                <span>Attach it to this line's work orders that have no BOM or drawing yet</span>
              </label>
            )}
          </>
        )}

        <div className="wop-foot">
          {missing ? <span className="wop-miss"><AlertTriangle size={13} aria-hidden="true" /> {missing}</span>
            : <span className="wop-ok"><CheckCircle2 size={13} aria-hidden="true" /> Ready</span>}
          <span style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="button" className="btn btn--primary" disabled={busy || Boolean(missing)} onClick={create}>
              {busy ? "Creating…" : may.bom ? "Create full package" : "Add the drawing"}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
