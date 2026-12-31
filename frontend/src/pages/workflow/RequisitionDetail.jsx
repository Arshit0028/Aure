import { useEffect, useMemo, useRef, useState } from "react";
import { useProcurementDesk, actionDeskFor, PR_STATUS, PR_TONE } from "./procurementDesk.js";
import { useParams, Link, useNavigate, Navigate } from "react-router-dom";
import { Send, Check, X, Mail, FileText, Scale, Undo2, Layers, UserCheck, UserPlus, Image as ImageIcon, Download } from "lucide-react";
import AssignBuyer from "./AssignBuyer.jsx";
import { useResource } from "../../api/hooks.js";
import {
  cancelRequisition,
  decideRequisition,
  createRfq,
  createPurchaseOrder,
  previewPurchaseOrder,
} from "../../api/workflowApi.js";
import { api, get, post } from "../../api/client.js";
import PoReviewDialog from "../../components/purchase/PoReviewDialog.jsx";
import AssignToSupplier from "./AssignToSupplier.jsx";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  Modal,
  Field,
  Select,
  TextInput,
  TextArea,
  EmptyState,
  fmtDate,
  fmtNum,
  fmtMoney,
} from "../../components/primitives.jsx";
import { ApprovalPanel } from "../../components/ApprovalPanel.jsx";
import "../../styles/procurement.css";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import PrintButton from "../../components/PrintButton.jsx";
import DocumentMailButton from "../../components/DocumentMailButton.jsx";
import ItemCell from "../../components/ItemCell.jsx";

/**
 * The buyer's screen.
 *
 * One rule shapes everything on it: a purchase order is only ever raised
 * against an approved requisition. Until the approval lands, the RFQ and order
 * buttons are not disabled-with-a-tooltip — they are absent, because a button
 * that exists only to refuse is a button people learn to click twice.
 *
 * After approval there are two honest routes, and the screen offers both
 * without preferring one. A rate contract goes straight to the order; real
 * money goes out to three suppliers and comes back through the comparison
 * sheet. Forcing the RFQ on every requisition is how buyers end up raising
 * fake enquiries to satisfy the software.
 *
 * Round 111: every line has a checkbox, with Select All, whatever the requisition's status. The
 * ticked items can be added to a supplier (the supplier-approval step; items already approved keep
 * their approval), and the enquiry and the purchase order take only the ticked items — each for what
 * is still open on it, and an order only with the items approved for its supplier. Every order is
 * reviewed (Review & Confirm) before it is created.
 */
