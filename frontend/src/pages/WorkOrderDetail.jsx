import ApprovedBomPicker from "../components/ApprovedBomPicker.jsx";
import { useState } from "react";
import { useParams, Link } from "react-router-dom";
import DesignControl from "../components/DesignControl.jsx";
import WorkOrderTail from "../components/WorkOrderTail.jsx";
import { motion } from "framer-motion";
import {
  PlayCircle,
  PackageMinus,
  PackagePlus,
  ClipboardCheck,
  AlertTriangle,
  Layers,
  PencilRuler,
  PackageSearch,
  ArrowRight,
  ArrowLeft,
  Calculator,
  Warehouse,
  CheckCircle2,
  FolderOpen,
} from "lucide-react";
import { useResource } from "../api/hooks.js";
import { post } from "../api/client.js";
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
  fmtDate,
  fmtNum,
  fmtMoney,
} from "../components/primitives.jsx";
import WorkOrderBomPanel from "../components/WorkOrderBomPanel.jsx";
import WorkOrderLineBom from "../components/WorkOrderLineBom.jsx";
import ItemCell from "../components/ItemCell.jsx";
import WorkOrderProfit from "../components/WorkOrderProfit.jsx";
import "../styles/costing.css";
import "../styles/easy-workspace.css";
import "../styles/work-order-apple.css";
import { FileUpload } from "../components/FileUpload.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import PrintButton from "../components/PrintButton.jsx";
import WorkOrderSteps from "../components/WorkOrderSteps.jsx";
import ApprovedOrderDocuments from "../components/ApprovedOrderDocuments.jsx";
import ProductSerialPanel from "../components/ProductSerialPanel.jsx";

