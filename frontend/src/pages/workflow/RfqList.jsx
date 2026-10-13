import { useState } from "react";
import { useProcurementDesk } from "./procurementDesk.js";
import { Link, useNavigate } from "react-router-dom";
import { Scale, RefreshCw, Trash2, Clock } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  Modal,
  Field,
  TextInput,
  TextArea,
  EmptyState,
  fmtDate,
} from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";

/**
 * Every enquiry out with a supplier.
 *
 * The column that earns its place is "replies": invited against responded. An
 * RFQ sitting open is either waiting on suppliers or waiting on the buyer, and
 * that is the only question this screen gets asked. Without the count you have
 * to open each one to find out.
 *
 * There is no "new enquiry" button here on purpose. An RFQ is raised from an
 * approved requisition, which is what gives it lines, quantities and a reason
 * to exist — an enquiry with no requisition behind it is a purchase nobody
 * approved.
 */

const FILTERS = [
  { key: "", label: "All" },
  { key: "DRAFT,PARTIAL", label: "Open" },
  { key: "COMPLETED", label: "Awarded" },
  { key: "CANCELLED", label: "Cancelled" },
];

export default function RfqList() {
  const [status, setStatus] = useState("DRAFT,PARTIAL");
  const [search, setSearch] = useState("");
  const [cancelling, setCancelling] = useState(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const {
    data: rows,
    loading,
    reload,
  } = useResource("/workflow/rfqs", {
    status: status || undefined,
    search: search || undefined,
    limit: 100,
  });

  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  /* The purchase desk works RFQs; Plant flow shows them read-only. */
  const { desk, prBase, rfqBase } = useProcurementDesk();
  const mayCancel = desk === "purchase" && can("purchase.cancel", "purchase.update", "admin.update");

  const doCancel = async () => {
    setBusy(true);
    try {
      await post(
        `/workflow/rfqs/${cancelling._id}/cancel`,
        { reason },
        { notify: "Enquiry dropped" },
      );
      setCancelling(null);
      setReason("");
      reload();
    } catch (err) {
      toast.error(err.message || "Could not cancel the enquiry");
    } finally {
      setBusy(false);
    }
  };

  const overdue = (r) =>
    r.dueDate &&
    new Date(r.dueDate) < new Date() &&
    r.responses < r.invited &&
    r.status !== "COMPLETED";

  return (
    <>
      <PageHeader
        eyebrow="Purchase"
        title="Requests for quotation"
        subtitle="Enquiries out with suppliers, and how many have come back"
        actions={
          <>
            <TextInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Enquiry number"
              style={{ width: 200 }}
            />
            <button
              className="btn btn-ghost"
              onClick={reload}
              disabled={loading}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          </>
        }
      />

      <div className="tabs" style={{ marginBottom: 14 }}>
        {FILTERS.map((f) => (
          <button
            key={f.key || "all"}
            className={`tab${status === f.key ? " active" : ""}`}
            onClick={() => setStatus(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {loading && <Skeleton height={260} />}

      {!loading && (
        <Panel title={`${(rows || []).length} enquiry(s)`} padded={false}>
          {(rows || []).length === 0 ? (
            <div style={{ padding: 24 }}>
              <EmptyState
                title="No enquiries"
                body="An enquiry is raised from an approved requisition — open one under Requisitions and use Raise enquiry."
                action={
                  <Link className="btn btn-signal" to={prBase}>
                    Go to requisitions
                  </Link>
                }
              />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Enquiry</th>
                    <th>Against</th>
                    <th className="right">Lines</th>
                    <th className="right">Replies</th>
                    <th>Reply by</th>
                    <th>Status</th>
                    <th>Awarded to</th>
                    <th className="right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(rows || []).map((r) => (
                    <tr key={r._id}>
                      <td
                        className="clickable"
                        onClick={() =>
                          navigate(`${rfqBase}/${r._id}/comparison`)
                        }
                      >
                        <div className="cell-key mono">{r.number}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {fmtDate(r.date)}
                        </div>
                      </td>
                      <td>
                        {r.materialRequest ? (
                          <Link
                            className="mono"
                            to={`${prBase}/${r.materialRequest._id}`}
                          >
                            {r.materialRequest.number}
                          </Link>
                        ) : (
                          <span className="muted">—</span>
                        )}
                        {r.materialRequest?.workOrderNumber && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            for {r.materialRequest.workOrderNumber}
                          </div>
                        )}
                      </td>
                      <td className="right cell-num">{r.lines?.length || 0}</td>
                      <td className="right cell-num">
                        <span
                          className={
                            r.responses === 0
                              ? "tone-risk"
                              : r.responses < r.invited
                                ? "tone-warn"
                                : "tone-ok"
                          }
                        >
                          {r.responses} / {r.invited}
                        </span>
                      </td>
                      <td>
                        {fmtDate(r.dueDate)}
                        {overdue(r) && (
                          <span
                            className="s-chip s-chip--sm s-chip--bad"
                            style={{ marginLeft: 6 }}
                          >
                            <Clock size={10} /> overdue
                          </span>
                        )}
                      </td>
                      <td>
                        <StatusPill value={r.status} />
                      </td>
                      <td>
                        {r.selectedQuotation ? (
                          <span className="s-chip s-chip--good">
                            {r.selectedQuotation.number}
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="right">
                        <div
                          className="row"
                          style={{ gap: 6, justifyContent: "flex-end" }}
                        >
                          <Link
                            className="btn btn-sm btn-signal"
                            to={`${rfqBase}/${r._id}/comparison`}
                          >
                            <Scale size={12} /> Compare
                          </Link>
                          {!r.selectedQuotation &&
                            r.status !== "CANCELLED" &&
                            mayCancel && (
                              <button
                                className="btn btn-sm btn-ghost"
                                onClick={() => {
                                  setCancelling(r);
                                  setReason("");
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}

      <Modal
        open={Boolean(cancelling)}
        onClose={() => setCancelling(null)}
        title={`Drop enquiry ${cancelling?.number || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setCancelling(null)}>
              Keep it
            </button>
            <button
              className="btn btn-danger"
              disabled={busy || !reason.trim()}
              onClick={doCancel}
            >
              Drop enquiry
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          Quotations already received stay on record. The requisition goes back
          to unstarted, so you can send a fresh enquiry to a different set of
          suppliers.
        </p>
        <Field label="Reason">
          <TextArea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </Modal>
    </>
  );
}
