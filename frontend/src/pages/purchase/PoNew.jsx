import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, CircleAlert, Layers, Plus, Percent, Trash2, ShieldCheck } from "lucide-react";
import { get, getWorkingPlant } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import RateVsLast, { trendClass, rateTrend } from "../../components/purchase/RateVsLast.jsx";
import { PageHeader, Panel, Field, TextInput, TextArea, Modal, EmptyState, TableSkeleton, fmtMoney, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { P2P, errText, idOf, r3 } from "./p2p.js";
import {useProjectPoLink,ProjectPoLink} from "./ProjectPoLink.jsx";
import PoReviewDialog from "../../components/purchase/PoReviewDialog.jsx";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";

/**
 * Purchase › New purchase order.
 *
 *   From accepted PRs   pick lines from any number of accepted requisitions;
 *                       the same item from several PRs becomes ONE PO line and
 *                       each PR's share is kept as an allocation (PR number,
 *                       PR line, quantity). Order all of a PR line or part of
 *                       it — the rest stays open on the PR.
 *   Manual              lines without a PR (from the Item Master) need a reason.
 *
 *   GST                 never typed here: the rate is the Item Master's, CGST +
 *                       SGST or IGST from the supplier's and the plant's state.
 *                       The preview is the server's own calculation. Only a
 *                       purchase approver may override a rate, with a reason.
 *
 * The server re-checks everything (open quantity per PR line, rates, tax,
 * permissions) when the PO is saved; a second click cannot raise it twice.
 *
 * Round 111: "Raise purchase order" first opens Review & Confirm — the order as the server would
 * create it, with the supplier's payment terms fetched, editable — and each requisition line shows
 * its own unit (lines of one item in different units are never added up).
 */
const newKey = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `po-${Date.now()}-${Math.random().toString(36).slice(2)}`);
/* The units an item's open requisition lines are in (round 111) — one unit per PO line. */
const unitsOf = (g) => [...new Set((g?.lines || []).map((l) => l.uomCode).filter(Boolean))];