export default function WorkOrderDetail() {
  const { id } = useParams();
  /* This order's BOM against the product's standard — shown in the Components table. */
  const { data: bomView, loading: bomLoading, reload: reloadBom } = useResource(`/bom-engineering/work-orders/${id}/bom`);
  const {
    data: wo,
    loading,
    error: woError,
    reload,
  } = useResource(`/production/work-orders/${id}`);
  /* The same work order as seen by the cross-department chain: which stage the
     paperwork has reached, whether engineering finished, what the store found.
     Read separately rather than folded into the production payload so this
     screen degrades to exactly what it was before if the workflow module is
     not installed. */
  const { data: flow, reload: reloadFlow } = useResource(
    `/workflow/work-orders/${id}`,
    undefined,
    { skip: !id },
  );
  const { data: availability, reload: reloadAvailability } = useResource(
    `/production/work-orders/${id}/material-availability`,
  );
  const { data: issues, reload: reloadIssues } = useResource(
    "/production/material-issues",
    { workOrder: id, limit: 50 },
  );
  const { data: entries, reload: reloadEntries } = useResource(
    "/production/entries",
    { workOrder: id, limit: 50 },
  );
  const { data: warehouses } = useResource("/masters/warehouses", { limit: 50 });
  const { data: files, reload: reloadFiles } = useResource("/files", {
    entityType: "WorkOrder",
    entityId: id,
  });

  const [issueOpen, setIssueOpen] = useState(false);
  const [issueMode, setIssueMode] = useState("ISSUE");
  const [issueForm, setIssueForm] = useState({ lines: {}, overrideReason: "" });
  const [outputOpen, setOutputOpen] = useState(false);
  const [output, setOutput] = useState({
    okQty: "",
    scrapQty: 0,
    reworkQty: 0,
    operationSeq: "",
    downtimeMinutes: 0,
    downtimeReason: "",
    batchNo: "",
    targetWarehouse: "",
  });
  const [blockers, setBlockers] = useState(null);
  const [busy, setBusy] = useState(false);

  const toast = useToast();
  const { can } = useAuth();

  if (woError) return <Panel title="Work order unavailable"><p role="alert">{woError.message || "The work order could not be loaded."}</p><button type="button" className="btn" onClick={reload}>Try again</button> <Link className="btn" to="/production/work-orders">Back to work orders</Link></Panel>;
  if (loading || !wo) return <Skeleton height={320} />;

  if (wo.withDesign) return <>
    <PageHeader eyebrow="Awaiting Design · View only" title={wo.number} subtitle={wo.salesOrderNumber}
      actions={<Link className="btn" to="/production/work-orders">Back to work desk</Link>} />
    <Panel title={wo.item?.name || "Order details"}>
      <p>{wo.item?.sku} · Quantity {fmtNum(wo.quantity, 6)}{wo.requiredBy && ` · Due ${fmtDate(wo.requiredBy)}`}</p>
      {wo.customerPoNumber && <p>Customer PO {wo.customerPoNumber}</p>}
      <p>Design is preparing this order. Planning and production actions unlock after handover.</p>
      <button type="button" className="btn" onClick={reload}>Refresh status</button>
    </Panel>
    {can("production.read") && <ApprovedOrderDocuments workOrderId={id} />}
  </>;

  const refreshAll = () => Promise.all([reload(), reloadAvailability(), reloadIssues(), reloadEntries(), reloadFlow(), reloadBom(), reloadFiles()]);

  /* Store-only material issue enforcement: Production records output, ONLY Store issues or returns material. */
  const canIssueMaterial = can("inventory.post");
  const canRecordOutput = can("production.post");
  const isActiveFloor = ["RELEASED", "PARTIAL", "IN_PROGRESS"].includes(wo.status);

  const release = async () => {
    setBusy(true);
    setBlockers(null);
    try {
      await post(`/production/work-orders/${id}/release`, {});
      toast.success("Released to the shop floor");
      refreshAll();
    } catch (err) {
      if (err.details?.blockers) setBlockers(err.details.blockers);
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const saveIssue = async () => {
    if (!canIssueMaterial) {
      toast.error("Only Store can issue or return material against a work order.");
      return;
    }
    setBusy(true);
    try {
      const byLine = new Map((wo.components || []).map((c) => [String(c._id), c]));
      const lines = Object.entries(issueForm.lines)
        .filter(([, qty]) => Number(qty) > 0)
        .map(([key, qty]) => {
          const comp = byLine.get(key);
          return {
            item: String(comp?.item?._id || comp?.item || key),
            component: comp ? key : undefined,
            quantity: Number(qty),
          };
        });
      if (!lines.length) {
        toast.error("Enter a quantity on at least one component");
        return;
      }
      await post(`/workflow/work-orders/${id}/issue-material`, {
        direction: issueMode,
        warehouse: wo.warehouseSource?._id || wo.warehouseSource,
        lines,
        overrideReason: issueForm.overrideReason || undefined,
      });
      toast.success(
        `${issueMode === "ISSUE" ? "Issued" : "Returned"} against ${wo.number}`,
      );
      setIssueOpen(false);
      setIssueForm({ lines: {}, overrideReason: "" });
      refreshAll();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const saveOutput = async () => {
    setBusy(true);
    try {
      const { data } = await post("/production/entries", {
        workOrder: id,
        operationSeq: output.operationSeq
          ? Number(output.operationSeq)
          : undefined,
        okQty: Number(output.okQty || 0),
        scrapQty: Number(output.scrapQty || 0),
        reworkQty: Number(output.reworkQty || 0),
        downtimeMinutes: Number(output.downtimeMinutes || 0),
        downtimeReason: output.downtimeReason || undefined,
        batchNo: output.batchNo || undefined,
        targetWarehouse: output.targetWarehouse || wo.warehouseTarget,
        date: new Date(),
      });
      await post(
        `/production/entries/${data._id}/post`,
        {},
        { headers: { "Idempotency-Key": `pe-${data._id}` } },
      );
      toast.success("Output recorded and stock updated");
      setOutputOpen(false);
      refreshAll();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const progress = wo.quantity
    ? Math.min(100, (wo.producedQty / wo.quantity) * 100)
    : 0;
  const remainingQty = Math.max(0, Number(wo.quantity || 0) - Number(wo.producedQty || 0));
  const materialLabel =
    flow?.materialStatus === "ISSUED"
      ? "Issued by Store"
      : flow?.materialStatus === "AVAILABLE"
        ? "Available in Store"
        : ["SHORTAGE", "PARTIAL"].includes(flow?.materialStatus)
          ? "Shortage"
          : "Store check pending";
  const packageUrl = wo.packageRef
    ? (wo.salesOrder
        ? `/engineering/packages/order/${wo.salesOrder?._id || wo.salesOrder}?pkg=${wo.orderPackage?._id || wo.orderPackage}`
        : `/engineering/packages/${wo.orderPackage?._id || wo.orderPackage}`)
    : null;

  return (
    <div className="woa-shell">
      {/* ── Apple-Inspired Work Order Command Hero ──────────────────────────── */}
      <header className="woa-hero">
        <div className="woa-hero__top">
          <div className="woa-hero__identity">
            <div className="woa-hero__crumbs">
              <Link className="woa-hero__back" to="/production/work-orders">
                <ArrowLeft size={13} /> Work orders
              </Link>
              {flow?.salesOrder?.number && (
                <>
                  <span>·</span>
                  <Link className="mono" to={`/sales/orders/${flow.salesOrder._id || flow.salesOrder}`}>
                    {flow.salesOrder.number}
                  </Link>
                </>
              )}
              {wo.requiredBy && (
                <>
                  <span>·</span>
                  <span>Due {fmtDate(wo.requiredBy)}</span>
                </>
              )}
            </div>
            <div className="woa-hero__title-row">
              <h1 className="woa-hero__title">{wo.number}</h1>
              <StatusPill value={["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(wo.status) ? "PLANNING" : wo.status} />
              <StatusPill value={wo.priority} />
              {packageUrl && (
                <Link
                  className="woa-pkg-pill"
                  title="Order Package — BOMs, drawings, work orders & material stay auto-synced"
                  to={packageUrl}
                >
                  <FolderOpen size={12} /> {wo.packageRef}
                </Link>
              )}
            </div>
            <p className="woa-hero__subtitle">
              <strong>{wo.item?.name || "Unnamed product"}</strong>
              {wo.item?.sku ? <span className="mono-xs"> · {wo.item.sku}</span> : null}
              {" · "}
              {fmtNum(wo.quantity, 6)} planned
            </p>
          </div>

          <div className="woa-hero__actions">
            <PrintButton path={`work-orders/${wo._id}`} />
            {["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(wo.status) &&
              can("production.create", "production.approve") && (
                <button
                  type="button"
                  className="btn btn-signal"
                  disabled={busy}
                  onClick={release}
                >
                  <PlayCircle size={14} /> Release to production
                </button>
              )}
            {isActiveFloor && canIssueMaterial && (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setIssueMode("ISSUE");
                    setIssueOpen(true);
                  }}
                >
                  <PackageMinus size={14} /> Issue material
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setIssueMode("RETURN");
                    setIssueOpen(true);
                  }}
                >
                  <PackagePlus size={14} /> Return material
                </button>
              </>
            )}
            {isActiveFloor && !canIssueMaterial && can("production.read", "production.update", "production.post") && (
              <Link
                className="woa-store-only-badge"
                to={`/workflow/work-orders/${id}/material`}
                title="Only Store can issue material against a work order"
              >
                <Warehouse size={13} /> Store issues material
              </Link>
            )}
            {isActiveFloor && canRecordOutput && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setOutputOpen(true)}
              >
                <ClipboardCheck size={14} /> Record output
              </button>
            )}
          </div>
        </div>

        <div className="woa-hero__progress" aria-label="Work order metrics">
          <div className="woa-kpi">
            <span className="woa-kpi__label">Planned quantity</span>
            <strong className="woa-kpi__val">{fmtNum(wo.quantity, 6)}</strong>
            <span className="woa-kpi__sub">{wo.operations?.length ? `${wo.operations.length} routing ops` : "Standard build"}</span>
          </div>
          <div className="woa-kpi">
            <span className="woa-kpi__label">
              <span>Produced</span>
              <span className="mono-xs">{progress.toFixed(0)}%</span>
            </span>
            <strong className="woa-kpi__val">{fmtNum(wo.producedQty, 6)}</strong>
            <div className="woa-meter"><span style={{ width: `${progress}%` }} /></div>
          </div>
          <div className="woa-kpi">
            <span className="woa-kpi__label">Remaining</span>
            <strong className="woa-kpi__val">{fmtNum(remainingQty, 6)}</strong>
            <span className="woa-kpi__sub">
              {wo.scrapQty ? `${fmtNum(wo.scrapQty, 0)} scrap` : "Zero scrap"}
              {wo.reworkQty ? ` · ${fmtNum(wo.reworkQty, 0)} rework` : ""}
            </span>
          </div>
          <div className="woa-kpi">
            <span className="woa-kpi__label">Store material</span>
            <strong className="woa-kpi__val" style={{ fontSize: 16 }}>{materialLabel}</strong>
            <span className="woa-kpi__sub">
              {(wo.components || []).length} BOM line{(wo.components || []).length === 1 ? "" : "s"}
            </span>
          </div>
        </div>
      </header>

      {blockers && (
        <div className="banner alert" style={{ margin: 0 }}>
          <strong>
            <AlertTriangle size={14} style={{ verticalAlign: -2 }} /> Release
            blocked
          </strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </div>
      )}

      {flow?.parallelDesignActive && (
        <div className="wo-mode-note" style={{ margin: 0 }}>
          <strong>Production and Design in parallel</strong>
          <span>Plan this job now. Upload BOM and Drawings directly below — both auto-attach to this WO and sync the Order Package.</span>
          <Link to="/production/work-orders?view=incoming">Plan and schedule <ArrowRight size={14} /></Link>
        </div>
      )}

      <nav className="woa-pill-nav" aria-label="Work order sections">
        <a href="#wo-readiness"><CheckCircle2 size={13} /> Readiness &amp; Package</a>
        <a href="#wo-bom"><Layers size={13} /> BOM &amp; Materials</a>
        <a href="#wo-design"><PencilRuler size={13} /> Design &amp; Drawings</a>
        <a href="#wo-actions"><PlayCircle size={13} /> Shopfloor Actions</a>
        <a href="#wo-production"><ClipboardCheck size={13} /> Output &amp; Issues</a>
        <a href="#wo-controls"><Calculator size={13} /> Costing &amp; Files</a>
      </nav>

      <section id="wo-readiness" className="wo-section">
        {flow && <WorkflowStrip flow={flow} id={id} can={can} bomView={bomView} onChanged={refreshAll} />}
      </section>

      <section id="wo-bom" className="wo-section" style={{ marginBottom: 0 }}>
        <WorkOrderLineBom key={id + ":" + (wo.bom?._id || wo.bom || "empty")} woId={id} wo={wo} availability={availability}>
          {can("production.create") && !wo.bom && !wo.pendingBom && !wo.bomCustomised &&
            !bomView?.pending && !bomView?.bom && !wo.components?.some(c => c.issuedQty > 0) &&
            ["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(wo.status) &&
            <ApprovedBomPicker key={id} id={id} onChanged={refreshAll} />}
          <WorkOrderBomPanel woId={id} view={bomView} viewLoading={bomLoading} bar onChanged={refreshAll} />
        </WorkOrderLineBom>
      </section>

      <section id="wo-design" className="wo-section">
        <DesignControl key={id} workOrderId={id} onChanged={refreshAll} />
        {wo.salesOrder && can("production.read") && <div style={{ marginTop: 12 }}><ApprovedOrderDocuments workOrderId={id} /></div>}
      </section>

      <section id="wo-actions" className="wo-section">
        <WorkOrderTail key={id} workOrderId={id} stage={wo.productionStage} status={wo.status}
          revision={wo.updatedAt} producedQty={wo.producedQty} plannedQty={wo.quantity}
          onChanged={refreshAll} context={<WorkOrderSteps workOrderId={id} inline />} />
      </section>

      <div className="wo-workspace-sections">
        <div className="stack wo-section" id="wo-production">
          <Panel title="Production progress">
            <div className="spread" style={{ marginBottom: 8 }}>
              <span className="mono-xs muted">
                {fmtNum(wo.producedQty, 6)} of {fmtNum(wo.quantity, 6)} produced
                · {fmtNum(wo.scrapQty, 0)} scrap · {fmtNum(wo.reworkQty, 0)}{" "}
                rework
              </span>
              <span className="cell-num">{progress.toFixed(0)}%</span>
            </div>
            <div
              style={{
                height: 8,
                background: "var(--line)",
                borderRadius: 4,
                overflow: "hidden",
              }}
            >
              <motion.div
                initial={{ width: 0 }}
                animate={{ width: `${progress}%` }}
                transition={{ duration: 0.6, ease: "easeOut" }}
                style={{ height: "100%", background: "var(--ok)" }}
              />
            </div>
          </Panel>

          <details className="wo-fold"><summary>Routing · {(wo.operations || []).length} operations</summary><div className="wo-fold-body"><Panel padded={false}>
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Seq</th>
                    <th>Operation</th>
                    <th>Work centre</th>
                    <th>Machine</th>
                    <th className="right">Planned min</th>
                    <th className="right">Actual min</th>
                    <th className="right">Done</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {wo.operations?.map((op) => (
                    <tr key={op.seq}>
                      <td className="cell-num">{op.seq}</td>
                      <td>{op.name}</td>
                      <td>{op.workCenter?.name || "—"}</td>
                      <td className="cell-num">{op.machine?.code || "—"}</td>
                      <td className="right cell-num">
                        {fmtNum(op.plannedMinutes, 0)}
                      </td>
                      <td className="right cell-num">
                        {fmtNum(op.actualMinutes, 0)}
                      </td>
                      <td className="right cell-num">
                        {fmtNum(op.completedQty, 0)}
                      </td>
                      <td>
                        <StatusPill value={op.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel></div></details>

          <div className="wo-record-grid">
            <Panel title="Material issues" padded={false}>
              {(!issues || issues.length === 0) && (
                <div className="empty">
                  No material has moved against this order yet.
                </div>
              )}
              {issues?.length > 0 && (
                <div className="table-wrap"><table className="grid-table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Direction</th>
                      <th className="right">Lines</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {issues.map((m) => (
                      <tr key={m._id}>
                        <td className="cell-key">{m.number}</td>
                        <td>{m.direction}</td>
                        <td className="right cell-num">{m.lines?.length}</td>
                        <td>
                          <StatusPill value={m.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              )}
            </Panel>

            <Panel title="Output entries" padded={false}>
              {(!entries || entries.length === 0) && (
                <div className="empty">No output booked yet.</div>
              )}
              {entries?.length > 0 && (
                <div className="table-wrap"><table className="grid-table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th className="right">OK</th>
                      <th className="right">Scrap</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((e) => (
                      <tr key={e._id}>
                        <td className="cell-key">{e.number}</td>
                        <td className="right cell-num">{fmtNum(e.okQty, 6)}</td>
                        <td className="right cell-num">
                          {fmtNum(e.scrapQty, 6)}
                        </td>
                        <td>
                          <StatusPill value={e.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              )}
            </Panel>
          </div>
        </div>

        <div className="stack wo-section" id="wo-controls">
          {wo.salesOrder && <ProductSerialPanel kind="work" id={id} canEdit={can("production.update")} onChanged={refreshAll}/> }
          <details className="wo-fold"><summary>Planning, costing &amp; financial information</summary>
            <div className="wo-fold-body stack">
              <WorkOrderProfit woId={id} />
          <Panel title="Costing">
            <dl className="kv">
              <dt>Estimated total</dt>
              <dd className="cell-num"><strong>{fmtMoney(wo.totalCost)}</strong></dd>
              <dt>Planned start</dt>
              <dd>{fmtDate(wo.plannedStart)}</dd>
              <dt>Planned end</dt>
              <dd>{fmtDate(wo.plannedEnd)}</dd>
              <dt>Actual start</dt>
              <dd>{fmtDate(wo.actualStart)}</dd>
            </dl>
            {can("costing.read", "purchase.read", "accounts.read", "profit.read") && (
              <Link className="btn btn--primary btn--sm" style={{ marginTop: 10 }} to={`/production/work-orders/${id}/costing`}>
                <Calculator size={14} aria-hidden="true" /> View WO Costing
              </Link>
            )}
          </Panel>

            </div>
          </details>
          <details className="wo-fold"><summary>Attachments</summary><div className="wo-fold-body"><Panel>
            <FileUpload
              category="work-orders"
              entityType="WorkOrder"
              entityId={id}
              existing={files || []}
              onUploaded={reloadFiles}
            />
          </Panel></div></details>
        </div>
      </div>

      {/* --------------------------- Material modal --------------------------- */}
      <Modal
        open={issueOpen}
        onClose={() => setIssueOpen(false)}
        title={
          issueMode === "ISSUE"
            ? "Issue material to this work order"
            : "Return material from the floor"
        }
        footer={
          <>
            <button className="btn" onClick={() => setIssueOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy}
              onClick={saveIssue}
            >
              {busy
                ? "Posting…"
                : issueMode === "ISSUE"
                  ? "Issue and post"
                  : "Return and post"}
            </button>
          </>
        }
      >
        <table className="grid-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Outstanding</th>
              <th className="right">Quantity</th>
            </tr>
          </thead>
          <tbody>
            {wo.components?.map((c, i) => {
              const itemId = c.item?._id || c.item;
              const outstanding = Math.max(
                0,
                c.requiredQty - (c.issuedQty || 0) + (c.returnedQty || 0),
              );
              return (
                <tr key={i}>
                  <td><ItemCell item={c.item} /></td>
                  <td className="right cell-num">
                    {fmtNum(
                      issueMode === "ISSUE" ? outstanding : c.issuedQty || 0,
                    )}
                  </td>
                  <td className="right">
                    <input
                      className="input num-input"
                      style={{ width: 110, height: 28 }}
                      type="number"
                      min="0"
                      value={issueForm.lines[String(c._id || itemId)] ?? ""}
                      onChange={(e) =>
                        setIssueForm((f) => ({
                          ...f,
                          lines: { ...f.lines, [String(c._id || itemId)]: e.target.value },
                        }))
                      }
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {issueMode === "ISSUE" && (
          <Field
            label="Override reason"
            hint="Only needed when issuing more than the BOM requires. Stored on the audit trail."
          >
            <TextInput
              value={issueForm.overrideReason}
              onChange={(e) =>
                setIssueForm((f) => ({ ...f, overrideReason: e.target.value }))
              }
              placeholder="e.g. rework of two rejected frames"
            />
          </Field>
        )}
      </Modal>

      {/* ---------------------------- Output modal ---------------------------- */}
      <Modal
        open={outputOpen}
        onClose={() => setOutputOpen(false)}
        title="Record production output"
        footer={
          <>
            <button className="btn" onClick={() => setOutputOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !output.okQty}
              onClick={saveOutput}
            >
              {busy ? "Posting…" : "Record and post"}
            </button>
          </>
        }
      >
        <div className="field-row">
          <Field label="Operation">
            <Select
              value={output.operationSeq}
              onChange={(e) =>
                setOutput({ ...output, operationSeq: e.target.value })
              }
              options={(wo.operations || []).map((o) => ({
                value: o.seq,
                label: `${o.seq} — ${o.name}`,
              }))}
              placeholder="Final operation"
            />
          </Field>
          <Field label="Good quantity">
            <TextInput
              numeric
              type="number"
              value={output.okQty}
              onChange={(e) => setOutput({ ...output, okQty: e.target.value })}
            />
          </Field>
          <Field label="Scrap">
            <TextInput
              numeric
              type="number"
              value={output.scrapQty}
              onChange={(e) =>
                setOutput({ ...output, scrapQty: e.target.value })
              }
            />
          </Field>
          <Field label="Rework">
            <TextInput
              numeric
              type="number"
              value={output.reworkQty}
              onChange={(e) =>
                setOutput({ ...output, reworkQty: e.target.value })
              }
            />
          </Field>
          <Field label="Downtime (minutes)">
            <TextInput
              numeric
              type="number"
              value={output.downtimeMinutes}
              onChange={(e) =>
                setOutput({ ...output, downtimeMinutes: e.target.value })
              }
            />
          </Field>
          <Field label="Downtime reason">
            <TextInput
              value={output.downtimeReason}
              onChange={(e) =>
                setOutput({ ...output, downtimeReason: e.target.value })
              }
            />
          </Field>
          <Field
            label="Batch number"
            hint="Applied to the finished goods receipt."
          >
            <TextInput
              value={output.batchNo}
              onChange={(e) =>
                setOutput({ ...output, batchNo: e.target.value })
              }
            />
          </Field>
          <Field label="Finished goods warehouse">
            <Select
              value={output.targetWarehouse}
              onChange={(e) =>
                setOutput({ ...output, targetWarehouse: e.target.value })
              }
              options={(warehouses || []).map((w) => ({
                value: w._id,
                label: `${w.code} — ${w.name}`,
              }))}
              placeholder="Use the work order default"
            />
          </Field>
        </div>
        <div className="banner info">
          Booking against the final operation receives finished goods into stock
          at the accumulated work-order cost.
        </div>
      </Modal>
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Engineering & Store readiness strip — zero manual re-attach loop.
   Uploading a BOM or Drawing right below auto-attaches to this WO and updates
   the linked Order Package.
   -------------------------------------------------------------------------- */
function WorkflowStrip({ flow, id, can, bomView, onChanged }) {
  const stage = flow.productionStage;
  const [moving, setMoving] = useState(false);
  const [sendingToFloor, setSendingToFloor] = useState(false);
  const [moveErr, setMoveErr] = useState(null);
  const toast = useToast();
  if (!stage) return null;

  const newer = bomView?.design?.newerApproved;
  const mayMoveDrawing = can("design.approve", "design.update", "production.approve", "admin.update");
  const moveToApproved = async () => {
    setMoving(true); setMoveErr(null);
    try { await post(`/production/work-orders/${id}/design/adopt-approved`, {}, { silent: true }); onChanged?.(); }
    catch (e) { setMoveErr(e?.response?.data?.error?.message || e.message); } finally { setMoving(false); }
  };

  const moveToProduction = async () => {
    setSendingToFloor(true);
    try {
      await post(`/workflow/work-orders/${id}/move-to-production`, {});
      toast.success("Work order moved to Store for material check");
      onChanged?.();
    } catch (e) {
      toast.error(e?.response?.data?.error?.message || e.message || "Could not move to production");
    } finally {
      setSendingToFloor(false);
    }
  };

  const scrollTo = (sectionId) => {
    document.getElementById(sectionId)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const bomDone = Boolean(flow.bom && flow.components?.length);
  const designNeeded = flow.designApprovalRequired !== false;
  const designDone = flow.designRevision?.status === "APPROVED" || Boolean(flow.designApprovedAt && flow.designRevision);
  const engineeringDone = bomDone && (designDone || !designNeeded);
  const moved = !["ORDER_RECEIVED", "ENGINEERING"].includes(stage);

  const label = (v) =>
    String(v || "")
      .toLowerCase()
      .replace(/_/g, " ");
  const mayEngineer = can("production.create", "design.create", "design.update", "admin.update");

  return (
    <Panel
      title="Engineering & Store readiness"
      actions={
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span
            className={`s-chip ${stage === "MATERIAL_SHORTAGE" ? "s-chip--bad" : moved ? "s-chip--good" : "s-chip--warn"}`}
          >
            {label(stage)}
          </span>
          {flow.salesOrder?.number && (
            <Link
              className="mono"
              to={`/sales/orders/${flow.salesOrder._id || flow.salesOrder}`}
            >
              {flow.salesOrder.number}
            </Link>
          )}
        </div>
      }
    >
      <div className="woa-sync-grid">
        <FlowCard
          icon={Layers}
          title="Bill of materials"
          done={bomDone}
          detail={
            bomDone
              ? `${bomView?.bom?.label || `v${flow.bomVersion ?? "—"}`} · ${flow.components.length} components`
              : "Not uploaded yet"
          }
          action={
            !bomDone && mayEngineer
              ? { onClick: () => scrollTo("wo-bom"), label: "Upload BOM below" }
              : bomDone
                ? {
                    to: `/production/boms/${flow.bom?._id || flow.bom}`,
                    label: "View BOM",
                    quiet: true,
                  }
                : null
          }
        />
        <FlowCard
          icon={PencilRuler}
          title="Design & drawing"
          done={(designDone || !designNeeded) && !newer}
          warn={Boolean(newer || (flow.designRevision && !designDone && designNeeded))}
          detail={
            designDone
              ? (
                <>
                  {`${bomView?.design?.number ? `${bomView.design.number} · ` : ""}Rev ${flow.designRevisionNo} · Approved`}
                  {newer && <div className="cr-small" style={{ fontWeight: 400, marginTop: 3 }}>Rev {newer.revisionNo} is approved — this order is still on Rev {flow.designRevisionNo}.</div>}
                  {moveErr && <div className="cr-small" role="alert" style={{ color: "#b91c1c", fontWeight: 400 }}>{moveErr}</div>}
                </>
              )
              : designNeeded
                ? (flow.designRevision ? `Rev ${flow.designRevisionNo || "—"} uploaded · awaiting approval` : "Not uploaded yet")
                : "Not required"
          }
          action={
            newer && mayMoveDrawing
              ? { onClick: moveToApproved, label: moving ? "Moving…" : `Move to Rev ${newer.revisionNo}`, disabled: moving }
              : !designDone && designNeeded && mayEngineer
                ? { onClick: () => scrollTo("wo-design"), label: flow.designRevision ? "Review drawing below" : "Upload drawing below" }
                : null
          }
        />
        <FlowCard
          icon={PackageSearch}
          title="Store material"
          done={["AVAILABLE", "ISSUED"].includes(flow.materialStatus)}
          warn={flow.materialStatus === "SHORTAGE" || flow.materialStatus === "PARTIAL"}
          detail={
            flow.materialCheckedAt ? label(flow.materialStatus) : "Waiting for Store check"
          }
          action={
            moved
              ? {
                  to: `/workflow/work-orders/${id}/material`,
                  label: can("inventory.post") ? "Store check & issue" : "View Store status",
                  quiet: !can("inventory.post"),
                }
              : null
          }
        />
      </div>

      {!engineeringDone && (
        <div className="s-nudge s-nudge--warn" style={{ marginTop: 12 }}>
          Attach an approved BOM or upload a BOM and drawing below — both attach automatically to this work order and keep the Order Package updated.
        </div>
      )}

      {engineeringDone && !moved && mayEngineer && (
        <div className="s-nudge s-nudge--split s-nudge--info" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="btn btn-sm btn-signal"
            disabled={sendingToFloor}
            onClick={moveToProduction}
          >
            {sendingToFloor ? "Moving…" : "Send BOM to Store"} <ArrowRight size={13} />
          </button>
          <span style={{ marginLeft: 10 }}>
            Hands the BOM to Store for stock check and material issue. Only Store can issue material against this work order.
          </span>
        </div>
      )}

      {(flow.materialRequests || []).length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div className="eyebrow" style={{ marginBottom: 6 }}>
            Requisitions raised
          </div>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            {flow.materialRequests.map((mr) => (
              <Link
                key={mr._id}
                className="s-chip s-chip--info"
                to={`/workflow/requisitions/${mr._id}`}
              >
                {mr.number} · {label(mr.status)}
              </Link>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}

function FlowCard({ icon: Icon, title, done, warn, detail, action }) {
  return (
    <div className={`woa-sync-card${done ? " is-done" : warn ? " is-warn" : ""}`}>
      <div className="woa-sync-card__head">
        <span className="woa-sync-card__title">
          <Icon size={13} /> {title}
        </span>
        <span className="woa-sync-card__dot" aria-hidden="true" />
      </div>
      <div className="woa-sync-card__val">{detail}</div>
      {action && (
        <div className="woa-sync-card__foot">
          {action.onClick ? (
            <button
              type="button"
              className={`btn btn-sm ${action.quiet ? "btn-ghost" : "btn-signal"}`}
              onClick={action.onClick}
              disabled={action.disabled}
            >
              {action.label}
            </button>
          ) : (
            <Link
              className={`btn btn-sm ${action.quiet ? "btn-ghost" : "btn-signal"}`}
              to={action.to}
            >
              {action.label}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
