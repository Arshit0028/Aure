import { Fragment, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { Send, PackagePlus, Download, ExternalLink, Mail, Wrench, Plus } from "lucide-react";
import EmailComposer from "../components/EmailComposer.jsx";
import { api } from "../api/client.js";
import { useResource } from "../api/hooks.js";
import { post } from "../api/client.js";
import { downloadPurchaseOrderPdf } from "../api/workflowApi.js";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  Modal,
  Field,
  Select,
  TextInput,
  fmtDate,
  fmtMoney,
  fmtNum,
} from "../components/primitives.jsx";
import { ApprovalPanel } from "../components/ApprovalPanel.jsx";
import { FileUpload } from "../components/FileUpload.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { PoFulfilment } from "../components/ProcurementPanels.jsx";
import OrderCopy from "../components/purchase/OrderCopy.jsx";
import AddDraftPoLinesModal from "../components/purchase/AddDraftPoLinesModal.jsx";
import ChangePoTerms, { SavedPoTerms } from "../components/purchase/ChangePoTerms.jsx";
import PoTermsRevision from "../components/purchase/PoTermsRevision.jsx";
import { PoAmendmentPanel } from "../components/purchase/PoAmendments.jsx";
import PoPaymentTermsPanel from "../components/purchase/PoPaymentTermsPanel.jsx";
import { ServiceCompletionPanel, ServiceTermsPanel } from "../components/purchase/ServiceCompletions.jsx";
import ItemCell from "../components/ItemCell.jsx";
import RateVsLast, { RateLegend, trendClass } from "../components/purchase/RateVsLast.jsx";
import "../styles/procurement.css";

