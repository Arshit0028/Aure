import { useState } from "react";
import { useProcurementDesk } from "./procurementDesk.js";
import { useParams, Link, useNavigate } from "react-router-dom";
import { Send, Check, X, Mail, FileText, Scale } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import {
  submitRequisition,
  decideRequisition,
  createRfq,
  createPurchaseOrder,
} from "../../api/workflowApi.js";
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
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import PrintButton from "../../components/PrintButton.jsx";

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
 */

export default function RequisitionDetail() {
  const { id } = useParams();
  const {
    data: mr,
    loading,
    reload,
  } = useResource(`/workflow/requisitions/${id}`);
  const { data: suppliers } = useResource(
    `/workflow/requisitions/${id}/suppliers`,
    undefined,
    {
      skip: !mr || mr.status !== "APPROVED",
    },
  );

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
  const [decideOpen, setDecideOpen] = useState(null); // 'approve' | 'reject'
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);

  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  const { desk, rfqBase, readOnly } = useProcurementDesk();

  if (loading || !mr) return <Skeleton height={340} />;

  /* Store submits its own PR; Purchase approves it and buys against it (RFQ / PO);
     Plant flow only looks. The server enforces the same split. */
  const maySubmit = desk === "store" && can("inventory.create", "inventory.update", "admin.update");
  const mayDecide = desk === "purchase" && can(
    "purchase.approve",
    "approvals.approve",
    "admin.update",
  );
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
      () => decideRequisition(id, { action: decideOpen, comment }),
      () => {
        toast.success(
          decideOpen === "approve"
            ? "Requisition approved"
            : "Requisition rejected",
        );
        setDecideOpen(null);
        setComment("");
      },
    );

  const raiseRfq = () =>
    run(
      () =>
        createRfq(id, {
          supplierIds: rfqForm.supplierIds,
          dueDate: rfqForm.dueDate || undefined,
          remarks: rfqForm.remarks || undefined,
        }),
      ({ data }) => {
        setRfqOpen(false);
        navigate(`${rfqBase}/${data._id}/comparison`);
      },
    );

  const raisePo = () =>
    run(
      () =>
        createPurchaseOrder(id, {
          supplier: poForm.supplier,
          expectedDate: poForm.expectedDate || undefined,
          remarks: poForm.remarks || undefined,
        }),
      ({ data }) => {
        setPoOpen(false);
        navigate(`/purchase/orders/${data._id}`);
      },
    );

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
          (mr.requiredBy ? ` · needed ${fmtDate(mr.requiredBy)}` : "")
        }
        actions={
          <>
            <StatusPill value={mr.status} />
            <PrintButton path={`requisitions/${id}`} />
            {isDraft && maySubmit && (
              <button
                className="btn btn-signal"
                disabled={busy}
                onClick={() => run(() => submitRequisition(id))}
              >
                <Send size={14} /> Send for approval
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
                  className="btn btn-signal"
                  onClick={() => setDecideOpen("approve")}
                >
                  <Check size={14} /> Approve
                </button>
              </>
            )}
            {approved && mayBuy && outstanding.length > 0 && (
              <>
                <button
                  className="btn btn-ghost"
                  onClick={() => setRfqOpen(true)}
                >
                  <Mail size={14} /> Raise enquiry
                </button>
                <button
                  className="btn btn-signal"
                  onClick={() => setPoOpen(true)}
                >
                  <FileText size={14} /> Purchase order
                </button>
              </>
            )}
          </>
        }
      />

      {mr.status === "PENDING_APPROVAL" && (
        <div className="banner tone-warn" style={{ marginBottom: 14 }}>
          Waiting on approval. Purchasing cannot commit against this requisition
          until it clears — not by enquiry, and not by order.
        </div>
      )}

      <div
        className="grid"
        style={{
          gridTemplateColumns: "minmax(0, 2fr) minmax(320px, 1fr)",
          alignItems: "start",
        }}
      >
        <div className="stack">
          <Panel title="Requested material" padded={false}>
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th className="right">BOM needs</th>
                    <th className="right">Free stock</th>
                    <th className="right">Requested</th>
                    <th className="right">Ordered</th>
                    <th className="right">Est. value</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(mr.lines || []).map((l) => (
                    <tr key={l._id}>
                      <td>
                        <div className="cell-key">{l.item?.sku || "—"}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {l.item?.name || l.description}
                          {l.remarks ? ` · ${l.remarks}` : ""}
                        </div>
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
                      </td>
                      <td className="right cell-num">
                        {fmtMoney((l.quantity || 0) * (l.estimatedRate || 0))}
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
            <div className="panel-foot" style={{ justifyContent: "flex-end" }}>
              <dl
                className="kv"
                style={{
                  gridTemplateColumns: "160px 130px",
                  textAlign: "right",
                }}
              >
                <dt>
                  <strong>Estimated value</strong>
                </dt>
                <dd className="cell-num">
                  <strong>{fmtMoney(mr.estimatedValue)}</strong>
                </dd>
              </dl>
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
                    <th className="right">Value</th>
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
                      <td className="right cell-num">
                        {fmtMoney(po.grandTotal)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          )}
        </div>

        <div className="stack">
          <Panel title="Approval">
            <ApprovalPanel
              requestId={mr.approval?.requestId}
              decisionUrl={`/workflow/requisitions/${id}/decision`}
              readOnly={readOnly || desk === "store"}
              onDecided={reload}
            />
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
        </div>
      </div>

      {/* ------------------------------- Decision ------------------------------- */}
      <Modal
        open={Boolean(decideOpen)}
        onClose={() => setDecideOpen(null)}
        title={
          decideOpen === "approve"
            ? "Approve this requisition"
            : "Reject this requisition"
        }
        footer={
          <>
            <button className="btn" onClick={() => setDecideOpen(null)}>
              Cancel
            </button>
            <button
              className={`btn ${decideOpen === "approve" ? "btn-signal" : "btn-danger"}`}
              disabled={busy || (decideOpen === "reject" && !comment.trim())}
              onClick={decide}
            >
              {decideOpen === "approve" ? "Approve" : "Reject"}
            </button>
          </>
        }
      >
        <Field
          label="Comment"
          hint={
            decideOpen === "reject"
              ? "Required. The store needs to know what to change before resubmitting."
              : "Optional."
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
              disabled={busy || !rfqForm.supplierIds.length}
              onClick={raiseRfq}
            >
              Raise enquiry to {rfqForm.supplierIds.length || 0} supplier(s)
            </button>
          </>
        }
      >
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
          {(suppliers || []).map((s) => (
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
                  {s.rating ? ` · rated ${s.rating}/5` : ""}
                  {s.onTimeDeliveryPct
                    ? ` · ${s.onTimeDeliveryPct}% on time`
                    : ""}
                </div>
              </div>
            </button>
          ))}
          {(suppliers || []).length === 0 && (
            <p className="hint">No active suppliers on the master.</p>
          )}
        </div>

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
        onClose={() => setPoOpen(false)}
        title="Raise a purchase order"
        footer={
          <>
            <button className="btn" onClick={() => setPoOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !poForm.supplier}
              onClick={raisePo}
            >
              Raise order
            </button>
          </>
        }
      >
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          This raises an order for the {outstanding.length} line(s) still
          outstanding, at the estimated rates. If you have run an enquiry, award
          it from the comparison sheet instead — that carries the quoted rates
          and the reason for the choice onto the order.
        </div>
        <Field label="Supplier">
          <Select
            value={poForm.supplier}
            onChange={(e) => setPoForm({ ...poForm, supplier: e.target.value })}
            options={(suppliers || []).map((s) => ({
              value: s._id,
              label: `${s.code} — ${s.name}`,
            }))}
          />
        </Field>
        <Field label="Expected delivery">
          <TextInput
            type="date"
            value={poForm.expectedDate}
            onChange={(e) =>
              setPoForm({ ...poForm, expectedDate: e.target.value })
            }
          />
        </Field>
        <Field label="Remarks">
          <TextArea
            rows={2}
            value={poForm.remarks}
            onChange={(e) => setPoForm({ ...poForm, remarks: e.target.value })}
          />
        </Field>
      </Modal>
    </>
  );
}
