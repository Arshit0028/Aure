import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, CircleAlert, Plus, Percent, Trash2, ShieldCheck, Search, ChevronLeft, ChevronRight, Package, ClipboardList, Truck, ReceiptText, ArrowRight, X } from "lucide-react";
import { get, getWorkingPlant } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import RateVsLast, { trendClass, rateTrend } from "../../components/purchase/RateVsLast.jsx";
import { Panel, Field, TextInput, TextArea, Modal, EmptyState, TableSkeleton, fmtMoney, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { P2P, errText, idOf, r3 } from "./p2p.js";
import {useProjectPoLink,ProjectPoLink} from "./ProjectPoLink.jsx";
import PoReviewDialog from "../../components/purchase/PoReviewDialog.jsx";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";
import "../../styles/purchase-order-composer.css";
import { filterRequisitions, requisitionPage } from "./poComposer.js";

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
  const projectLink=useProjectPoLink(params.get("project")||"", params.get("point")||"");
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
  // These controls change only which rows are displayed. All allocations stay in picked.
  const [source, setSource] = useState("requisition");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState(prFocus ? "selected" : "all");
  const [requestedPage, setRequestedPage] = useState(0);
  const filteredGroups = useMemo(() => filterRequisitions(groups, {
    query, mode: filter, supplier: head.supplier, picked,
  }), [groups, query, filter, head.supplier, picked]);
  const { page, pageCount, start, end, rows: visibleGroups } = requisitionPage(filteredGroups, requestedPage);
  const selectedCount = Object.keys(picked).length;
  const setRowFilter = (mode) => { setFilter(mode); setRequestedPage(0); };
  const addManual = () => {
    setSource("manual");
    setManual((m) => [...m, { key: newKey(), item: null, quantity: "", rate: "", discountPct: "" }]);
  };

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
        const raw = p.alloc[idOf(l.materialRequestLine)];
        if (raw === "" || raw === undefined) continue;
        const q = Number(raw);
        if (!Number.isFinite(q) || q < 0) bad.push(idOf(l.materialRequestLine));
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
    overAlloc.length > 0 && "Enter a valid non-negative quantity for each requisition line.",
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
    <div className="po-composer">
      <header className="po-page-header">
        <div>
          <Link to="/purchase/orders" className="po-back"><ArrowLeft size={15} /> Purchase orders</Link>
          <h1>New purchase order</h1>
          <p>Combine accepted requisitions or add manual items. GST is calculated from the Item Master.</p>
        </div>
        <button type="button" className="btn po-summary-jump" onClick={() => document.getElementById("po-order-summary")?.scrollIntoView({ block: "start" })}>
          <ReceiptText size={16} /> Order summary <span className="po-count">{lines.length}</span>
        </button>
      </header>

      <div className="po-layout">
        <div className="po-main">
          <ProjectPoLink link={projectLink} draftSubTotal={preview?.subTotal ?? lines.reduce((s, l) => s + (Number(l._qty || 0) * Number(l.rate || 0) * (1 - (Number(l.discountPct || 0) / 100))), 0)} />
          <Panel title={<span className="po-section-title"><Truck size={17} /> Supplier and delivery</span>}>
            <div className="po-fields po-supplier-fields">
              <Field label="Supplier *">
                <select className="select" aria-label="Supplier" value={head.supplier} onChange={(e)=>{const supplier=e.target.value;setHead(h=>({...h,supplier}));setPicked(prev=>Object.fromEntries(Object.entries(prev).map(([id,x])=>[id,{...x,rate:"",discountPct:""}])));setManual(prev=>prev.map(x=>({...x,rate:"",discountPct:""})));setOverrides({});setRequestedPage(0);if(!supplier)setFilter((f)=>f==="approved"?"all":f);}} aria-required="true">
                  <option value="">Choose supplier</option>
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
              <Field label="Payment terms (days)" hint="Leave blank to omit payment days from the PO.">
                <TextInput type="number" min="0" inputMode="numeric" value={head.paymentTermDays} onChange={(e) => setHead({ ...head, paymentTermDays: e.target.value })} />
              </Field>
              <Field label="Freight (₹)"><TextInput type="number" min="0" inputMode="decimal" value={head.freight} onChange={(e) => setHead({ ...head, freight: e.target.value })} /></Field>
            </div>
            {supplier && !supplier.gstin && !supplier.stateCode && (
              <div className="pc-inline-err"><CircleAlert size={15} /> {supplier.name} has no GSTIN or state — CGST/SGST vs IGST cannot be decided. Fix the supplier master first.</div>
            )}
          </Panel>
          <Panel title={<span className="po-section-title"><ClipboardList size={17}/> Order items</span>} padded={false}>
            <div className="po-item-toolbar">
              <div className="po-segment" role="group" aria-label="Order item source">
                <button type="button" aria-pressed={source === "requisition"} onClick={() => setSource("requisition")}>Accepted requisitions <span className="po-count">{selectedCount}</span></button>
                <button type="button" aria-pressed={source === "manual"} onClick={() => setSource("manual")}>Manual lines <span className="po-count">{manual.length}</span></button>
              </div>
              {source === "manual" && manual.length > 0 && <button type="button" className="btn po-secondary" disabled={!head.supplier} onClick={addManual}><Plus size={15}/> Add line</button>}
            </div>
            {projectLink.id && <div className="po-project-note"><CircleAlert size={16}/><span>Project-linked purchases use manual lines.</span><button type="button" className="po-text-button" onClick={() => setSource("manual")}>Go to manual lines <ArrowRight size={13}/></button></div>}
            {source === "requisition" ? <>
              <div className="po-search-tools">
                <div className="po-search"><Search size={17}/><input type="search" aria-label="Search accepted requisitions" placeholder="Search item, SKU, PR or work order" value={query} onChange={(e) => { setQuery(e.target.value); setRequestedPage(0); }}/>{query && <button type="button" className="po-icon-button" aria-label="Clear requisition search" onClick={() => { setQuery(""); setRequestedPage(0); }}><X size={16}/></button>}</div>
                <div className="po-filters" role="group" aria-label="Filter requisitions">
                  <button type="button" aria-pressed={filter === "all"} onClick={() => setRowFilter("all")}>All</button>
                  <button type="button" aria-pressed={filter === "selected"} onClick={() => setRowFilter("selected")}>Selected ({selectedCount})</button>
                  {head.supplier && <button type="button" aria-pressed={filter === "approved"} onClick={() => setRowFilter("approved")}>Supplier approved</button>}
                </div>
                {groups && <div className="po-results" role="status">{filteredGroups.length ? `${start + 1}–${end} of ${filteredGroups.length} items` : "0 items"}{selectedCount > 0 && ` · ${selectedCount} selected across all pages`}</div>}
              </div>
              {!groups && !loadErr && <TableSkeleton rows={4} cols={4} />}
              {loadErr && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {loadErr}</div>}
              {groups && !groups.length && <EmptyState title="Nothing open to order" body="Accepted requisitions with quantity still to order appear here." />}
              {groups?.length > 0 && !filteredGroups.length && <div className="po-empty"><span className="po-empty-icon"><Search size={22}/></span><strong>No matching requisitions</strong><p>Try another search or show all accepted requisitions.</p><button type="button" className="btn po-secondary" onClick={() => { setQuery(""); setRowFilter("all"); }}>Show all items</button></div>}
            {visibleGroups.map((g) => {
              const id = idOf(g.item._id);
              const p = picked[id];
              const mapped = !head.supplier || g.approvedSuppliers.includes(head.supplier);
              return (
                <div key={id} className={`pc-group${p ? " po-group-selected" : ""}`}>
                  <div className="pc-group__head">
                    <label className="pc-group__title">
                      <input type="checkbox" checked={Boolean(p)} onChange={(e) => toggleGroup(g, e.target.checked)} aria-label={`Order ${g.item.sku}`} />
                      <span className="po-item-info"><ItemCell item={g.item} />
                        <div className="muted po-item-meta">{fmtNum(g.open)} {g.item.uom || ""} open on {g.lines.length} PR line{g.lines.length === 1 ? "" : "s"}</div>
                        {head.supplier && <div className="muted po-item-meta">{known(id) ? (lastBy[id] ? `Last supplier PO: ${fmtMoney(lastBy[id].rate)}${lastBy[id].poNumber ? ` · ${lastBy[id].poNumber}` : ""}` : "No prior supplier PO") : "No comparable supplier rate"}</div>}
                      </span>
                    </label>
                    <span className="po-item-tags">
                      {g.taxRate == null ? <span className="pc-tag pc-tag--bad">no GST on Item Master</span> : <span className="pc-tag">GST {g.taxRate}%{g.item.hsnSac ? ` · HSN ${g.item.hsnSac}` : ""}</span>}
                      {!mapped && <span className="pc-tag pc-tag--bad" title="Only items the supplier is approved for can go on its PO">not approved for {supplier?.name || "this supplier"}</span>}
                    </span>
                  </div>
                  <AnimatePresence initial={false}>
                    {p && (
                      <motion.div initial={reduce ? false : { height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={reduce ? undefined : { height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="po-alloc-editor" style={{ overflow: "hidden" }}>
                        {g.lines.map((l) => {
                          const lid = idOf(l.materialRequestLine);
                          const v = p.alloc[lid] ?? "";
                          const bad = overAlloc.includes(lid);
                          const extra = !bad && Number(v) > l.open + 0.0005 ? r3(Number(v) - l.open) : 0;
                          return (
                            <div key={lid} className="pc-alloc">
                              <label>
                                <input type="checkbox" checked={Number(v) > 0} onChange={(e) => setAlloc(id, lid, e.target.checked ? String(l.open) : "")} aria-label={`Include ${l.materialRequestNumber}`} />
                                <span className="mono-xs">{l.materialRequestNumber}</span>
                              </label>
                              <span className="muted">
                                {l.workOrderNumber ? `${l.workOrderNumber} · ` : ""}{l.requiredBy ? `needed ${fmtDate(l.requiredBy)} · ` : ""}open {fmtNum(l.open)} of {fmtNum(l.quantity)} {l.uomCode || ""}
                                {extra > 0 && <span className="por-over"> · +{fmtNum(extra)} above PR</span>}
                              </span>
                              <input className={`input pc-num pc-alloc__qty${bad ? " is-invalid" : ""}`} type="number" min="0" step="any" inputMode="decimal" value={v}
                                aria-label={`Quantity from ${l.materialRequestNumber}`} aria-invalid={bad || undefined}
                                onChange={(e) => setAlloc(id, lid, e.target.value)} />
                            </div>
                          );
                        })}
                        <div className="po-fields po-rate-fields">
                          <Field label="Rate (₹ per unit) *"><TextInput type="number" min="0" step="any" inputMode="decimal" value={p.rate} onChange={(e) => setGroupField(id, "rate", e.target.value)} /></Field>
                          <Field label="Discount %"><TextInput type="number" min="0" max="100" step="any" inputMode="decimal" value={p.discountPct} onChange={(e) => setGroupField(id, "discountPct", e.target.value)} /></Field>
                          <Field label="PO quantity"><div className="po-quantity"><b>{fmtNum(lines.find((x) => x.item === id)?._qty || 0)}</b> {unitsOf(g).length === 1 ? unitsOf(g)[0] : g.item.uom || ""}</div></Field>
                        </div>
                        {known(id) && Number(p.rate) > 0 && <div className="po-rate-history"><RateVsLast rate={net(p.rate,p.discountPct)} last={lastBy[id]} /></div>}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
              {pageCount > 1 && <div className="po-pagination">
                <span>Page {page + 1} of {pageCount}</span>
                <div><button type="button" className="btn po-page-button" aria-label="Previous requisition page" disabled={page === 0} onClick={() => setRequestedPage(page - 1)}><ChevronLeft size={17}/> Previous</button><button type="button" className="btn po-page-button" aria-label="Next requisition page" disabled={page + 1 === pageCount} onClick={() => setRequestedPage(page + 1)}>Next <ChevronRight size={17}/></button></div>
              </div>}
            </> : <div className="po-manual-body">
            {!manual.length && <div className="po-empty">
                  <span className="po-empty-icon"><Package size={22}/></span>
                  <strong>No manual lines</strong>
                  <p>{head.supplier ? "Add approved items from the Item Master and record the reason for buying without a requisition." : "Choose a supplier before adding items approved for that supplier."}</p>
                  <button type="button" className="btn po-secondary" disabled={!head.supplier} onClick={addManual}><Plus size={15}/> Add line</button>
                </div>}
            {manual.map((m, i) => (
              <div key={m.key} className="po-manual-row">
                <div className="po-manual-heading"><strong>Item {i + 1}</strong><button type="button" className="btn btn--ghost btn--sm po-remove" onClick={() => setManual((xs) => xs.filter((x) => x.key !== m.key))} aria-label="Remove manual line"><Trash2 size={14} /> Remove</button></div>
                <div className="po-manual-picker"><Field label="Item *" hint={m.item && head.supplier && m.mappedTo !== head.supplier ? `Not approved for ${supplier?.name || "this supplier"} — pick again` : undefined}>
                  <ItemPicker supplier={supplier ? { _id: supplier._id, name: supplier.name } : null} value={m.item}
                    onChange={(it) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, item: it, mappedTo: it ? head.supplier : undefined, rate: "" } : x)))}
                    invalid={Boolean(m.item && (dupItems.includes(m.item._id) || m.mappedTo !== head.supplier))} />
                </Field></div>
                <Field label="Quantity *"><TextInput type="number" min="0" step="any" inputMode="decimal" value={m.quantity} onChange={(e) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, quantity: e.target.value } : x)))} /></Field>
                <Field label="Rate (₹) *"><TextInput type="number" min="0" step="any" inputMode="decimal" value={m.rate} onChange={(e) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, rate: e.target.value } : x)))} /></Field>
                <Field label="Discount %"><TextInput type="number" min="0" max="100" step="any" inputMode="decimal" value={m.discountPct} onChange={(e) => setManual((xs) => xs.map((x) => (x.key === m.key ? { ...x, discountPct: e.target.value } : x)))} /></Field>
                {m.item && known(m.item._id) && Number(m.rate) > 0 && <div style={{ gridColumn: "1 / -1" }}><RateVsLast rate={net(m.rate,m.discountPct)} last={lastBy[String(m.item._id)]} /></div>}
              </div>
            ))}
            {hasManual && (
              <div className="po-reason"><Field label="Why without a requisition? *" hint="Recorded on the PO and in the audit log.">
                <TextArea rows={2} value={head.manualReason} onChange={(e) => setHead({ ...head, manualReason: e.target.value })} />
              </Field></div>
            )}
            </div>}
          </Panel>
          <Panel title="Remarks"><TextArea rows={2} placeholder="Optional order or delivery instructions" aria-label="Remarks" value={head.remarks} onChange={(e) => setHead({ ...head, remarks: e.target.value })} /></Panel>
        </div>

        <aside className="po-summary" id="po-order-summary" aria-label="Order summary">
          <section className="panel po-summary-card">
            <header className="po-summary-head"><h2 className="po-section-title"><ReceiptText size={18}/> Order summary</h2><span className="po-count" aria-live="polite">{lines.length} {lines.length === 1 ? "line" : "lines"}</span></header>
            <div className="po-summary-scroll">
              <div className="po-total">
                <span>Order total (incl. GST)</span>
                <strong aria-live="polite">{preview ? fmtMoney(preview.grandTotal) : "—"}</strong>
                {previewPending ? <small role="status">Calculating current taxes…</small> : <small>{preview ? (preview.supplyType === "INTRA" ? "Intra-state supply" : "Inter-state supply") : "Calculated after entering item quantities and rates"}</small>}
              </div>
              {!lines.length && <div className="po-empty po-summary-empty"><span className="po-empty-icon"><Package size={22}/></span><strong>No items selected</strong><p>Choose requisitions or add manual lines to build your order.</p></div>}
              {lines.length > 0 && <div className="po-summary-lines">
                {lines.map((l, index) => {
                  const pv = pvLine(l.item);
                  const last = known(l.item) ? lastBy[String(l.item)] : undefined;
                  const item = l._manual ? manual.find((m) => m.item?._id === l.item)?.item : groupOf(l.item)?.item;
                  return (
                    <div key={`${l.item}-${index}`} className={`po-summary-line ${trendClass(rateTrend(net(l.rate,l.discountPct), last).trend) || ""}`}>
                      <div className="po-summary-line-top"><div className="po-summary-item"><ItemCell item={item} name={item?.name || l._label} /></div><strong className="po-line-total">{pv ? fmtMoney(pv.lineTotal) : "—"}</strong></div>
                      <div className="po-summary-line-meta"><span>{fmtNum(l._qty)} × {fmtMoney(l.rate)}{Number(l.discountPct) > 0 ? ` · ${l.discountPct}% off` : ""}</span><span>{pv ? `GST ${pv.taxRate}%` : "GST —"} {pv?.taxSource === "OVERRIDE" && <span className="pc-tag pc-tag--warn">override</span>}{mayOverride && <button type="button" className="po-icon-button" onClick={() => setOverrideFor(l)} aria-label={`Override GST for ${l._label}`} title="Override GST"><Percent size={13} /></button>}</span></div>
                      <div className="po-summary-source">{l._manual ? "Manual line" : `${l.allocations?.length || 0} PR allocation${l.allocations?.length === 1 ? "" : "s"}`}</div>
                      {last !== undefined && l.rate > 0 && <RateVsLast rate={net(l.rate,l.discountPct)} last={last} mini />}
                    </div>
                  );
                })}
              </div>}
              {previewErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {previewErr}</div>}
              {preview && (
                <dl className="po-totals">
                  <dt>Supply</dt><dd>{preview.supplierStateCode} → {preview.deliveryStateCode}</dd>
                  <dt>Taxable value</dt><dd>{fmtMoney(preview.subTotal)}</dd>
                  {preview.supplyType === "INTRA" ? (<><dt>CGST</dt><dd>{fmtMoney(preview.cgstTotal)}</dd><dt>SGST</dt><dd>{fmtMoney(preview.sgstTotal)}</dd></>) : (<><dt>IGST</dt><dd>{fmtMoney(preview.igstTotal)}</dd></>)}
                  {Number(head.freight) > 0 && (<><dt>Freight</dt><dd>{fmtMoney(head.freight)}</dd></>)}
                  <dt>Round off</dt><dd>{fmtMoney(preview.roundOff)}</dd>
                </dl>
              )}
              {problems.length > 0 && lines.length > 0 && <div className="po-validation"><strong><CircleAlert size={15}/> Review required</strong><ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul></div>}
              {saveErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {saveErr}</div>}
            </div>
            <footer className="po-summary-footer">
              <button type="button" className="btn po-primary" disabled={busy || previewPending || problems.length > 0 || Boolean(previewErr)} onClick={startReview}>
                {busy ? "Preparing…" : "Review and raise purchase order"} <ArrowRight size={17}/>
              </button>
              <p>Saved as a draft. Submit for approval from the order page.</p>
              <span className="po-tax-note"><ShieldCheck size={14}/> Tax is fixed when approved.</span>
            </footer>
          </section>
        </aside>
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