export default function PoNew() {
  const [params] = useSearchParams();
  const prFocus = params.get("pr");
  const projectLink=useProjectPoLink(params.get("project")||"");
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  const mayOverride = can("purchase.approve", "admin.update");
  const reduce = useReducedMotion();

  const [suppliers, setSuppliers] = useState([]);
  const [warehouses, setWarehouses] = useState([]);
  const [groups, setGroups] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const [head, setHead] = useState({ supplier: "", warehouse: "", expectedDate: "", paymentTermDays: "", freight: "", remarks: "", manualReason: "" });
  /* picked[itemId] = { rate, discountPct, alloc: { [prLineId]: qtyString } } */
  const [picked, setPicked] = useState({});
  const [manual, setManual] = useState([]); // [{ key, item, quantity, rate, discountPct }]
  const [overrides, setOverrides] = useState({}); // itemId → { rate, reason }
  const [overrideFor, setOverrideFor] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewErr, setPreviewErr] = useState(null);
  const [previewPending,setPreviewPending]=useState(false);
  const savingRef=useRef(false);
  const attemptRef=useRef(null);
  const [saveErr, setSaveErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const requestKey = useRef(newKey());
  const [review, setReview] = useState(null);
  const [reviewErr, setReviewErr] = useState(null);

  useEffect(() => {
    get("/masters/suppliers", { limit: 500 }, { silent: true }).then((r) => setSuppliers((r.data || []).filter((s) => s.isActive !== false))).catch(() => {});
    get("/masters/warehouses", undefined, { silent: true }).then((r) => setWarehouses(r.data || [])).catch(() => {});
    P2P.requisitionLines().then((r) => {
      const g = r.data || [];
      setGroups(g);
      /* Opened from a PR: pre-select that PR's open lines. */
      if (prFocus) {
        const next = {};
        for (const grp of g) {
          const mine = grp.lines.filter((l) => idOf(l.materialRequest) === prFocus);
          if (!mine.length) continue;
          next[idOf(grp.item._id)] = {
            rate: "",
            discountPct: "",
            alloc: Object.fromEntries(mine.map((l) => [idOf(l.materialRequestLine), String(l.open)])),
          };
        }
        setPicked(next);
      }
    }).catch((e) => setLoadErr(errText(e)));
  }, [prFocus]);

  const supplier = suppliers.find((s) => s._id === head.supplier);
  const groupMap=useMemo(()=>new Map((groups||[]).map(g=>[idOf(g.item._id),g])),[groups]);
  const groupOf = (itemId) => groupMap.get(itemId);

  /* The PO lines as the server will receive them. */
  const lines = useMemo(() => {
    const out = [];
    for (const [itemId, p] of Object.entries(picked)) {
      const g = groupOf(itemId);
      if (!g) continue;
      const allocations = g.lines
        .filter((l) => Number(p.alloc[idOf(l.materialRequestLine)]) > 0)
        .map((l) => ({ materialRequest: idOf(l.materialRequest), materialRequestLine: idOf(l.materialRequestLine), quantity: r3(p.alloc[idOf(l.materialRequestLine)]) }));
      if (!allocations.length) continue;
      out.push({ item: itemId, rate: Number(p.rate) || 0, discountPct: Number(p.discountPct) || 0, allocations, taxOverride: overrides[itemId], _label: `${g.item.name} — ${g.item.sku}`, _qty: r3(allocations.reduce((t, a) => t + a.quantity, 0)) });
    }
    for (const m of manual) {
      if (!m.item) continue;
      out.push({ item: m.item._id, quantity: Number(m.quantity) || 0, rate: Number(m.rate) || 0, discountPct: Number(m.discountPct) || 0, taxOverride: overrides[m.item._id], _label: `${m.item.name} — ${m.item.sku}`, _qty: Number(m.quantity) || 0, _manual: true });
    }
    return out;
  }, [picked, manual, overrides, groups]); // eslint-disable-line react-hooks/exhaustive-deps

  /* The last price paid for each item on the order — each line shows dearer (red) or cheaper (green) as the rate is typed (round 65). */
  const priceItems = useMemo(() => [...new Set([...(groups || []).map((g) => idOf(g.item._id)), ...Object.keys(picked), ...manual.filter((m) => m.item).map((m) => String(m.item._id))])].sort().join(","), [groups, picked, manual]);
  const [priceHistory,setPriceHistory]=useState({key:"",rows:{}});
  const historyKey=String(getWorkingPlant()||"all")+"|"+head.supplier+"|"+head.warehouse+"|"+priceItems;
  const lastBy=priceHistory.key===historyKey?priceHistory.rows:{};
  useEffect(()=>{
    if(!priceItems||!head.supplier)return undefined;
    let cancelled=false;
    const timer=setTimeout(async()=>{
      try{const ids=priceItems.split(",");const batches=[];for(let i=0;i<ids.length;i+=200)batches.push(ids.slice(i,i+200));
        const results=await Promise.all(batches.map(b=>get("/workflow/items/last-purchase",{items:b.join(","),supplier:head.supplier,warehouse:head.warehouse||undefined},{silent:true})));
        if(!cancelled)setPriceHistory({key:historyKey,rows:Object.assign({},...results.map(r=>r.data||{}))});
      }catch{if(!cancelled)setPriceHistory({key:historyKey,rows:{}});}
    },350);
    return()=>{cancelled=true;clearTimeout(timer);};
  },[historyKey]); // historyKey includes all query inputs
  const known=id=>priceHistory.key===historyKey&&Boolean(head.supplier)&&Object.hasOwn(lastBy,String(id));
  const net=(rate,discount)=>Number(rate)*(1-Number(discount||0)/100);

  const dupItems = useMemo(() => {
    const seen = new Map();
    for (const l of lines) seen.set(l.item, (seen.get(l.item) || 0) + 1);
    return [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  }, [lines]);
  const hasManual = lines.some((l) => l._manual);
  const overAlloc = useMemo(() => {
    const bad = [];
    for (const [itemId, p] of Object.entries(picked)) {
      const g = groupOf(itemId);
      for (const l of g?.lines || []) {
        const q = Number(p.alloc[idOf(l.materialRequestLine)] || 0);
        if (q < 0 || q > l.open + 0.0005) bad.push(idOf(l.materialRequestLine));
      }
    }
    return bad;
  }, [picked, groups]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Only items approved for the supplier can go on its PO (the server refuses the rest). */
  const unmappedPr = head.supplier ? lines.filter((l) => !l._manual && !groupOf(l.item)?.approvedSuppliers.includes(head.supplier)) : [];
  const unmappedManual = head.supplier ? manual.filter((m) => m.item && m.mappedTo !== head.supplier) : [];
  const problems = [
    !projectLink.ready && "Choose an accessible National project.",
    projectLink.id && lines.some(l=>!l._manual) && "Project purchases use manual lines; clear requisition selections.",
    !head.supplier && "Choose the supplier.",
    unmappedPr.length > 0 && `${supplier?.name || "This supplier"} is not approved for ${unmappedPr.map((l) => l._label.split(" — ").pop()).join(", ")} — untick ${unmappedPr.length === 1 ? "it" : "them"}, choose a supplier approved for ${unmappedPr.length === 1 ? "it" : "them"}, or approve ${supplier?.name || "the supplier"} for ${unmappedPr.length === 1 ? "it" : "them"} on its page.`,
    unmappedManual.length > 0 && `${unmappedManual.length} manual line${unmappedManual.length === 1 ? " was" : "s were"} picked for another supplier — pick the item again from the items ${supplier?.name || "this supplier"} is approved for, or remove the line.`,
    !lines.length && "Pick at least one requisition line or add a manual line.",
    lines.some((l) => !(l.rate > 0)) && "Every line needs a rate above zero.",
    lines.some((l) => !(l._qty > 0)) && "Every line needs a quantity above zero.",
    overAlloc.length > 0 && "A quantity is more than is still open on its requisition line.",
    dupItems.length > 0 && "An item is both on a requisition line and a manual line — keep it on one line.",
    hasManual && head.manualReason.trim().length < 5 && "Manual lines need the reason for buying without a requisition (at least 5 characters).",
  ].filter(Boolean);

  /* Server-side tax preview, debounced. */
  useEffect(() => {
    if (!head.supplier || !lines.length || lines.some((l) => !(l._qty > 0) || !(l.rate>0))) { setPreview(null); setPreviewErr(null);setPreviewPending(false); return undefined; }
    let cancelled=false;setPreview(null);setPreviewErr(null);setPreviewPending(true);
    const t = setTimeout(() => {
      P2P.taxPreview({
        supplier: head.supplier, warehouse: head.warehouse || undefined, freight: Number(head.freight) || 0,
        lines: lines.map((l) => ({ item: l.item, quantity: l._qty, rate: l.rate, discountPct: l.discountPct, taxOverride: l.taxOverride })),
      }).then((r) => { if(!cancelled){setPreview(r.data);setPreviewErr(null);} }).catch((e) => {if(!cancelled){setPreview(null);setPreviewErr(errText(e));}}).finally(()=>{if(!cancelled)setPreviewPending(false);});
    }, 650);
    return () => {cancelled=true;clearTimeout(t);};
  }, [head.supplier, head.warehouse, head.freight, JSON.stringify(lines.map((l) => [l.item, l._qty, l.rate, l.discountPct, l.taxOverride]))]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleGroup = (g, on) => setPicked((p) => {
    const id = idOf(g.item._id);
    if (!on) { const { [id]: _drop, ...rest } = p; return rest; } // eslint-disable-line no-unused-vars
    return { ...p, [id]: { rate: String(lastBy[id]?.rate || ""), discountPct: "", alloc: Object.fromEntries(g.lines.map((l) => [idOf(l.materialRequestLine), String(l.open)])) } };
  });
  const setAlloc = (itemId, lineId, v) => setPicked((p) => ({ ...p, [itemId]: { ...p[itemId], alloc: { ...p[itemId].alloc, [lineId]: v } } }));
  const setGroupField = (itemId, k, v) => setPicked((p) => ({ ...p, [itemId]: { ...p[itemId], [k]: v } }));

  const body = () => ({
    ...projectLink.payload,
    supplier: head.supplier, warehouse: head.warehouse || undefined, expectedDate: head.expectedDate || undefined,
    paymentTermDays: head.paymentTermDays !== "" ? Number(head.paymentTermDays) : undefined, freight: Number(head.freight) || 0,
    remarks: head.remarks || undefined, manualReason: hasManual ? head.manualReason.trim() : undefined,
    lines: lines.map(({ _label, _qty, _manual, ...l }) => l), // eslint-disable-line no-unused-vars
  });

  /* Round 111: the order as the server would create it, reviewed and corrected first. */
  const startReview = async () => {
    setBusy(true); setSaveErr(null);
    try {
      const { data } = await P2P.previewPo(body());
      setReviewErr(null);
      setReview({ drafts: [{ key: "po", po: data, subtitle: data.manual ? "manual lines" : undefined }] });
    } catch (e) { setSaveErr(errText(e)); } finally { setBusy(false); }
  };

  const save = async ([edited]) => {
    if(savingRef.current)return;savingRef.current=true;
    setBusy(true); setReviewErr(null);
    try {
      const base=body();
      const payload={...base,...edited.header,requestKey:requestKey.current,lines:base.lines.map((l,k)=>{const e=edited.lines[k];const allocations=(l.allocations||[]).map(a=>({...a,quantity:l.allocations.length===1?e.quantity:a.quantity}));return {...l,rate:e.rate,discountPct:e.discountPct,...(allocations.length?{allocations}:{quantity:e.quantity})};})};
      const fingerprint=JSON.stringify(payload);
      if(attemptRef.current&&attemptRef.current!==fingerprint)throw Error("The previous save may already have created a PO. Retry the exact original values or check the PO register before starting a new order.");
      attemptRef.current=fingerprint;
      const {data}=await P2P.createPo(payload);
      setReview(null);
      toast.success(`${data.number} raised as a draft — submit it for approval from the order.`);
      navigate(`/purchase/orders/${data._id}`);
    } catch (e) {
      setReviewErr(errText(e));
      /* The PR lines may have been ordered by someone else meanwhile: refresh what is open. */
      if (e?.status === 409) P2P.requisitionLines().then((r) => setGroups(r.data || [])).catch(() => {});
      // Explicit validation refusals may be corrected. Ambiguous failures retain the payload and key.
      if([400,401,403,404,422].includes(e?.status||e?.response?.status)){attemptRef.current=null;requestKey.current=newKey();}
    } finally { savingRef.current=false;setBusy(false); }
  };

  const pvLine = (itemId) => preview?.lines?.find((l) => idOf(l.item) === itemId);

  return (
    <>
      <Link to="/purchase/orders" className="dsk-back muted"><ArrowLeft size={14} /> Purchase orders</Link>
      <PageHeader eyebrow="Purchase" title="New purchase order"
        subtitle="Combine accepted requisitions into one order — the same item from several PRs becomes one line, each PR's share kept — or add manual lines with a reason. GST comes from the Item Master." />

      <div className="pc-grid">
        <div className="stack">
          <ProjectPoLink link={projectLink}/>
          <Panel title="Supplier and delivery">
            <div className="dsk-form-grid">
              <Field label="Supplier *">
                <select className="select" aria-label="Supplier" value={head.supplier} onChange={(e)=>{const supplier=e.target.value;setHead(h=>({...h,supplier}));setPicked(prev=>Object.fromEntries(Object.entries(prev).map(([id,x])=>[id,{...x,rate:"",discountPct:""}])));setManual(prev=>prev.map(x=>({...x,rate:"",discountPct:""})));setOverrides({});}} aria-required="true">
                  <option value="">Choose…</option>
                  {suppliers.map((s) => <option key={s._id} value={s._id}>{s.code} — {s.name}{s.gstin ? "" : " (no GSTIN)"}</option>)}
                </select>
              </Field>
              <Field label="Deliver to (store)">
                <select className="select" aria-label="Deliver to store" value={head.warehouse} onChange={(e) => setHead({ ...head, warehouse: e.target.value })}>
                  <option value="">From the requisition</option>
                  {warehouses.map((w) => <option key={w._id} value={w._id}>{w.code} — {w.name}</option>)}
                </select>
              </Field>
              <Field label="Expected delivery"><TextInput type="date" value={head.expectedDate} onChange={(e) => setHead({ ...head, expectedDate: e.target.value })} /></Field>
              <Field label="Payment terms (days)" hint={supplier ? `Supplier default ${supplier.paymentTermDays ?? 30}` : undefined}>
                <TextInput type="number" min="0" inputMode="numeric" value={head.paymentTermDays} onChange={(e) => setHead({ ...head, paymentTermDays: e.target.value })} />
              </Field>
              <Field label="Freight (₹)"><TextInput type="number" min="0" inputMode="decimal" value={head.freight} onChange={(e) => setHead({ ...head, freight: e.target.value })} /></Field>
            </div>
            {supplier && !supplier.gstin && !supplier.stateCode && (
              <div className="pc-inline-err"><CircleAlert size={15} /> {supplier.name} has no GSTIN or state — CGST/SGST vs IGST cannot be decided. Fix the supplier master first.</div>
            )}
          </Panel>

          <Panel title={<span><Layers size={15} style={{ verticalAlign: -2 }} /> Accepted requisitions</span>} padded={false}>
            {!groups && !loadErr && <TableSkeleton rows={4} cols={4} />}
            {loadErr && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {loadErr}</div>}
            {groups && !groups.length && <EmptyState title="Nothing open to order" body="Accepted requisitions with quantity still to order appear here. The store raises PRs; the purchase desk accepts them." />}
            {(groups || []).map((g) => {
              const id = idOf(g.item._id);
              const p = picked[id];
              const mapped = !head.supplier || g.approvedSuppliers.includes(head.supplier);
              return (
                <div key={id} className="pc-group">
                  <div className="pc-group__head">
                    <label className="pc-group__title">
                      <input type="checkbox" checked={Boolean(p)} onChange={(e) => toggleGroup(g, e.target.checked)} aria-label={`Order ${g.item.sku}`} />
                      <span><ItemCell item={g.item} />
                        <div className="muted cr-small">{fmtNum(g.open)} {g.item.uom || ""} open on {g.lines.length} PR line{g.lines.length === 1 ? "" : "s"} · same-supplier prior PO {known(idOf(g.item._id)) ? (lastBy[idOf(g.item._id)] ? `${fmtMoney(lastBy[idOf(g.item._id)].rate)}${lastBy[idOf(g.item._id)].poNumber ? ` on ${lastBy[idOf(g.item._id)].poNumber}` : ""}` : "never") : "No comparable rate"}</div>
                      </span>
                    </label>
                    <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {g.taxRate == null ? <span className="pc-tag pc-tag--bad">no GST on Item Master</span> : <span className="pc-tag">GST {g.taxRate}%{g.item.hsnSac ? ` · HSN ${g.item.hsnSac}` : ""}</span>}
                      {!mapped && <span className="pc-tag pc-tag--bad" title="Only items the supplier is approved for can go on its PO">not approved for {supplier?.name || "this supplier"}</span>}
                    </span>
                  </div>
                  <AnimatePresence initial={false}>
                    {p && (
                      <motion.div initial={reduce ? false : { height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={reduce ? undefined : { height: 0, opacity: 0 }} transition={{ duration: 0.2 }} style={{ overflow: "hidden" }}>
                        {g.lines.map((l) => {
                          const lid = idOf(l.materialRequestLine);
                          const v = p.alloc[lid] ?? "";
                          const bad = overAlloc.includes(lid);
                          return (
                            <div key={lid} className="pc-alloc">
                              <label>
                                <input type="checkbox" checked={Number(v) > 0} onChange={(e) => setAlloc(id, lid, e.target.checked ? String(l.open) : "")} aria-label={`Include ${l.materialRequestNumber}`} />
                                <span className="mono-xs">{l.materialRequestNumber}</span>
                              </label>
                              <span className="muted">{l.workOrderNumber ? `${l.workOrderNumber} · ` : ""}{l.requiredBy ? `needed ${fmtDate(l.requiredBy)} · ` : ""}open {fmtNum(l.open)} of {fmtNum(l.quantity)} {l.uomCode || ""}</span>
                              <input className={`input pc-num pc-alloc__qty${bad ? " is-invalid" : ""}`} type="number" min="0" step="any" max={l.open} inputMode="decimal" value={v}
                                aria-label={`Quantity from ${l.materialRequestNumber}`} aria-invalid={bad || undefined}
                                onChange={(e) => setAlloc(id, lid, e.target.value)} />
                            </div>
                          );
                        })}
                        <div className="dsk-form-grid" style={{ marginLeft: 28 }}>
                          <Field label="Rate (₹ per unit) *"><TextInput type="number" min="0" step="any" inputMode="decimal" value={p.rate} onChange={(e) => setGroupField(id, "rate", e.target.value)} /></Field>
                          <Field label="Discount %"><TextInput type="number" min="0" max="100" step="any" inputMode="decimal" value={p.discountPct} onChange={(e) => setGroupField(id, "discountPct", e.target.value)} /></Field>
                          <Field label="PO quantity"><div style={{ paddingTop: 8 }}><b>{fmtNum(lines.find((x) => x.item === id)?._qty || 0)}</b> {unitsOf(g).length === 1 ? unitsOf(g)[0] : g.item.uom || ""}</div></Field>
                        </div>
                        {known(id) && Number(p.rate) > 0 && <div style={{ margin: "0 0 8px 28px" }}><RateVsLast rate={net(p.rate,p.discountPct)} last={lastBy[id]} /></div>}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
          </Panel>

          <Panel title="Manual lines (no requisition)" actions={<button className="btn btn--sm" disabled={!head.supplier} title={head.supplier ? undefined : "Choose the supplier first"} onClick={() => setManual((m) => [...m, { key: newKey(), item: null, quantity: "", rate: "", discountPct: "" }])}><Plus size={13} /> Add line</button>}>
            {!manual.length && <p className="muted" style={{ margin: 0 }}>{head.supplier ? `Only when there is no PR — e.g. an urgent breakdown spare. A manual PO records why. Lines list only the items ${supplier?.name || "the supplier"} is approved for.` : "Choose the supplier first: a manual line lists only the items that supplier is approved for."}</p>}
            {manual.map((m, i) => (
              <div key={m.key} className="dsk-form-grid" style={{ alignItems: "end", borderTop: i ? "1px solid var(--border, #e5e7eb)" : 0, paddingTop: i ? 8 : 0 }}>
                <Field label="Item *" hint={m.item && head.supplier && m.mappedTo !== head.supplier ? `Not approved for ${supplier?.name || "this supplier"} — pick again` : undefined}>
                  <ItemPicker supplier={supplier ? { _id: supplier._id, name: supplier.name } : null} value={m.item}
                    onChange={(it) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, item: it, mappedTo: it ? head.supplier : undefined, rate: "" } : x)))}
                    invalid={Boolean(m.item && (dupItems.includes(m.item._id) || m.mappedTo !== head.supplier))} />
                </Field>
                <Field label="Quantity *"><TextInput type="number" min="0" step="any" inputMode="decimal" value={m.quantity} onChange={(e) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, quantity: e.target.value } : x)))} /></Field>
                <Field label="Rate (₹) *"><TextInput type="number" min="0" step="any" inputMode="decimal" value={m.rate} onChange={(e) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, rate: e.target.value } : x)))} /></Field>
                <Field label="Discount %"><TextInput type="number" min="0" max="100" step="any" inputMode="decimal" value={m.discountPct} onChange={(e) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, discountPct: e.target.value } : x)))} /></Field>
                <div className="field"><button className="btn btn--ghost btn--sm" onClick={() => setManual((xs) => xs.filter((x) => x.key !== m.key))} aria-label="Remove manual line"><Trash2 size={14} /> Remove</button></div>
                {m.item && known(m.item._id) && Number(m.rate) > 0 && <div style={{ gridColumn: "1 / -1" }}><RateVsLast rate={net(m.rate,m.discountPct)} last={lastBy[String(m.item._id)]} /></div>}
              </div>
            ))}
            {hasManual && (
              <Field label="Why without a requisition? *" hint="Recorded on the PO and in the audit log.">
                <TextArea rows={2} value={head.manualReason} onChange={(e) => setHead({ ...head, manualReason: e.target.value })} />
              </Field>
            )}
          </Panel>

          <Panel title="Remarks"><TextArea rows={2} value={head.remarks} onChange={(e) => setHead({ ...head, remarks: e.target.value })} /></Panel>
        </div>

        <div className="pc-sticky stack">
          <Panel title="Lines and GST" padded={false}>
            {!lines.length && <p className="muted" style={{ padding: "10px 14px", margin: 0 }}>Pick lines to see the order.</p>}
            {lines.length > 0 && (
              <div className="table-wrap"><table className="grid-table dsk-table">
                <thead><tr><th>Item</th><th className="num">Qty × rate</th><th className="num">GST</th><th className="num">Line total</th></tr></thead>
                <tbody>{lines.map((l) => {
                  const pv = pvLine(l.item);
                  const last = known(l.item) ? lastBy[String(l.item)] : undefined;
                  return (
                    <tr key={l.item} className={trendClass(rateTrend(net(l.rate,l.discountPct), last).trend)}>
                      <td data-label="Item">{l._label}{l._manual && <span className="pc-tag" style={{ marginLeft: 6 }}>manual</span>}
                        {l.allocations && <div className="muted cr-small">{l.allocations.length} PR allocation{l.allocations.length === 1 ? "" : "s"}</div>}</td>
                      <td data-label="Qty × rate" className="num">{fmtNum(l._qty)} × {fmtMoney(l.rate)}
                        {last !== undefined && l.rate > 0 && <div><RateVsLast rate={net(l.rate,l.discountPct)} last={last} mini /></div>}</td>
                      <td data-label="GST" className="num">
                        {pv ? <>{pv.taxRate}%{pv.taxSource === "OVERRIDE" && <span className="pc-tag pc-tag--warn" style={{ marginLeft: 4 }}>override</span>}</> : "—"}
                        {mayOverride && <button className="btn btn--ghost btn--sm" onClick={() => setOverrideFor(l)} aria-label={`Override GST for ${l._label}`}><Percent size={12} /></button>}
                      </td>
                      <td data-label="Line total" className="num">{pv ? fmtMoney(pv.lineTotal) : "—"}</td>
                    </tr>
                  );
                })}</tbody>
              </table></div>
            )}
            <div style={{ padding: "10px 14px" }}>
              {previewPending&&<p role="status" className="muted">Calculating current taxes…</p>}
               {previewErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {previewErr}</div>}
              {preview && (
                <dl className="pc-sum">
                  <dt>Supply</dt><dd>{preview.supplyType === "INTRA" ? "Within the state" : "Inter-state"} ({preview.supplierStateCode} → {preview.deliveryStateCode})</dd>
                  <dt>Taxable value</dt><dd>{fmtMoney(preview.subTotal)}</dd>
                  {preview.supplyType === "INTRA" ? (<><dt>CGST</dt><dd>{fmtMoney(preview.cgstTotal)}</dd><dt>SGST</dt><dd>{fmtMoney(preview.sgstTotal)}</dd></>) : (<><dt>IGST</dt><dd>{fmtMoney(preview.igstTotal)}</dd></>)}
                  {Number(head.freight) > 0 && (<><dt>Freight</dt><dd>{fmtMoney(head.freight)}</dd></>)}
                  <dt>Round off</dt><dd>{fmtMoney(preview.roundOff)}</dd>
                  <dt className="is-total">Order total</dt><dd className="is-total">{fmtMoney(preview.grandTotal)}</dd>
                </dl>
              )}
              {problems.length > 0 && lines.length > 0 && <ul className="pc-issues">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
              {saveErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {saveErr}</div>}
              <button className="btn btn-signal" style={{ width: "100%", marginTop: 12, minHeight: 44 }} disabled={busy || previewPending || problems.length > 0 || Boolean(previewErr)} onClick={startReview}>
                {busy ? "Preparing…" : "Review and raise purchase order"}
              </button>
              <p className="hint">The order is saved as a draft; submit it for approval from the order page. Tax is fixed on the order when it is approved.</p>
            </div>
          </Panel>
        </div>
      </div>

      <PoReviewDialog open={Boolean(review)} drafts={review?.drafts || []} busy={busy} error={reviewErr}
        onClose={() => { if (!busy) { setReview(null); setReviewErr(null); } }} onConfirm={save} />
      <OverrideModal line={overrideFor} current={overrideFor ? overrides[overrideFor.item] : null} itemRate={overrideFor ? pvLine(overrideFor.item)?.itemTaxRate : null}
        onClose={() => setOverrideFor(null)}
        onSave={(v) => { setOverrides((o) => { const { [overrideFor.item]: _x, ...rest } = o; return v ? { ...rest, [overrideFor.item]: v } : rest; }); setOverrideFor(null); }} />
    </>
  );
}