export default function PurchaseOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  /* Read through the workflow endpoint rather than the CRUD one: it populates
     the requisition, work order and quotation this order came from, which is
     what makes the trail at the bottom of the rail resolvable. Writes still go
     to /purchase/orders/*, which owns the lifecycle. */
  const {
    data: po,
    reload,
  } = useResource(`/workflow/purchase-orders/${id}`);
  const { data: files, reload: reloadFiles } = useResource("/files", {
    entityType: "PurchaseOrder",
    entityId: id,
  });
  const { data: warehouses } = useResource("/masters/warehouses", { limit: 50 });
  const [receiving, setReceiving] = useState(false);
  const [receipt, setReceipt] = useState({
    warehouse: "",
    supplierDcNumber: "",
    lines: {},
  });
  const [busy, setBusy] = useState(false);
  const [copyOrder,setCopyOrder] = useState(null);
  const [termsOrder, setTermsOrder] = useState(null);
  const [addingLines, setAddingLines] = useState(false);
  const [printing, setPrinting] = useState(false);
  /* Hooks stay above the loading return below. */
  const [mail, setMail] = useState(null);
  const [mailBusy, setMailBusy] = useState(false);
  const toast = useToast();
  const { can } = useAuth();

  if (!po || po._id !== id) return <Skeleton height={300} />;
  /* A service PO: completed on this page, never received at the gate. */
  const service = po.poType === "SERVICE";

  /* An unapproved order still prints, watermarked. A buyer walking a paper copy
     to an approver is a real thing, and blocking it only moves the work into
     email — but it will not print clean until the approval has landed. */
  const isApproved =
    ["APPROVED", "PARTIAL", "COMPLETED"].includes(po.status) ||
    Boolean(po.approvedAt);

  const hasAmendments = ["APPROVED", "PARTIAL", "COMPLETED", "CLOSED"].includes(po.status);

  const printPdf = async (inline) => {
    setPrinting(true);
    try {
      await downloadPurchaseOrderPdf(id, { inline });
    } catch (err) {
      toast.error(err.message || "Could not produce the PDF");
    } finally {
      setPrinting(false);
    }
  };

  const submit = async () => {
    setBusy(true);
    try {
      await post(`/purchase/orders/${id}/submit`);
      toast.success("Sent for approval");
      reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const createGrn = async () => {
    setBusy(true);
    try {
      const lines = po.lines
        .map((l) => ({
          item: l.item?._id || l.item,
          purchaseOrderLine: l._id,
          orderedQty: l.quantity,
          receivedQty: Number(
            receipt.lines[l._id] ??
              Math.max(0, l.quantity - (l.receivedQty || 0)),
          ),
          rate: l.rate,
        }))
        .filter((l) => l.receivedQty > 0);
      if (!lines.length) {
        toast.error("Enter a received quantity on at least one line");
        return;
      }
      const { data } = await post("/purchase/grns", {
        purchaseOrder: po._id,
        warehouse: receipt.warehouse,
        supplierDcNumber: receipt.supplierDcNumber,
        lines,
      });
      toast.success(`Goods receipt ${data.number} created`);
      setReceiving(false);
      navigate(`/inventory/grns/${data._id}`);
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const openMail = async () => {
    try { const r = await api.get(`/mail/purchase-orders/${po._id}/compose`); setMail(r.data?.data ?? r.data); }
    catch (e) { toast.error(e?.response?.data?.error?.message || e.message); }
  };
  const sendMail = async (payload) => {
    setMailBusy(true);
    try {
      const r = await api.post(`/mail/purchase-orders/${po._id}/send`, payload);
      const out = r.data?.data ?? r.data;
      toast.success(`${po.number} e-mailed to ${out.to.join(", ")}`);
      setMail(null);
    } finally { setMailBusy(false); }
  };

  return (
    <>
      {addingLines && po.status === "DRAFT" && (
        <AddDraftPoLinesModal
          po={po}
          onClose={() => setAddingLines(false)}
          onSaved={async (count) => {
            await reload({ fresh: true });
            setAddingLines(false);
            toast.success(`Added ${count} item${count === 1 ? "" : "s"} to draft ${po.number}`);
          }}
        />
      )}
      {copyOrder?._id === po._id && <OrderCopy po={copyOrder} close={()=>setCopyOrder(null)}
        saved={async()=>{await reload({fresh:true});setCopyOrder(null);toast.success("Updated this PO only. Check the draft PDF.");}} />}
      {termsOrder?._id === po._id && <ChangePoTerms po={termsOrder}
        onClose={() => setTermsOrder(null)}
        onSaved={async () => {
          await reload({ fresh: true });
          setTermsOrder(null);
          toast.success("Terms saved. Check the updated Draft PDF.");
        }}
      />}
      {mail && (
        <EmailComposer
          title={`Email ${mail.number} to ${mail.supplierName || "the supplier"}`}
          initial={{ to: mail.to, subject: mail.subject, body: mail.body }}
          attachments={mail.attachments}
          busy={mailBusy}
          onClose={() => setMail(null)}
          onSend={sendMail}
        />
      )}
      <PageHeader
        eyebrow={service ? <span className="spo-badge"><Wrench size={12} /> Service purchase order</span> : "Purchase order"}
        title={po.revision ? `${po.number} · A${po.revision}` : po.number}
        subtitle={`${po.supplier?.name || ""} · expected ${fmtDate(po.expectedDate)}`}
        actions={
          <>
            <StatusPill value={po.status} />
            {po.status === "DRAFT" && !(po.nationalProject && po.materialRequest) && can("purchase.create", "purchase.update") && (
              <button className="btn" disabled={busy || printing} onClick={() => setAddingLines(true)}>
                <Plus size={14} /> Add items
              </button>
            )}
            {!isApproved && !po.revision && ["DRAFT","PENDING_APPROVAL"].includes(po.status) &&
              can("purchase.create", "purchase.update") && (
                <>
                <button className="btn" disabled={busy || printing} onClick={() => setCopyOrder(po)}>Edit terms &amp; CAT numbers</button>
                <button className="btn" disabled={busy || printing} onClick={() => setTermsOrder(po)}>
                  Change T&C template
                </button></>
              )}
            {po.status === "DRAFT" && can("purchase.create") && (
              <button
                className="btn btn-signal"
                disabled={busy}
                onClick={submit}
              >
                <Send size={14} /> Submit for approval
              </button>
            )}
            {/* Receiving is the store's (round 66): gate entry, GRN, post. */}
            {!service && (["APPROVED", "RELEASED", "PARTIAL"].includes(po.status) || (po.status === "COMPLETED" && po.receiptStatus !== "RECEIVED")) &&
              can("inventory.create", "inventory.update", "inventory.post") && (
                <button
                  className="btn btn-signal"
                  onClick={() => navigate(`/inventory/gate-entries?po=${encodeURIComponent(po._id)}`)}
                  title="Purchase-order material is received at the gate: counted, inspected, then posted"
                >
                  <PackagePlus size={14} /> Receive at the gate
                </button>
              )}
            {["APPROVED", "PARTIAL", "COMPLETED"].includes(po.status) && can("purchase.update", "purchase.approve") && (
              <button className="btn btn-ghost" onClick={openMail} title="E-mail the approved order to the supplier, with the PDF attached">
                <Mail size={14} /> Email to supplier
              </button>
            )}
            {can("purchase.read") && (
              <>
                <button
                  className="btn btn-ghost"
                  disabled={printing}
                  onClick={() => printPdf(true)}
                  title="Open in a new tab"
                >
                  <ExternalLink size={14} /> Preview
                </button>
                <button
                  className="btn btn-ghost"
                  disabled={printing}
                  onClick={() => printPdf(false)}
                  title={
                    isApproved
                      ? "Download the approved order"
                      : "Downloads watermarked until approved"
                  }
                >
                  <Download size={14} />{" "}
                  {isApproved ? "Download PDF" : "Draft PDF"}
                </button>
              </>
            )}
          </>
        }
      />

      {hasAmendments && <PoTermsRevision
        key={[id, po.revision, po.receiptStatus, po.billingStatus, po.status].join("-")}
        po={po} onChanged={reload} />}

      {/* Two columns on a desk, one on a phone (styles/procurement.css). */}
      <div className="grid po-detail-grid">
        <div className="stack">
          {po.nationalProject&&<Panel title="National project"><Link to={`/projects/${po.nationalProject}`}>{po.projectNumber||"Open project"}</Link>{po.projectPointCode&&<p>BOQ point {po.projectPointCode}</p>}</Panel>}
          <Panel
            title={"Order lines · " + (po.lines?.length || 0)}
            actions={po.status === "DRAFT" && !(po.nationalProject && po.materialRequest) && can("purchase.create", "purchase.update") ? (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setAddingLines(true)}>
                <Plus size={13} /> Add items
              </button>
            ) : undefined}
            padded={false}
          >
            {po.lines?.some((l) => l.lastPurchase) && <RateLegend />}
            {po.lines?.some(l=>l.uomDisplay&&l.uomDisplay.source!=="ORDER")&&<div role="alert" className="s-nudge s-nudge--warn" style={{margin:10}}>Some historical order units are missing or unresolved. An asterisk (*) means the current Item Master unit, not a verified historical PO unit. Confirm the original unit before sharing the PDF.</div>}
            <div className="table-wrap po-order-lines">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th className="right">Ordered</th>
                    <th className="right">{service ? "Completed" : "Received"}</th>
                    <th className="right">Rate</th>
                    <th className="right">Tax</th>
                    <th className="right">Line total</th>
                  </tr>
                </thead>
                <tbody>
                  {po.lines?.map((l, i) => (
                    <Fragment key={l._id}>
                    {po.lines.some(row => row.lotHeading) && (i === 0 || (po.lines[i - 1].lotHeading || "").toLowerCase() !== (l.lotHeading || "").toLowerCase()) && <tr><th colSpan={6} scope="rowgroup" style={{ textAlign: "left", fontWeight: 650, paddingBlock: 12 }}>{l.lotHeading || "Ungrouped items"}</th></tr>}
                    <tr className={trendClass(l.trend)}>
                      <td>
                        <ItemCell name={l.item?.name || l.description} sku={l.item?.sku} />
                        {l.catalogueNo && <div className="po-line-note">CAT No. {l.catalogueNo}</div>}
                        {po.nationalProject && l.allocations?.filter(a => a.projectPoint).map(a =>
                          <div className="po-line-note" key={a.materialRequestLine}>
                            BOQ {a.projectPointCode} · {a.materialRequestNumber} · {a.quantity}
                          </div>)}
                        {l.item?.name && l.description && l.description !== l.item.name && <div className="po-line-note">{l.description}</div>}
                        {/* The store's or buyer's note on the line — in the ERP only (round 69). */}
                        {l.remarks && <div className="po-line-note">{l.remarks}</div>}
                      </td>
                      <td className="right cell-num">{fmtNum(l.quantity)} {l.uom?.code || (l.uomDisplay?.code ? `${l.uomDisplay.code}${l.uomDisplay.source === "MASTER_FALLBACK" ? "*" : ""}` : "Unit not set")}</td>
                      <td className="right cell-num">
                        {fmtNum(l.receivedQty || 0)} {l.uom?.code || (l.uomDisplay?.code ? `${l.uomDisplay.code}${l.uomDisplay.source === "MASTER_FALLBACK" ? "*" : ""}` : "Unit not set")}
                      </td>
                      <td className="right">
                        <div className="pt-cell">
                          <span className="cell-num">{fmtMoney(l.rate)}</span>
                          {/* Against the item's last purchase before this order: dearer red, cheaper green (round 65). */}
                          {l.trend !== undefined && <RateVsLast rate={l.currentNetRate??l.rate} last={l.lastPurchase} trend={l.trend} deltaPct={l.deltaPct} compact />}
                        </div>
                      </td>
                      <td className="right cell-num">
                        {fmtMoney(l.taxAmount)}
                      </td>
                      <td className="right cell-num">
                        {fmtMoney(l.lineTotal)}
                      </td>
                    </tr>
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {po.includedScope?.length > 0 && <section style={{padding:16}}>
              <strong>Included in quoted prices</strong>
              <ul>{po.includedScope.map((note,index)=><li key={index}>{note}</li>)}</ul>
            </section>}
            <div className="panel-foot" style={{ justifyContent: "flex-end" }}>
              <dl
                className="kv"
                style={{
                  gridTemplateColumns: "140px 120px",
                  textAlign: "right",
                }}
              >
                <dt>Subtotal</dt>
                <dd className="cell-num">{fmtMoney(po.subTotal)}</dd>
                <dt>Tax</dt>
                <dd className="cell-num">{fmtMoney(po.taxTotal)}</dd>
                <dt>
                  <strong>Grand total</strong>
                </dt>
                <dd className="cell-num">
                  <strong>{fmtMoney(po.grandTotal)}</strong>
                </dd>
              </dl>
            </div>
          </Panel>


        </div>

        <div className="stack">
          <Panel title="Approval">
            <ApprovalPanel key={po.approval?.requestId || "draft"}
              requestId={po.approval?.requestId}
              decisionUrl={`/purchase/orders/${id}/decision`}
              onDecided={reload}
            />
          </Panel>
          <Panel title="Order detail">
            <dl className="kv">
              <dt>Type</dt>
              <dd>{service ? "Service (no stock)" : "Material"}</dd>
              <dt>Supplier</dt>
              <dd>{po.supplier?.name}</dd>
              <dt>Ordered</dt>
              <dd>{fmtDate(po.date)}</dd>
              <dt>Expected</dt>
              <dd>{fmtDate(po.expectedDate)}</dd>
              <dt>Payment terms</dt>
              <dd>{[po.paymentTerms, po.paymentTermDays != null ? `${po.paymentTermDays} days` : ""].filter(Boolean).join(" · ") || "—"}</dd>
              {po.deliveryTerms && (<><dt>Delivery terms</dt><dd>{po.deliveryTerms}</dd></>)}
              <dt>Receipt</dt>
              <dd>
                <StatusPill value={po.receiptStatus} />
              </dd>
              <dt>Billing</dt>
              <dd>
                <StatusPill value={po.billingStatus} />
              </dd>
              {po.manualReason && (
                <>
                  <dt>{service ? "Why" : "Manual, because"}</dt>
                  <dd>{po.manualReason}</dd>
                </>
              )}
              {/* The plant's own notes: read here, never printed on the supplier's copy (round 69). */}
              {po.remarks && (
                <>
                  <dt>Note</dt>
                  <dd className="po-note">{po.remarks}</dd>
                </>
              )}
              {(po.rfq?.selectionReason || po.rfq?.awardReason) && (
                <>
                  <dt>Why this supplier</dt>
                  <dd className="po-note">
                    {po.rfq.selectionReason || po.rfq.awardReason}
                  </dd>
                </>
              )}
              {po.approvedAt && (
                <>
                  <dt>Approved</dt>
                  <dd>{fmtDate(po.approvedAt)}</dd>
                </>
              )}
            </dl>
          </Panel>

          {(po.materialRequest ||
            po.workOrder ||
            po.salesOrder ||
            po.supplierQuotation) && (
            <Panel title={service ? "Service for" : "Where this came from"}>
              <dl className="kv">
                {po.materialRequest && (
                  <>
                    <dt>Requisition</dt>
                    <dd>
                      <Link
                        className="mono"
                        to={`/workflow/requisitions/${po.materialRequest._id || po.materialRequest}`}
                      >
                        {po.materialRequest.number || "open"}
                      </Link>
                    </dd>
                  </>
                )}
                {po.workOrder && (
                  <>
                    <dt>Work order</dt>
                    <dd>
                      <Link
                        className="mono"
                        to={`/workflow/work-orders/${po.workOrder._id || po.workOrder}`}
                      >
                        {po.workOrder.number || "open"}
                      </Link>
                    </dd>
                  </>
                )}
                {po.salesOrder && (
                  <>
                    <dt>Sales order</dt>
                    <dd>
                      <Link
                        className="mono"
                        to={`/sales/orders/${po.salesOrder._id || po.salesOrder}`}
                      >
                        {po.salesOrder.number || "open"}
                      </Link>
                    </dd>
                  </>
                )}
                {po.supplierQuotation && (
                  <>
                    <dt>Quotation</dt>
                    <dd className="mono">
                      {po.supplierQuotation.number || "—"}
                    </dd>
                  </>
                )}
                {po.rfq?.selectionReason && (
                  <>
                    <dt>Award basis</dt>
                    <dd>{po.rfq.selectionReason}</dd>
                  </>
                )}
              </dl>
            </Panel>
          )}
        </div>
        <div className="stack po-detail-wide">
          {/* Service PO: the work recorded as completed (what the bill is built from) and the terms it carries. */}
          {service && <ServiceCompletionPanel po={po} onChanged={reload} />}
          {["APPROVED", "RELEASED", "PARTIAL", "COMPLETED"].includes(po.status) && (
            <PoPaymentTermsPanel key={`pt-${id}-${po.status}`} po={po} onChanged={reload} />
          )}
          <PoFulfilment key={id} poId={id} onChanged={reload} />
          {/* Amendments after approval: the original, every revision and its money difference, linked GRNs, bills and payments. */}
          {hasAmendments && <div id="amendments"><PoAmendmentPanel key={id + "-" + (po.revision || 0)} poId={id} onChanged={reload} /></div>}

          {!hasAmendments && (service ? <ServiceTermsPanel po={po} /> : <Panel title="Terms and conditions"><SavedPoTerms po={po} /></Panel>)}

          <Panel title="Attachments">
            <FileUpload
              category="vendor-bills"
              entityType="PurchaseOrder"
              entityId={id}
              existing={files || []}
              onUploaded={reloadFiles}
            />
          </Panel>
        </div>
      </div>

      <Modal
        open={receiving}
        onClose={() => setReceiving(false)}
        title="Receive against this order"
        footer={
          <>
            <button className="btn" onClick={() => setReceiving(false)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !receipt.warehouse}
              onClick={createGrn}
            >
              Create goods receipt
            </button>
          </>
        }
      >
        <Field
          label="Receiving warehouse"
          hint="Stock lands here once the receipt is posted."
        >
          <Select
            value={receipt.warehouse}
            onChange={(e) =>
              setReceipt({ ...receipt, warehouse: e.target.value })
            }
            options={(warehouses || []).map((w) => ({
              value: w._id,
              label: `${w.code} — ${w.name}`,
            }))}
          />
        </Field>
        <Field label="Supplier delivery note">
          <TextInput
            value={receipt.supplierDcNumber}
            onChange={(e) =>
              setReceipt({ ...receipt, supplierDcNumber: e.target.value })
            }
            placeholder="DC number on the paperwork"
          />
        </Field>

        <div className="eyebrow" style={{ margin: "14px 0 6px" }}>
          Quantities received
        </div>
        <table className="grid-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Outstanding</th>
              <th className="right">Receiving</th>
            </tr>
          </thead>
          <tbody>
            {po.lines?.map((l) => {
              const outstanding = Math.max(
                0,
                l.quantity - (l.receivedQty || 0),
              );
              return (
                <tr key={l._id}>
                  <td><ItemCell item={l.item} /></td>
                  <td className="right cell-num">{fmtNum(outstanding)}</td>
                  <td className="right">
                    <input
                      className="input num-input"
                      style={{ width: 110, height: 28 }}
                      type="number"
                      defaultValue={outstanding}
                      onChange={(e) =>
                        setReceipt((r) => ({
                          ...r,
                          lines: { ...r.lines, [l._id]: e.target.value },
                        }))
                      }
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Modal>
    </>
  );
}