const openQty = (l) => Math.max(0, Math.round((Number(l.quantity || 0) - Number(l.orderedQty || 0)) * 1000) / 1000);
const approvedFor = (l, supplierId) => {
  const it = l.item || {};
  return String(it.preferredSupplier || "") === String(supplierId) || (it.approvedSuppliers || []).some((a) => String(a.supplier?._id || a.supplier) === String(supplierId));
};
const newKey = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `po-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const isDraftOf = (mr) => ["DRAFT", "REJECTED"].includes(mr.status);

export default function RequisitionDetail() {
  const { id } = useParams();
  const {
    data: mr,
    reload,
  } = useResource(`/workflow/requisitions/${id}`);
  /* Suppliers are fetched for the ticked items when the enquiry or order dialog opens (round 111). */

  const [rfqOpen, setRfqOpen] = useState(false);
  const [rfqForm, setRfqForm] = useState({
    supplierIds: [],
    dueDate: "",
    remarks: "",
  });
  const [poOpen, setPoOpen] = useState(false);
  const [poForm, setPoForm] = useState({
    supplier: "",
    expectedDate: "",
    remarks: "",
  });
  const [poQty, setPoQty] = useState({}); // { [lineId]: qtyString } — defaults to openQty(l), editable up or down
  /* Round 111: ticked lines; the supplier assignment; the order under review. */
  const [sel, setSel] = useState(() => new Set());
  const [assignOpen, setAssignOpen] = useState(false);
  const [review, setReview] = useState(null); // { drafts, lines }
  const [reviewErr, setReviewErr] = useState(null);
  const poKey = useRef(newKey());
  const [rfqSuppliers, setRfqSuppliers] = useState(null);
  const [blockedSuppliers,setBlockedSuppliers]=useState([]);
  const [supplierError,setSupplierError]=useState(null);
  const [supplierRefresh,setSupplierRefresh]=useState(0);
  const [decideOpen, setDecideOpen] = useState(null); // 'approve' | 'reject'
  const [comment, setComment] = useState("");
  const [cancelReason, setCancelReason] = useState(null);
  const [busy, setBusy] = useState(false);
  const [photoPreview, setPhotoPreview] = useState(null); // { url, name, isImage }

  useEffect(() => () => {
    if (photoPreview?.url) URL.revokeObjectURL(photoPreview.url);
  }, [photoPreview]);

  const navigate = useNavigate();
  const toast = useToast();
  const { can, user } = useAuth();
  const { desk, rfqBase, readOnly } = useProcurementDesk();
  /* "submit" | "assign": the buyer picker (AssignBuyer). */
  const [picking, setPicking] = useState(null);

  /* The ticked lines that can still be bought (open quantity, not cancelled) — for the enquiry and the order. */
  const selKey = useMemo(() => [...sel].sort().join(","), [sel]);
  const tickedOpenIds = useMemo(() => (mr?.lines || []).filter((l) => sel.has(String(l._id)) && l.status !== "CANCELLED" && openQty(l) > 0).map((l) => String(l._id)), [mr, selKey]); // eslint-disable-line react-hooks/exhaustive-deps
  /* Suppliers approved for the ticked items, each with the items it covers. */
  useEffect(() => {
    if (!(rfqOpen || poOpen) || !tickedOpenIds.length) { setRfqSuppliers(null); setBlockedSuppliers([]); setSupplierError(null); return; }
    let live = true;
    setRfqSuppliers(null);setBlockedSuppliers([]);setSupplierError(null);
    get(`/workflow/requisitions/${id}/suppliers`, { lines: tickedOpenIds.join(","),diagnostics:"true" }, { silent: true })
      .then((r) => { if (live) {const rows=r.data||[];const eligible=rows.filter(s=>s.eligible!==false);setRfqSuppliers(eligible);setBlockedSuppliers(rows.filter(s=>s.eligible===false));setPoForm(f=>({...f,supplier:eligible.some(s=>String(s._id)===String(f.supplier))?f.supplier:eligible.length===1?eligible[0]._id:""}));setRfqForm(f=>({...f,supplierIds:f.supplierIds.filter(id=>eligible.some(s=>String(s._id)===String(id)))}));} })
      .catch(e => { if (live) {setSupplierError(e?.response?.data?.error?.message||e.message||"Could not load supplier eligibility.");setRfqSuppliers(null);} });
    return () => { live = false; };
  }, [id, rfqOpen, poOpen, tickedOpenIds.join(","),supplierRefresh]); // eslint-disable-line react-hooks/exhaustive-deps

  const openAttachment = async (att, downloadOnly = false) => {
    const fileId = att?._id || att;
    const name = att?.originalName || "requisition-attachment";
    try {
      const res = await api.get(`/workflow/requisitions/${id}/attachments/${fileId}`, { responseType: "blob" });
      const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: att?.mimeType || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const isImage = /^image\//i.test(blob.type || att?.mimeType || "");
      if (downloadOnly || !isImage) {
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      } else {
        setPhotoPreview((prev) => {
          if (prev?.url) URL.revokeObjectURL(prev.url);
          return { url, name, isImage };
        });
      }
    } catch (err) {
      toast.error(err.message || "Could not open attachment.");
    }
  };

  if (!mr) return <Skeleton height={340} />;

  /* Opened from a link at the read-only address by someone who can act on it: their own desk. */
  const actionDesk = readOnly ? actionDeskFor(mr, can) : null;
  if (actionDesk) return <Navigate to={`${actionDesk}/${id}`} replace />;

  /* Store submits its own PR; Purchase approves it and buys against it (RFQ / PO);
     Plant flow only looks. The server enforces the same split. */
  const maySubmit = desk === "store" && can("inventory.create", "inventory.update", "admin.update");
  /* Assign / reassign the buyer: the purchase manager any time it is open; the store while it waits for purchase's review. */
  const open = !["CANCELLED", "CLOSED", "COMPLETED"].includes(mr.status);
  const mayEmail = open && !readOnly && can("inventory.create", "inventory.update", "purchase.create", "purchase.update", "purchase.approve", "admin.update");
  const mayAssign = open && !isDraftOf(mr) && (
    (desk === "purchase" && can("purchase.approve", "admin.update")) ||
    (desk === "store" && can("inventory.create", "inventory.update", "admin.update") && mr.status === "PENDING_APPROVAL" && (mr.procurementStatus || "NOT_STARTED") === "NOT_STARTED")
  );
  /* The purchase desk accepts, returns or rejects the store's PR: the purchase team (purchase.approve |
     purchase.update) or the buyer it is assigned to. No approval chain applies to requisitions. */
  const assignedToMe = Boolean(mr.assignment?.to) && String(mr.assignment.to?._id || mr.assignment.to) === String(user?.id || user?._id || "");
  /* Mirrors the server (procurementWorkflow.reviewRight): an assigned requisition is reviewed by
     its buyer or the purchase manager — not by every buyer; an unassigned one by the desk. */
  const mayDecide = desk === "purchase" && (
    can("purchase.approve", "admin.update")
    || (assignedToMe && can("purchase.create", "purchase.update"))
    || (!mr.assignment?.to && can("purchase.update"))
  );
  const pricing = mr.pricing || null;
  const priceOf = (lineId) => pricing?.lines?.find((p) => String(p.line) === String(lineId));
  /* Requisitions are reviewed on the purchase desk. One sent before that (still holding an approval request)
     is decided there too; only a requisition approved in the old chain shows its approval trail. */
  const deskReview = Boolean(mr.review?.state) || !mr.approval?.requestId || mr.status === "PENDING_APPROVAL";
  const mayBuy = desk === "purchase" && can("purchase.create", "purchase.update", "admin.update");

  const approved = mr.status === "APPROVED";
  const isDraft = ["DRAFT", "REJECTED"].includes(mr.status);
  const outstanding = (mr.lines || []).filter(
    (l) => l.quantity - (l.orderedQty || 0) > 0,
  );

  const run = async (fn, onDone) => {
    setBusy(true);
    try {
      const out = await fn();
      onDone?.(out);
      reload();
    } catch (err) {
      toast.error(err.message || "That did not work");
    } finally {
      setBusy(false);
    }
  };

  const decide = () =>
    run(
      () => decideRequisition(id, { action: decideOpen.toUpperCase(), comment }),
      () => {
        toast.success(
          { accept: "Requisition accepted — open for RFQ and PO", reject: "Requisition rejected", return: "Returned to the store for changes" }[decideOpen],
        );
        setDecideOpen(null);
        setComment("");
      },
    );

  /* ---- Round 111: ticked items ---- */
  const lines = mr.lines || [];
  const isServiceLine = (l) => String(l.item?.type || "").toUpperCase() === "SERVICE";
  const openServiceLines = lines.filter((l) => l.status !== "CANCELLED" && openQty(l) > 0 && isServiceLine(l));
  const openMaterialLines = lines.filter((l) => l.status !== "CANCELLED" && openQty(l) > 0 && !isServiceLine(l));
  const hasMixedOpen = openServiceLines.length > 0 && openMaterialLines.length > 0;
  const allTicked = lines.length > 0 && lines.every((l) => sel.has(String(l._id)));
  const someTicked = sel.size > 0 && !allTicked;
  const toggleAll = (on) => setSel(on ? new Set(lines.map((l) => String(l._id))) : new Set());
  const toggleLine = (lid, on) => setSel((s) => { const n = new Set(s); if (on) n.add(lid); else n.delete(lid); return n; });
  const ticked = lines.filter((l) => sel.has(String(l._id)));
  const tickedOpen = ticked.filter((l) => tickedOpenIds.includes(String(l._id)));
  const tickedShut = ticked.filter((l) => !tickedOpenIds.includes(String(l._id)));
  const tickedServiceOpen = tickedOpen.filter(isServiceLine);
  const tickedMaterialOpen = tickedOpen.filter((l) => !isServiceLine(l));
  const mixedTickedPo = tickedServiceOpen.length > 0 && tickedMaterialOpen.length > 0;
  const poKindLabel = tickedServiceOpen.length > 0 && tickedMaterialOpen.length === 0 ? "Service / Subcontract PO" : "Material PO";
  const mayMap = can("purchase.read") && can("purchase.update", "purchase.approve", "inventory.update");
  const label = (l) => l.item?.sku || l.description || "item";
  /* Enquiry: the ticked open items some chosen supplier is approved for. */
  const coveredBy = (lineObj, supplierIds) => supplierIds.some(sid=>(rfqSuppliers||[]).some(s=>String(s._id)===String(sid)&&(s.covers||[]).some(item=>String(item)===String(lineObj.item?._id||lineObj.item))));
  const rfqLines = tickedOpen.filter((l) => coveredBy(l, rfqForm.supplierIds));
  const rfqLeftOut = rfqForm.supplierIds.length ? tickedOpen.filter((l) => !coveredBy(l, rfqForm.supplierIds)) : [];
  /* Order: the ticked open items approved for the chosen supplier. */
  const poLines = poForm.supplier ? tickedOpen.filter((l) => coveredBy(l, [poForm.supplier])) : [];
  const poLeftOut = poForm.supplier ? tickedOpen.filter((l) => !coveredBy(l, [poForm.supplier])) : [];
  const poQtyStr = (l) => (Object.hasOwn(poQty, String(l._id)) ? poQty[String(l._id)] : String(openQty(l)));
  const poQtyVal = (l) => Math.round((Number(poQtyStr(l)) || 0) * 1000) / 1000;
  const poQtyInvalid = poLines.some((l) => !(poQtyVal(l) > 0));

  const raiseRfq = () =>
    run(
      () =>
        createRfq(id, {
          supplierIds: rfqForm.supplierIds,
          lineIds: rfqLines.map((l) => l._id),
          dueDate: rfqForm.dueDate || undefined,
          remarks: rfqForm.remarks || undefined,
        }),
      ({ data }) => {
        setRfqOpen(false);
        navigate(`${rfqBase}/${data._id}/comparison`);
      },
    );

  /* The order is built by the server (preview) and reviewed before anything is created. */
  const supplierFeedback = <>{supplierError ? <div role="alert" className="hint">{supplierError} <button className="btn btn-sm" onClick={()=>setSupplierRefresh(x=>x+1)}>Retry</button></div> : rfqSuppliers===null ? <p className="hint">Checking supplier eligibility…</p> : null}{blockedSuppliers.map(s=><div className="hint" key={s._id}><b>{s.name}</b> — item mapping saved; {s.reason} <Link to={`/purchase/suppliers/${s._id}`}>Open supplier</Link></div>)}</>;
  const reviewPo = () =>
    run(
      () => previewPurchaseOrder(id, {
        supplier: poForm.supplier,
        lines: poLines.map((l) => ({ requisitionLine: l._id, quantity: poQtyVal(l) })),
      }),
      ({ data }) => {
        setReviewErr(null);
        poKey.current = newKey();
        setReview({ drafts: [{ key: "po", po: data, subtitle: `against ${mr.number}` }] });
      },
    );

  const confirmPo = async ([edited], submit = false) => {
    setBusy(true); setReviewErr(null);
    try {
      const draft = review.drafts[0].po;
      const { data } = await createPurchaseOrder(id, {
        supplier: poForm.supplier,
        lines: draft.lines.flatMap((l, k) => {
          const e = edited.lines[k];
          const allocs = l.allocations?.length ? l.allocations : [];
          return allocs.map((a) => ({ requisitionLine: a.materialRequestLine, quantity: allocs.length === 1 ? e.quantity : a.quantity, rate: e.rate, discountPct: e.discountPct }));
        }),
        ...edited.header,
        requestKey: poKey.current,
      });
      setReview(null); setPoOpen(false); setPoQty({}); setSel(new Set());
      if (submit) {
        try {
          const result=await post(`/workflow/purchase-orders/${data._id}/submit`, {}, {silent:true});
          toast.success(result.data?.status==="APPROVED" ? `${data.number} approved — use Email to supplier on the order.` : `${data.number} submitted for approval. Email is available after approval.`);
        } catch (e) {
          toast.error(`${data.number} created as a draft; submission could not be confirmed. Open the order to check its status before retrying. ${e.message||""}`);
        }
      } else toast.success(`${data.number} raised as a draft — submit it for approval from the order.`);
      navigate(`/purchase/orders/${data._id}`);
    } catch (err) {
      setReviewErr(err.message || "The order could not be created.");
      // Keep the request key on retry: the previous create may have reached the server.
    } finally { setBusy(false); }
  };

  const toggleSupplier = (sid) =>
    setRfqForm((f) => ({
      ...f,
      supplierIds: f.supplierIds.includes(sid)
        ? f.supplierIds.filter((x) => x !== sid)
        : [...f.supplierIds, sid],
    }));

  return (
    <>
      <PageHeader
        eyebrow="Purchase requisition"
        title={mr.number}
        subtitle={
          (mr.workOrder?.number
            ? `Against ${mr.workOrder.number}`
            : mr.source?.toLowerCase().replace(/_/g, " ")) +
          (mr.salesOrder?.number ? ` · for ${mr.salesOrder.number}` : "") +
          (mr.requiredBy ? ` · needed ${fmtDate(mr.requiredBy)}` : "") +
          (mr.assignment?.toName ? ` · assigned to ${mr.assignment.toName}` : (isDraft ? "" : " · not yet assigned to a buyer"))
        }
        actions={
          <>
            <StatusPill value={PR_STATUS[mr.status] || mr.status} tone={PR_TONE[mr.status]} />
            <PrintButton path={`requisitions/${id}`} />
            {mayEmail && (
              <DocumentMailButton
                path={`/workflow/requisitions/${id}/mail`}
                label="Email purchaser"
                className="btn btn-ghost"
                onSent={reload}
              />
            )}
            {isDraft && maySubmit && (
              <button
                className="btn btn-signal"
                disabled={busy}
                onClick={() => setPicking("submit")}
              >
                <Send size={14} /> Send to purchase
              </button>
            )}
            {mayAssign && (
              <button className="btn btn-ghost" disabled={busy} onClick={() => setPicking("assign")}>
                <UserCheck size={14} /> {mr.assignment?.toName ? "Reassign" : "Assign to buyer"}
              </button>
            )}
            {mr.status === "PENDING_APPROVAL" && mayDecide && (
              <>
                <button
                  className="btn btn-danger"
                  onClick={() => setDecideOpen("reject")}
                >
                  <X size={14} /> Reject
                </button>
                <button
                  className="btn btn-ghost"
                  onClick={() => setDecideOpen("return")}
                >
                  <Undo2 size={14} /> Return
                </button>
                <button
                  className="btn btn-signal"
                  onClick={() => setDecideOpen("accept")}
                >
                  <Check size={14} /> Accept
                </button>
              </>
            )}
            {approved && mayBuy && outstanding.length > 0 && (
              <>
                <button
                  className="btn btn-ghost"
                  disabled={!tickedOpen.length}
                  title={tickedOpen.length ? undefined : "Tick the items to enquire for"}
                  onClick={() => setRfqOpen(true)}
                >
                  <Mail size={14} /> Raise enquiry{tickedOpen.length ? ` (${tickedOpen.length})` : ""}
                </button>
                <button
                  className="btn btn-signal"
                  disabled={!tickedOpen.length}
                  title={tickedOpen.length ? undefined : "Tick the items to order"}
                  onClick={() => setPoOpen(true)}
                >
                  <FileText size={14} /> Purchase order{tickedOpen.length ? ` (${tickedOpen.length})` : ""}
                </button>
                <Link className="btn btn-ghost" to={`/purchase/orders/new?pr=${id}`}>
                  <Layers size={14} /> Consolidate with other PRs
                </Link>
              </>
            )}
          </>
        }
      />

      {mr.nationalProject && <div className="banner" style={{ marginBottom:14 }}>
        <strong>Project BOQ Requisition:</strong>{" "}
        {can("projects.read") ? <Link to={`/projects/${mr.nationalProject}`}>{mr.projectNumber}</Link> : mr.projectNumber}
        {" · BOQ revision "}{mr.projectRevision}{" · "}{new Set(mr.lines.map(l => l.projectPoint)).size} BOQ points
        {openMaterialLines.length > 0 && ` · ${openMaterialLines.length} open Material`}
        {openServiceLines.length > 0 && ` · ${openServiceLines.length} open Service/Work`}
        {isDraft && <p>Quantities are held for this request. To change lines, cancel it and select materials again on the project.</p>}
        {isDraft && desk === "store" && can("inventory.update","inventory.cancel") &&
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setCancelReason("")}>Cancel BOQ request</button>}
      </div>}
      {cancelReason !== null && <Modal open title="Cancel BOQ request" onClose={() => setCancelReason(null)}>
        <label>Reason for cancellation
          <textarea value={cancelReason} maxLength={500} onChange={e => setCancelReason(e.target.value)}/>
        </label>
        <button type="button" className="btn btn-danger" disabled={busy || !cancelReason.trim()}
          onClick={() => run(() => cancelRequisition(id,{reason:cancelReason.trim()}), () => setCancelReason(null))}>
          Cancel and release quantities
        </button>
      </Modal>}

      {/* A draft is with the store and nowhere else: said plainly, on both desks. */}
      {isDraft && mr.review?.state !== "RETURNED" && (
        <div className="banner tone-warn" role="status" style={{ marginBottom: 14 }}>
          {maySubmit
            ? <>This requisition is a <b>draft</b>. Purchase cannot see it, accept it or order against it until you send it — use <b>Send to purchase</b> above.</>
            : <>This requisition is still a <b>draft</b> with the store{mr.createdBy?.name ? ` (${mr.createdBy.name})` : ""}. Nothing can be ordered against it until the store sends it.</>}
        </div>
      )}
      {mr.status === "PENDING_APPROVAL" && (
        <div className="banner tone-warn" style={{ marginBottom: 14 }}>
          {`Waiting on the purchase desk${mr.assignment?.toName ? ` (assigned to ${mr.assignment.toName})` : ""} to accept, return or reject it. Nothing is ordered until it is accepted.`}
        </div>
      )}
      {mr.review?.state === "RETURNED" && isDraft && (
        <div className="banner tone-warn" role="status" style={{ marginBottom: 14 }}>
          Returned by {mr.review.byName || "the purchase desk"}{mr.review.at ? ` on ${fmtDate(mr.review.at)}` : ""}: <b>{mr.review.comment}</b>. {mr.nationalProject ? "Check the BOQ before resubmitting." : "Change the requisition and send it again."}
        </div>
      )}
      {mr.review?.state === "REJECTED" && (
        <div className="banner tone-alert" role="status" style={{ marginBottom: 14 }}>
          Rejected by {mr.review.byName || "the purchase desk"}: <b>{mr.review.comment}</b>
        </div>
      )}

      <div className="pc-grid">
        <div className="stack">
          <Panel title={mr.nationalProject ? "Requested BOQ lines & materials" : "Requested material"} padded={false}>
            {/* Round 111: tick the items to act on — any status; the actions say what each one can do. */}
            {lines.length > 0 && (
              <div className="pr-selbar" role="region" aria-label="Ticked items">
                <span className="pr-selbar__count">{sel.size ? `${sel.size} of ${lines.length} item${lines.length === 1 ? "" : "s"} ticked` : "Tick items to add them to a supplier, enquire or order them"}</span>
                {hasMixedOpen && (
                  <>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSel(new Set(openMaterialLines.map((l) => String(l._id))))}>
                      Tick Material ({openMaterialLines.length})
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSel(new Set(openServiceLines.map((l) => String(l._id))))}>
                      Tick Service/Work ({openServiceLines.length})
                    </button>
                  </>
                )}
                {mayMap && (
                  <button className="btn btn-sm btn-ghost" disabled={!sel.size} onClick={() => setAssignOpen(true)}>
                    <UserPlus size={13} /> Add Selected Items to Supplier
                  </button>
                )}
                {approved && mayBuy && (
                  <>
                    <button className="btn btn-sm btn-ghost" disabled={!tickedOpen.length} onClick={() => setRfqOpen(true)}><Mail size={13} /> Enquiry for ticked</button>
                    <button className="btn btn-sm btn-ghost" disabled={!tickedOpen.length} onClick={() => setPoOpen(true)}><FileText size={13} /> Order ticked</button>
                  </>
                )}
              </div>
            )}
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th className="pr-check">
                      <input type="checkbox" aria-label="Select all items" checked={allTicked}
                        ref={(el) => { if (el) el.indeterminate = someTicked; }}
                        onChange={(e) => toggleAll(e.target.checked)} />
                    </th>
                    <th className="pr-item">Item</th>
                    <th className="right">{mr.nationalProject ? "BOQ / Plan" : "BOM needs"}</th>
                    <th className="right">Free stock</th>
                    <th className="right">Requested</th>
                    <th className="right">Ordered</th>
                    <th className="right">Open</th>
                    <th>Purchase orders</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(mr.lines || []).map((l) => (
                    <tr key={l._id} className={sel.has(String(l._id)) ? "is-selected" : undefined}>
                      <td className="pr-check">
                        <input type="checkbox" aria-label={`Select ${l.item?.sku || l.description || "item"}`} checked={sel.has(String(l._id))}
                          onChange={(e) => toggleLine(String(l._id), e.target.checked)} />
                      </td>
                      <td className="pr-item">
                        <ItemCell
                          name={l.item?.name || l.description}
                          sku={l.item?.sku}
                          extra={[
                            l.projectPointCode ? `BOQ ${l.projectPointCode}` : "",
                            isServiceLine(l) ? "Service / Work" : (mr.nationalProject ? "Material" : ""),
                            l.remarks && !l.remarks.startsWith(`BOQ ${l.projectPointCode || ""}`) ? l.remarks : "",
                          ].filter(Boolean).join(" · ") || undefined}
                        />
                      </td>
                      <td className="right cell-num muted">
                        {fmtNum(l.bomQty)}
                      </td>
                      <td className="right cell-num muted">
                        {fmtNum(l.availableQty)}
                      </td>
                      <td className="right cell-num">
                        <strong>{fmtNum(l.quantity)}</strong>{" "}
                        {l.uom?.code || ""}
                      </td>
                      <td className="right cell-num">
                        {fmtNum(l.orderedQty || 0)}
                        {Number(l.orderedQty || 0) > Number(l.quantity || 0) + 1e-9 && (
                          <div className="cr-small por-over">
                            +{fmtNum(Math.round((Number(l.orderedQty) - Number(l.quantity)) * 1000) / 1000)} extra
                          </div>
                        )}
                      </td>
                      <td className="right cell-num">
                        {l.status === "CANCELLED" ? <span className="muted">—</span> : <>{fmtNum(openQty(l))} {l.uom?.code || ""}</>}
                      </td>
                      <td>
                        {/* Which orders buy this line — no price here: a requisition is a request (round 65). */}
                        {priceOf(l._id)?.orders?.length ? (
                          <div className="pr-pos">
                            {priceOf(l._id).orders.map((o) => (
                              <div key={`${o.po}-${o.quantity}`}>
                                <Link className="mono" to={`/purchase/orders/${o.po}`}>{o.number}</Link>
                                <span className="muted"> · {fmtNum(o.quantity)}{o.supplier ? ` · ${o.supplier}` : ""}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <span
                          className={`s-chip ${l.status === "ORDERED" ? "s-chip--good" : l.status === "PARTIAL" ? "s-chip--warn" : "s-chip--neutral"}`}
                        >
                          {(l.status || "OPEN").toLowerCase()}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Enquiries" padded={false}>
            {(mr.rfqs || []).length === 0 ? (
              <div style={{ padding: 20 }}>
                <EmptyState
                  title="No enquiry raised"
                  body={
                    approved
                      ? "Send this out to suppliers to build a comparison sheet, or go straight to a purchase order if you are on a rate contract."
                      : "An enquiry can only go out once the requisition is approved."
                  }
                />
              </div>
            ) : (
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Enquiry</th>
                    <th>Sent to</th>
                    <th>Due</th>
                    <th>Status</th>
                    <th className="right"></th>
                  </tr>
                </thead>
                <tbody>
                  {mr.rfqs.map((r) => (
                    <tr key={r._id}>
                      <td className="cell-key mono">{r.number}</td>
                      <td>{r.suppliers?.length || 0} supplier(s)</td>
                      <td>{fmtDate(r.dueDate)}</td>
                      <td>
                        <StatusPill value={r.status} />
                      </td>
                      <td className="right">
                        <Link
                          className="btn btn-sm btn-ghost"
                          to={`${rfqBase}/${r._id}/comparison`}
                        >
                          <Scale size={13} /> Comparison
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>

          {(mr.purchaseOrders || []).length > 0 && (
            <Panel title="Purchase orders" padded={false}>
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Date</th>
                    <th>Status</th>
                    <th>Receipt</th>
                    {desk === "purchase" && <th className="right">Order value</th>}
                  </tr>
                </thead>
                <tbody>
                  {mr.purchaseOrders.map((po) => (
                    <tr key={po._id}>
                      <td>
                        <Link
                          className="mono"
                          to={`/purchase/orders/${po._id}`}
                        >
                          {po.number}
                        </Link>
                      </td>
                      <td>{fmtDate(po.date)}</td>
                      <td>
                        <StatusPill value={po.status} />
                      </td>
                      <td>
                        <StatusPill value={po.receiptStatus} />
                      </td>
                      {/* The order's value is the purchase desk's; the store's view of a requisition carries no prices. */}
                      {desk === "purchase" && (
                        <td className="right cell-num">
                          {fmtMoney(po.grandTotal)}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          )}
        </div>

        <div className="stack">
          <Panel title={deskReview ? "Purchase desk review" : "Approval"}>
            {deskReview ? (
              <dl className="kv">
                <dt>State</dt>
                <dd><StatusPill value={mr.review?.state || (mr.status === "PENDING_APPROVAL" ? "PENDING" : mr.status)} /></dd>
                <dt>By</dt>
                <dd>{mr.review?.byName || (mr.status === "PENDING_APPROVAL" ? (mr.assignment?.toName ? `waiting on ${mr.assignment.toName}` : "waiting on purchase") : "—")}</dd>
                <dt>When</dt>
                <dd>{mr.review?.at ? fmtDate(mr.review.at) : "—"}</dd>
                {mr.review?.comment && (<><dt>Comment</dt><dd>{mr.review.comment}</dd></>)}
              </dl>
            ) : (
              <ApprovalPanel
                requestId={mr.approval?.requestId}
                decisionUrl={`/workflow/requisitions/${id}/decision`}
                readOnly={readOnly || desk === "store"}
                onDecided={reload}
              />
            )}
          </Panel>

          <Panel title="Where this came from">
            <dl className="kv">
              <dt>Source</dt>
              <dd>{(mr.source || "").toLowerCase().replace(/_/g, " ")}</dd>
              <dt>Work order</dt>
              <dd>
                {mr.workOrder?._id ? (
                  <Link
                    className="mono"
                    to={`/workflow/work-orders/${mr.workOrder._id}`}
                  >
                    {mr.workOrder.number}
                  </Link>
                ) : (
                  "—"
                )}
              </dd>
              <dt>Sales order</dt>
              <dd>
                {mr.salesOrder?._id ? (
                  <Link
                    className="mono"
                    to={`/sales/orders/${mr.salesOrder._id}`}
                  >
                    {mr.salesOrder.number}
                  </Link>
                ) : (
                  "—"
                )}
              </dd>
              <dt>Customer</dt>
              <dd>{mr.customer?.name || "—"}</dd>
              <dt>Specification</dt>
              <dd>{mr.bom ? `${mr.bom.code} v${mr.bom.version}` : "—"}</dd>
              <dt>Store</dt>
              <dd>
                {mr.warehouse
                  ? `${mr.warehouse.code} — ${mr.warehouse.name}`
                  : "—"}
              </dd>
              <dt>Priority</dt>
              <dd>{mr.priority}</dd>
              <dt>Raised</dt>
              <dd>{fmtDate(mr.date)}</dd>
            </dl>
            {mr.remarks && (
              <p className="hint" style={{ marginTop: 8 }}>
                {mr.remarks}
              </p>
            )}
          </Panel>

          {(mr.attachments || []).length > 0 && (
            <Panel title="Scanned photo & attachments">
              <div style={{ display: "grid", gap: 8 }}>
                {mr.attachments.map((att, idx) => {
                  const isImg = /^image\//i.test(att?.mimeType || "");
                  return (
                    <div
                      key={att?._id || idx}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: 10,
                        border: "1px solid var(--border, #e2e8f0)",
                        background: "var(--surface-2, #f8fafc)",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {att?.originalName || `Attachment ${idx + 1}`}
                        </div>
                        {att?.bytes ? (
                          <div className="hint" style={{ margin: 0 }}>
                            {(att.bytes / 1024).toFixed(0)} KB
                          </div>
                        ) : null}
                      </div>
                      <div className="row" style={{ gap: 4 }}>
                        {isImg && (
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => openAttachment(att, false)}>
                            <ImageIcon size={13} /> View
                          </button>
                        )}
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => openAttachment(att, true)} title="Download">
                          <Download size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Panel>
          )}
        </div>
      </div>

      <Modal
        open={Boolean(photoPreview)}
        onClose={() => setPhotoPreview(null)}
        title={photoPreview?.name || "Requisition photo"}
        width={920}
        footer={
          <button type="button" className="btn" onClick={() => setPhotoPreview(null)}>
            Close
          </button>
        }
      >
        {photoPreview?.url && (
          <div style={{ textAlign: "center", background: "#0f172a", borderRadius: 12, padding: 12 }}>
            <img
              src={photoPreview.url}
              alt={photoPreview.name}
              style={{ maxWidth: "100%", maxHeight: "72vh", borderRadius: 8 }}
            />
          </div>
        )}
      </Modal>

      {/* ------------------------------- Decision ------------------------------- */}
      <Modal
        open={Boolean(decideOpen)}
        onClose={() => setDecideOpen(null)}
        title={{ accept: "Accept this requisition", reject: "Reject this requisition", return: "Return to the store" }[decideOpen] || ""}
        footer={
          <>
            <button className="btn" onClick={() => setDecideOpen(null)}>
              Cancel
            </button>
            <button
              className={`btn ${decideOpen === "accept" ? "btn-signal" : decideOpen === "return" ? "btn-ghost" : "btn-danger"}`}
              disabled={busy || (decideOpen !== "accept" && comment.trim().length < 5)}
              onClick={decide}
            >
              {{ accept: "Accept", reject: "Reject", return: "Return to store" }[decideOpen]}
            </button>
          </>
        }
      >
        <Field
          label="Comment"
          hint={
            decideOpen === "accept"
              ? "Optional."
              : decideOpen === "return"
                ? "Required (at least 5 characters). The PR goes back to the store as a draft with this note."
                : "Required (at least 5 characters). A rejected PR is closed; the store raises a new one if still needed."
          }
        >
          <TextArea
            rows={3}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
        </Field>
      </Modal>

      {/* --------------------------------- RFQ --------------------------------- */}
      <Modal
        open={rfqOpen}
        onClose={() => setRfqOpen(false)}
        title="Send an enquiry"
        footer={
          <>
            <button className="btn" onClick={() => setRfqOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !rfqForm.supplierIds.length || !rfqLines.length}
              onClick={raiseRfq}
            >
              Raise enquiry for {rfqLines.length} item(s) to {rfqForm.supplierIds.length || 0} supplier(s)
            </button>
          </>
        }
      >
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          For the {tickedOpen.length} ticked item{tickedOpen.length === 1 ? "" : "s"}, each at what is still open on it:{" "}
          {tickedOpen.map((l) => `${label(l)} × ${fmtNum(openQty(l))} ${l.uom?.code || ""}`.trim()).join(", ")}.
          {tickedShut.length > 0 && <> Left out — fully ordered or cancelled: {tickedShut.map(label).join(", ")}.</>}
        </div>
        <Field label="Reply by">
          <TextInput
            type="date"
            value={rfqForm.dueDate}
            onChange={(e) =>
              setRfqForm({ ...rfqForm, dueDate: e.target.value })
            }
          />
        </Field>

        <div className="eyebrow" style={{ margin: "14px 0 6px" }}>
          Suppliers
        </div>
        <div className="s-choices" style={{ maxHeight: 280, overflow: "auto" }}>
          {(rfqSuppliers || []).map((s) => (
            <button
              key={s._id}
              type="button"
              className={`s-choice${rfqForm.supplierIds.includes(s._id) ? " s-choice--on" : ""}`}
              onClick={() => toggleSupplier(s._id)}
            >
              <div>
                <strong>{s.name}</strong>
                {s.isPreferred && (
                  <span
                    className="s-chip s-chip--sm s-chip--good"
                    style={{ marginLeft: 6 }}
                  >
                    preferred
                  </span>
                )}
                <div className="muted" style={{ fontSize: 12 }}>
                  {s.code}
                  {s.totalItems ? ` · approved for ${s.coversCount} of ${s.totalItems} ticked item${s.totalItems === 1 ? "" : "s"}` : ""}
                  {s.rating ? ` · rated ${s.rating}/5` : ""}
                  {s.onTimeDeliveryPct
                    ? ` · ${s.onTimeDeliveryPct}% on time`
                    : ""}
                </div>
              </div>
            </button>
          ))}
          {supplierFeedback}
          {rfqSuppliers && rfqSuppliers.length === 0 && !blockedSuppliers.length && (
            <p className="hint">
              No supplier is approved for the ticked items. Use <b>Add Selected Items to Supplier</b> first —
              enquiries go only to approved suppliers.
            </p>
          )}
        </div>
        {rfqLeftOut.length > 0 && (
          <p className="hint" role="status" style={{ marginTop: 8 }}>
            Not on this enquiry — none of the chosen suppliers is approved for: <b>{rfqLeftOut.map(label).join(", ")}</b>.
          </p>
        )}

        <Field label="Note to suppliers">
          <TextArea
            rows={2}
            value={rfqForm.remarks}
            onChange={(e) =>
              setRfqForm({ ...rfqForm, remarks: e.target.value })
            }
          />
        </Field>
      </Modal>

      {/* ---------------------------- Purchase order ---------------------------- */}
      <Modal
        open={poOpen}
        onClose={() => { setPoOpen(false); setPoQty({}); }}
        title={mr.nationalProject ? `Raise a ${poKindLabel} (${mr.projectNumber})` : "Raise a purchase order"}
        footer={
          <>
            <button className="btn" onClick={() => { setPoOpen(false); setPoQty({}); }}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || mixedTickedPo || !poForm.supplier || !poLines.length || poQtyInvalid}
              onClick={reviewPo}
            >
              Enter rates & review GST — {poLines.length} item{poLines.length === 1 ? "" : "s"}
            </button>
          </>
        }
      >
        {mixedTickedPo && (
          <div className="banner tone-warn" role="alert" style={{ marginBottom: 12 }}>
            <b>Material items ({tickedMaterialOpen.length}) and Service/Work BOQ lines ({tickedServiceOpen.length}) need separate Purchase Orders.</b>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
              <button type="button" className="btn btn-sm" onClick={() => setSel(new Set(tickedMaterialOpen.map((l) => String(l._id))))}>
                Keep Material lines ({tickedMaterialOpen.length})
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setSel(new Set(tickedServiceOpen.map((l) => String(l._id))))}>
                Keep Service/Work lines ({tickedServiceOpen.length})
              </button>
            </div>
          </div>
        )}
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          {mr.nationalProject
            ? <>This raises a <b>{poKindLabel}</b> linked directly to National project <b>{mr.projectNumber}</b> with per-BOQ-line cost tracking. Completed receipts and vendor bills automatically flow into Project Expenses &amp; Profit.</>
            : <>Starts from each item’s open requisition quantity at the last purchase rate — you can adjust or increase order quantities here or on the review step before creating the draft PO. If you have run an enquiry, award it from the comparison sheet instead to carry quoted rates and selection reason.</>}
        </div>
        <Field label="Supplier" hint="Suppliers approved for at least one ticked item">
          <Select
            value={poForm.supplier}
            onChange={(e) => setPoForm({ ...poForm, supplier: e.target.value })}
            options={(rfqSuppliers || []).map((s) => ({
              value: s._id,
              label: `${s.code} — ${s.name}${s.totalItems ? ` (approved for ${s.coversCount} of ${s.totalItems})` : ""}`,
            }))}
          />
        </Field>
        {supplierFeedback}
        {rfqSuppliers && rfqSuppliers.length === 0 && !blockedSuppliers.length && (
          <div className="hint" style={{ marginTop: 8 }}>
            <p style={{ margin: "0 0 8px" }}>No supplier is approved for the ticked items yet. Map them to a supplier to raise the PO directly:</p>
            {mayMap && (
              <button type="button" className="btn btn-sm" onClick={() => setAssignOpen(true)}>
                <UserPlus size={13} /> Add Ticked Items to Supplier
              </button>
            )}
          </div>
        )}
        {poForm.supplier && (
          <ul className="pr-assign-list" aria-label="Items on this order">
            {poLines.map((l) => {
              const lid = String(l._id);
              const open = openQty(l);
              const valStr = poQtyStr(l);
              const qtyNum = poQtyVal(l);
              const bad = !(qtyNum > 0);
              const extra = qtyNum > open + 1e-9 ? Math.round((qtyNum - open) * 1000) / 1000 : 0;
              return (
                <li key={lid}>
                  <div>
                    <b className="mono">{label(l)}</b> {l.item?.name || l.description}{l.projectPointCode ? ` · BOQ ${l.projectPointCode}` : ""}
                    <div className="cr-small muted">
                      PR open {fmtNum(open)} {l.uom?.code || ""}
                      {extra > 0 && <span className="por-over"> · +{fmtNum(extra)} above PR</span>}
                    </div>
                  </div>
                  <span className="pr-qty-edit">
                    <input
                      className={`input${bad ? " is-invalid" : ""}`}
                      type="number"
                      min="0"
                      step="any"
                      inputMode="decimal"
                      aria-label={`Order quantity for ${label(l)}`}
                      value={valStr}
                      onChange={(e) => setPoQty((q) => ({ ...q, [lid]: e.target.value }))}
                    />
                    <span className="muted cr-small">{l.uom?.code || ""}</span>
                  </span>
                </li>
              );
            })}
            {poLeftOut.map((l) => (
              <li key={l._id} className="muted"><span><b className="mono">{label(l)}</b> not approved for this supplier — left out</span><span className="cell-num">{fmtNum(openQty(l))} {l.uom?.code || ""}</span></li>
            ))}
          </ul>
        )}
        {poForm.supplier && poQtyInvalid && (
          <p className="por-err" role="alert" style={{ marginTop: 8 }}>Enter an order quantity above zero for every selected item.</p>
        )}
        {tickedShut.length > 0 && <p className="hint" style={{ marginTop: 8 }}>Left out — fully ordered or cancelled: {tickedShut.map(label).join(", ")}.</p>}
      </Modal>
      <PoReviewDialog open={Boolean(review)} drafts={review?.drafts || []} busy={busy} error={reviewErr}
        onClose={() => { if (!busy) { setReview(null); setReviewErr(null); } }} onConfirm={confirmPo} allowSubmit />
      <AssignToSupplier open={assignOpen} requisition={mr} lines={ticked} onClose={() => setAssignOpen(false)} onDone={(result) => { setAssignOpen(false); if(result?.supplier?.eligible!==false)setPoForm(f=>({...f,supplier:result?.supplier?._id||""})); setSupplierRefresh(x=>x+1); reload(); }} />
      <AssignBuyer mr={mr} mode={picking || "assign"} open={Boolean(picking)} onClose={() => setPicking(null)} onDone={reload} />
    </>
  );
}
