import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ClipboardCheck, RefreshCw, TriangleAlert, ArrowRight, Plus } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtDate } from "../../components/primitives.jsx";
import { IncomingInspectionQueue } from "../../components/ProcurementPanels.jsx";

/**
 * Quality's bench.
 *
 * A work order sent to quality used to vanish from the Quality module
 * entirely: nothing was raised, so there was nothing to list. The inspections
 * screen was a CRUD list of records somebody had created by hand, which is not
 * how work arrives at an inspector's bench.
 *
 * This is the work list. Open inspections first, with how far through their
 * parameters each one is, because a half-recorded inspection is the most
 * likely thing to be forgotten. Below that, any work order sent over with no
 * inspection behind it — everything handed over before handover started
 * raising one — with a button to raise it, so nothing sent to this desk is
 * invisible from it.
 */

export default function QualityQueue() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const toast = useToast();
  const [raising, setRaising] = useState(null);

  const { data, loading, reload } = useResource("/quality/inspections/queue");
  const mayRaise = can("quality.update", "quality.create");

  const raise = async (wo) => {
    setRaising(wo._id);
    try {
      const { data: out } = await post(`/quality/inspections/for-work-order/${wo._id}`, {});
      toast.success(`${out.number} raised for ${wo.number}`);
      navigate(`/quality/inspections/${out._id}`);
    } catch (err) {
      toast.error(err.message || "Could not raise the inspection");
      setRaising(null);
    }
  };

  const inspections = data?.inspections || [];
  const unraised = data?.unraised || [];

  return (
    <>
      <PageHeader
        eyebrow="Quality"
        title="Awaiting inspection"
        subtitle="Work orders production has finished and sent over for final inspection."
        actions={
          <button className="btn btn--ghost" onClick={reload} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />

      {loading && !data && (
        <div className="stack">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} height={60} />)}</div>
      )}

      {data && !inspections.length && !unraised.length && (
        <EmptyState
          title="Nothing on the bench"
          body="Work orders appear here when production marks them complete and sends them to quality."
        />
      )}

      {unraised.length > 0 && (
        <Panel title="Sent over with no inspection raised">
          <div className="banner banner--warn" role="note">
            <TriangleAlert size={15} aria-hidden="true" />
            <span>
              These were sent to quality before handover started raising the inspection
              automatically. Raise one to bring the test parameters in.
            </span>
          </div>
          <table className="grid-table">
            <thead>
              <tr>
                <th>Work order</th>
                <th>Product</th>
                <th>Customer</th>
                <th className="right">Quantity</th>
                <th>Sent</th>
                <th className="right" />
              </tr>
            </thead>
            <tbody>
              {unraised.map((wo) => (
                <tr key={wo._id}>
                  <td className="mono">{wo.number}</td>
                  <td>
                    <div>{wo.itemName || wo.item?.name}</div>
                    {wo.item?.sku && <div className="muted mono-xs">{wo.item.sku}</div>}
                  </td>
                  <td className="muted">{wo.customerName || "—"}</td>
                  <td className="right cell-num">{wo.quantity}</td>
                  <td className="muted">{wo.sentAt ? fmtDate(wo.sentAt) : "—"}</td>
                  <td className="right">
                    {mayRaise && (
                      <button
                        className="btn btn--primary btn--sm"
                        disabled={raising === wo._id}
                        onClick={() => raise(wo)}
                      >
                        <Plus size={13} /> {raising === wo._id ? "Raising…" : "Raise inspection"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {inspections.length > 0 && (
        <Panel title="Open inspections" actions={<span className="muted">{inspections.length}</span>}>
          <table className="grid-table">
            <thead>
              <tr>
                <th>Inspection</th>
                <th>Work order</th>
                <th>Product</th>
                <th className="right">Quantity</th>
                <th>Progress</th>
                <th>Raised</th>
                <th className="right" />
              </tr>
            </thead>
            <tbody>
              {inspections.map((i) => {
                const pct = i.parameters ? Math.round((i.recorded / i.parameters) * 100) : 0;
                return (
                  <tr key={i._id} className="is-clickable" onClick={() => navigate(`/quality/inspections/${i._id}`)}>
                    <td className="mono">{i.number}</td>
                    <td className="mono-xs">{i.workOrderNumber || "—"}</td>
                    <td>
                      <div>{i.item?.name || "—"}</div>
                      {i.item?.sku && <div className="muted mono-xs">{i.item.sku}</div>}
                    </td>
                    <td className="right cell-num">{i.quantity ?? "—"}</td>
                    <td>
                      {/* How far through the parameters — a half-recorded
                          inspection is the one most likely to be forgotten. */}
                      <div className="insp-progress">
                        <div className="insp-progress__bar"><span style={{ width: `${pct}%` }} /></div>
                        <span className="muted" style={{ fontSize: 11.5 }}>{i.recorded} of {i.parameters}</span>
                      </div>
                    </td>
                    <td className="muted">{fmtDate(i.raisedAt)}</td>
                    <td className="right">
                      <span className="pill pill--info">
                        <ClipboardCheck size={11} aria-hidden="true" /> Inspect <ArrowRight size={11} aria-hidden="true" />
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Panel>
      )}
      {/* Raw material received against purchase orders, waiting for the accept / reject decision. */}
      <IncomingInspectionQueue />
    </>
  );
}
