import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  Factory,
  Warehouse,
  ClipboardList,
  Plus,
  RefreshCw,
  Check,
  FileSpreadsheet,
  Layers,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { openWorkOrder, acceptOrder } from "../../api/workflowApi.js";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  Modal,
  Field,
  Select,
  TextInput,
  EmptyState,
  fmtDate,
  fmtNum,
  fmtMoney,
} from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import "../../styles/material-plan.css";

/**
 * The shared board.
 *
 * Production and store read the same three tabs. That is deliberate: a store
 * that cannot see an order until production has touched it cannot plan ahead,
 * and a production desk that cannot see what the store is short of cannot
 * re-sequence around it. The permission difference shows up in the buttons, not
 * in what the two roles are allowed to look at.
 */

const STAGE_TONE = {
  AWAITING_PRODUCTION: "s-chip--info",
  ENGINEERING: "s-chip--warn",
  MATERIAL_CHECK: "s-chip--info",
  MATERIAL_SHORTAGE: "s-chip--bad",
  MATERIAL_READY: "s-chip--good",
  IN_PRODUCTION: "s-chip--good",
  COMPLETED: "s-chip--neutral",
};

const STAGE_LABEL = {
  AWAITING_PRODUCTION: "Awaiting production",
  ORDER_RECEIVED: "Order received",
  ENGINEERING: "Engineering",
  READY_FOR_PRODUCTION: "Ready for production",
  MATERIAL_CHECK: "Material check",
  MATERIAL_SHORTAGE: "Material short",
  MATERIAL_READY: "Material ready",
  IN_PRODUCTION: "In production",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
};

const Chip = ({ stage }) => (
  <span className={`s-chip ${STAGE_TONE[stage] || "s-chip--neutral"}`}>
    {STAGE_LABEL[stage] || stage || "—"}
  </span>
);

/**
 * Tabs are routes, not local state.
 *
 * The rail links straight to a tab, the browser's back button steps between
 * them, and a link to "the requisitions board" is a URL someone can paste into
 * a message. None of that works if the tab lives in a useState.
 */
const TABS = [
  {
    key: "orders",
    to: "/workflow",
    label: "Confirmed orders",
    icon: ClipboardList,
  },
  {
    key: "work-orders",
    to: "/workflow/work-orders",
    label: "Work orders",
    icon: Factory,
  },
  {
    key: "requisitions",
    to: "/workflow/requisitions",
    label: "Requisitions",
    icon: Warehouse,
  },
];