function OverrideModal({ line, current, itemRate, onClose, onSave }) {
  const [rate, setRate] = useState("");
  const [reason, setReason] = useState("");
  useEffect(() => { setRate(current?.rate != null ? String(current.rate) : ""); setReason(current?.reason || ""); }, [line]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = Number(rate);
  const ok = rate !== "" && n >= 0 && n <= 40 && reason.trim().length >= 5;
  return (
    <Modal open={Boolean(line)} onClose={onClose} title={<span><ShieldCheck size={16} style={{ verticalAlign: -3 }} /> Override GST</span>}
      footer={<>
        {current && <button className="btn btn--ghost" onClick={() => onSave(null)}>Use the Item Master rate</button>}
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-signal" disabled={!ok} onClick={() => onSave({ rate: n, reason: reason.trim() })}>Apply override</button>
      </>}>
      <p className="muted" style={{ marginTop: 0 }}>{line?._label}. Item Master rate: <b>{itemRate != null ? `${itemRate}%` : "not set"}</b>. The override, its reason and who made it are stored on the PO line and in the audit log.</p>
      <Field label="GST rate on this order (%) *"><TextInput type="number" min="0" max="40" step="any" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} /></Field>
      <Field label="Reason *" hint="At least 5 characters — e.g. concessional rate certificate number."><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  );
}