export default function WorkflowBoard({ tab = "orders" }) {
  const [search, setSearch] = useState("");
  const [openFor, setOpenFor] = useState(null); // { order, line }
  const [form, setForm] = useState({
    quantity: "",
    priority: "NORMAL",
    requiredBy: "",
  });
  const [busy, setBusy] = useState(false);

  const orders = useResource("/workflow/orders", {
    search: search || undefined,
    limit: 60,
  }, { live: true });
  const workOrders = useResource(
    "/workflow/work-orders",
    { search: search || undefined, limit: 100 },
    { skip: tab !== "work-orders", live: true },
  );
  const requisitions = useResource(
    "/workflow/requisitions",
    { search: search || undefined, limit: 100 },
    { skip: tab !== "requisitions", live: true },
  );

  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();

  const canOpenWo = can(
    "production.create",
    "production.update",
    "admin.update",
  );

  /* What is left on the line after the work orders already on it (a line can be split:
     3 now, 4 later). Older API answers carry only `workOrder`; treat those as unsplit. */
  const lineWos = (line) => line.workOrders || (line.workOrder ? [line.workOrder] : []);
  const leftOn = (line) =>
    line.remainingQty != null
      ? Number(line.remainingQty)
      : Math.max(0, Number(line.quantity || 0) - lineWos(line).reduce((s, w) => s + Number(w.quantity || 0), 0));

  const startWorkOrder = (order, line) => {
    setOpenFor({ order, line });
    setForm({
      quantity: String(leftOn(line) || ""),
      priority: order.priority || "NORMAL",
      requiredBy:
        (
          line.deliveryDate ||
          order.deliveryDate ||
          order.promisedDate ||
          ""
        ).slice?.(0, 10) || "",
    });
  };

  const confirmWorkOrder = async () => {
    setBusy(true);
    try {
      const { data } = await openWorkOrder(openFor.order._id, {
        lineId: openFor.line._id,
        quantity: Number(form.quantity),
        priority: form.priority,
        requiredBy: form.requiredBy || undefined,
      });
      setOpenFor(null);
      navigate(`/workflow/work-orders/${data._id}`);
    } catch (err) {
      toast.error(err.message || "Could not open the work order");
    } finally {
      setBusy(false);
    }
  };

  const active =
    tab === "orders"
      ? orders
      : tab === "work-orders"
        ? workOrders
        : requisitions;

  return (
    <>
      <PageHeader
        eyebrow="Plant workflow"
        title="Order to purchase"
        subtitle="Confirmed orders, the work raised against them, and the material still to buy"
        actions={
          <>
            <TextInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Order, PO or work order number"
              style={{ width: 240 }}
            />
            <button
              className="btn btn-ghost"
              onClick={() => active.reload()}
              disabled={active.loading}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          </>
        }
      />

      <div className="tabs" style={{ marginBottom: 14 }}>
        {TABS.map((t) => {
          const Icon = t.icon;
          return (
            <Link
              key={t.key}
              to={t.to}
              className={`tab${tab === t.key ? " active" : ""}`}
              aria-current={tab === t.key ? "page" : undefined}
            >
              <Icon size={14} /> {t.label}
            </Link>
          );
        })}
      </div>

      {active.loading && <Skeleton height={280} />}

      {/* ------------------------------ Orders ------------------------------ */}
      {tab === "orders" &&
        !orders.loading &&
        ((orders.data || []).length === 0 ? (
          <EmptyState
            title="Nothing on the floor yet"
            body="Confirmed sales orders appear here for both production and store. Confirm an order in Sales to start the chain."
          />
        ) : (
          <div className="stack">
            {(orders.data || []).map((order) => (
              <Panel
                key={order._id}
                title={
                  <span>
                    <Link to={`/sales/orders/${order._id}`}>
                      {order.number}
                    </Link>
                    <span className="muted" style={{ fontWeight: 400 }}>
                      {" "}
                      · {order.customer?.name || "—"}
                      {order.customerPoNumber
                        ? ` · PO ${order.customerPoNumber}`
                        : ""}
                    </span>
                  </span>
                }
                actions={
                  <>
                    {canOpenWo && order.stage === "AWAITING_PRODUCTION" && (
                      <button
                        className="btn btn-sm btn-ghost"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await acceptOrder(order._id, {});
                            orders.reload();
                          } catch (err) {
                            toast.error(
                              err.message || "Could not accept the order",
                            );
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <Check size={13} /> Accept
                      </button>
                    )}
                    <Link
                      className="btn btn-sm btn-ghost"
                      to={`/workflow/orders/${order._id}/materials`}
                      title="Material required, issued and short across this order's work orders"
                    >
                      <Layers size={13} /> Material plan
                    </Link>
                    <Chip stage={order.stage} />
                    <span className="muted" style={{ fontSize: 12 }}>
                      due {fmtDate(order.deliveryDate || order.promisedDate)}
                    </span>
                  </>
                }
                padded={false}
              >
                <div className="table-wrap">
                  <table className="grid-table">
                    <thead>
                      <tr>
                        <th>Item</th>
                        <th className="right">Ordered</th>
                        <th className="right">On work orders</th>
                        <th>Work orders</th>
                        <th className="right">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(order.lines || []).map((line) => {
                        const wos = lineWos(line);
                        const left = leftOn(line);
                        const planned = Math.max(0, Number(line.quantity || 0) - left);
                        const unit = line.uom?.code || "";
                        return (
                        <tr key={line._id}>
                          <td>
                            <ItemCell
                              name={line.item?.name || line.description}
                              sku={line.item?.sku}
                            />
                          </td>
                          <td className="right cell-num">
                            {fmtNum(line.quantity)} {unit}
                          </td>
                          <td className="right">
                            <div className="cell-num">
                              {fmtNum(planned)} <span className="muted">of {fmtNum(line.quantity)}</span>
                            </div>
                            <div className="wf-plan" aria-hidden="true">
                              <span style={{ width: `${Math.min(100, (planned / (Number(line.quantity) || 1)) * 100)}%` }} />
                            </div>
                            {left > 0 && wos.length > 0 && (
                              <div className="muted" style={{ fontSize: 12 }}>{fmtNum(left)} still to plan</div>
                            )}
                          </td>
                          <td>
                            {wos.length ? (
                              <div className="wf-wos">
                                {wos.map((w) => (
                                  <Link key={w._id} to={`/workflow/work-orders/${w._id}`} className="wf-wo">
                                    <span className="mono">{w.number}</span>
                                    <span className="muted cell-num">× {fmtNum(w.quantity)}</span>
                                    <Chip stage={w.productionStage} />
                                  </Link>
                                ))}
                              </div>
                            ) : (
                              <span className="muted">Not started</span>
                            )}
                          </td>
                          <td className="right">
                            {left > 0 && canOpenWo && (
                              <div
                                className="row"
                                style={{ gap: 6, justifyContent: "flex-end" }}
                              >
                                {/* The BOM route is offered first: most lines
                                      arriving from sales have no BOM in the
                                      system yet, and building one by hand on
                                      another screen is where people give up. */}
                                {!wos.length && (
                                  <Link
                                    className="btn btn-sm btn-signal"
                                    to={`/workflow/orders/${order._id}/lines/${line._id}/bom`}
                                  >
                                    <FileSpreadsheet size={13} /> Upload BOM
                                  </Link>
                                )}
                                <button
                                  className="btn btn-sm btn-ghost"
                                  onClick={() => startWorkOrder(order, line)}
                                  title={wos.length ? `Open another work order for the ${fmtNum(left)} still to plan` : "Open a work order for all or part of this line"}
                                >
                                  <Plus size={13} /> {wos.length ? `Work order for ${fmtNum(left)} left` : "Work order"}
                                </button>
                              </div>
                            )}
                            {!(left > 0) && wos.length === 1 && (
                              <Link
                                className="btn btn-sm btn-ghost"
                                to={`/workflow/work-orders/${wos[0]._id}`}
                              >
                                Open
                              </Link>
                            )}
                            {!(left > 0) && wos.length > 1 && (
                              <span className="s-chip s-chip--good">Fully planned</span>
                            )}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Panel>
            ))}
          </div>
        ))}

      {/* --------------------------- Work orders --------------------------- */}
      {tab === "work-orders" && !workOrders.loading && (
        <Panel title="Work orders" padded={false}>
          {(workOrders.data || []).length === 0 ? (
            <div style={{ padding: 24 }}>
              <EmptyState
                title="No work orders"
                body="Open one against a confirmed order line from the Confirmed orders tab."
              />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Work order</th>
                    <th>Item</th>
                    <th className="right">Qty</th>
                    <th>Sales order</th>
                    <th>Engineering</th>
                    <th>Stage</th>
                    <th>Material</th>
                    <th>Due</th>
                  </tr>
                </thead>
                <tbody>
                  {(workOrders.data || []).map((wo) => (
                    <tr
                      key={wo._id}
                      className="clickable"
                      onClick={() =>
                        navigate(`/workflow/work-orders/${wo._id}`)
                      }
                    >
                      <td className="cell-key mono">{wo.number}</td>
                      <td>
                        <ItemCell item={wo.item} />
                      </td>
                      <td className="right cell-num">{fmtNum(wo.quantity)}</td>
                      <td className="mono">
                        {wo.salesOrderNumber || wo.salesOrder?.number || "—"}
                      </td>
                      <td>
                        <span
                          className={`s-chip ${wo.engineeringStatus === "READY" ? "s-chip--good" : wo.engineeringStatus === "IN_PROGRESS" ? "s-chip--warn" : "s-chip--neutral"}`}
                        >
                          {wo.engineeringStatus === "READY"
                            ? `BOM v${wo.bomVersion ?? "—"} · ${wo.designRevisionNo || "no drawing"}`
                            : wo.engineeringStatus
                                ?.toLowerCase()
                                .replace(/_/g, " ")}
                        </span>
                      </td>
                      <td>
                        <Chip stage={wo.productionStage} />
                      </td>
                      <td>
                        <span
                          className={`s-chip ${wo.materialStatus === "SHORTAGE" ? "s-chip--bad" : wo.materialStatus === "PARTIAL" ? "s-chip--warn" : wo.materialStatus === "NOT_CHECKED" ? "s-chip--neutral" : "s-chip--good"}`}
                        >
                          {wo.materialStatus?.toLowerCase().replace(/_/g, " ")}
                        </span>
                      </td>
                      <td>{fmtDate(wo.requiredBy)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}

      {/* -------------------------- Requisitions --------------------------- */}
      {tab === "requisitions" && !requisitions.loading && (
        <Panel title="Purchase requisitions" padded={false}>
          {(requisitions.data || []).length === 0 ? (
            <div style={{ padding: 24 }}>
              <EmptyState
                title="No requisitions"
                body="The store raises these from a work order's material check when the BOM asks for more than the warehouse can free up."
              />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Requisition</th>
                    <th>Against</th>
                    <th className="right">Lines</th>
                    <th className="right">Estimated</th>
                    <th>Approval</th>
                    <th>Procurement</th>
                    <th>Needed by</th>
                  </tr>
                </thead>
                <tbody>
                  {(requisitions.data || []).map((mr) => (
                    <tr
                      key={mr._id}
                      className="clickable"
                      onClick={() =>
                        navigate(`/workflow/requisitions/${mr._id}`)
                      }
                    >
                      <td className="cell-key mono">{mr.number}</td>
                      <td>
                        <div className="mono">
                          {mr.workOrder?.number || "—"}
                        </div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {mr.salesOrder?.number
                            ? `for ${mr.salesOrder.number}`
                            : mr.source?.toLowerCase().replace(/_/g, " ")}
                        </div>
                      </td>
                      <td className="right cell-num">
                        {mr.lines?.length || 0}
                      </td>
                      <td className="right cell-num">
                        {fmtMoney(mr.estimatedValue)}
                      </td>
                      <td>
                        <StatusPill value={mr.status} />
                      </td>
                      <td>
                        <span className="s-chip s-chip--neutral">
                          {(mr.procurementStatus || "NOT_STARTED")
                            .toLowerCase()
                            .replace(/_/g, " ")}
                        </span>
                      </td>
                      <td>{fmtDate(mr.requiredBy)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}

      {/* ------------------------ Open work order --------------------------- */}
      <Modal
        open={Boolean(openFor)}
        onClose={() => setOpenFor(null)}
        title={
          openFor ? `Open a work order against ${openFor.order.number}` : ""
        }
        footer={
          <>
            <button className="btn" onClick={() => setOpenFor(null)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !(Number(form.quantity) > 0) || (openFor && Number(form.quantity) > leftOn(openFor.line))}
              onClick={confirmWorkOrder}
            >
              Open work order
            </button>
          </>
        }
      >
        {openFor && (
          <>
            <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
              {openFor.line.item?.name || openFor.line.description} —{" "}
              {openFor.line.item?.sku}
            </div>
            <Field
              label="Quantity"
              hint={`Ordered ${fmtNum(openFor.line.quantity)} · on work orders ${fmtNum(Number(openFor.line.quantity || 0) - leftOn(openFor.line))} · left ${fmtNum(leftOn(openFor.line))}. Enter part of what is left to split the line — the rest stays open for a later work order.`}
            >
              <TextInput
                numeric
                type="number"
                min="0"
                max={leftOn(openFor.line)}
                value={form.quantity}
                aria-invalid={Number(form.quantity) > leftOn(openFor.line) || undefined}
                onChange={(e) => setForm({ ...form, quantity: e.target.value })}
              />
            </Field>
            {Number(form.quantity) > leftOn(openFor.line) && (
              <div className="s-nudge s-nudge--bad" role="alert" style={{ marginBottom: 12 }}>
                Only {fmtNum(leftOn(openFor.line))} is left on this line. The work orders on a line never add up to more than was ordered.
              </div>
            )}
            {lineWos(openFor.line).length > 0 && (
              <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
                Already on this line: {lineWos(openFor.line).map((w) => `${w.number} (${fmtNum(w.quantity)})`).join(", ")}. The new
                work order takes the same approved BOM revision and drawing, and its material is worked out for its own quantity.
              </div>
            )}
            <Field label="Priority">
              <Select
                value={form.priority}
                onChange={(e) => setForm({ ...form, priority: e.target.value })}
                options={["LOW", "NORMAL", "HIGH", "URGENT"].map((v) => ({
                  value: v,
                  label: v,
                }))}
              />
            </Field>
            <Field label="Needed by">
              <TextInput
                type="date"
                value={form.requiredBy}
                onChange={(e) =>
                  setForm({ ...form, requiredBy: e.target.value })
                }
              />
            </Field>
            <p className="hint">
              {lineWos(openFor.line).length
                ? "Nothing reaches the store until the work order is moved to production and its material reconciles with the BOM."
                : "The BOM and drawing are attached on the next screen. Nothing reaches the store until both are on the work order."}
            </p>
          </>
        )}
      </Modal>
    </>
  );
}
