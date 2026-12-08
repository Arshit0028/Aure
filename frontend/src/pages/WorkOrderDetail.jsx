import { useState } from "react";
import { useParams, Link } from "react-router-dom";
import DesignControl from "../components/DesignControl.jsx";
import WorkOrderTail from "../components/WorkOrderTail.jsx";
import { motion } from "framer-motion";
import {
  Send,
  PlayCircle,
  PackageMinus,
  PackagePlus,
  ClipboardCheck,
  AlertTriangle,
  Layers,
  PencilRuler,
  PackageSearch,
  ArrowRight,
  Calculator,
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
import { ApprovalPanel } from "../components/ApprovalPanel.jsx";
import WorkOrderBomPanel from "../components/WorkOrderBomPanel.jsx";
import WorkOrderLineBom from "../components/WorkOrderLineBom.jsx";
import ItemCell from "../components/ItemCell.jsx";
import WorkOrderProfit from "../components/WorkOrderProfit.jsx";
import "../styles/costing.css";
import "../styles/easy-workspace.css";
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

  const refreshAll = () => Promise.all([reload(), reloadAvailability(), reloadIssues(), reloadEntries(), reloadFlow(), reloadBom()]);

  const submit = async () => {
    setBusy(true);
    try {
      await post(`/production/work-orders/${id}/submit`);
      toast.success("Sent for approval");
      reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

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
    setBusy(true);
    try {
      /*
       * One issue path, not two.
       *
       * This dialog posted to /production/material-issues — a second, separate
       * implementation of issuing that matched BOM lines by item, skipped FIFO,
       * gated on the old `status` field and never moved the work order's
       * stage. The Plant flow screen used /workflow/.../issue-material. Two
       * code paths writing the same components meant a fix to one did not
       * hold for work issued through the other.
       *
       * Both screens now go through the workflow endpoint: FIFO across
       * batches, matched by BOM line, over-issue tracked, stage advanced.
       * Keys are the component line ids, so a BOM carrying the same item
       * twice gets two inputs rather than one shared one.
       */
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

  return (
    <>
      <PageHeader
        eyebrow="Work order"
        title={wo.number}
        subtitle={`${wo.item?.name || ""} — ${wo.item?.sku || ""} · ${fmtNum(wo.quantity, 6)} planned`}
        actions={
          <>
            <StatusPill value={wo.priority} />
            <StatusPill value={wo.status} />
            {wo.packageRef && (
              <Link
                className="s-chip"
                title="Order package: this order's folder, opened on this product — its BOMs, drawings, work orders and material"
                to={wo.salesOrder
                  ? `/engineering/packages/order/${wo.salesOrder?._id || wo.salesOrder}?pkg=${wo.orderPackage?._id || wo.orderPackage}`
                  : `/engineering/packages/${wo.orderPackage?._id || wo.orderPackage}`}
              >
                {wo.packageRef}
              </Link>
            )}
            <PrintButton path={`work-orders/${wo._id}`} />
            {wo.status === "DRAFT" && can("production.create") && (
              <button
                className="btn btn-signal"
                disabled={busy}
                onClick={submit}
              >
                <Send size={14} /> Submit for approval
              </button>
            )}
            {wo.status === "APPROVED" &&
              can("production.create", "production.approve") && (
                <button
                  className="btn btn-signal"
                  disabled={busy}
                  onClick={release}
                >
                  <PlayCircle size={14} /> Release to production
                </button>
              )}
            {["RELEASED", "PARTIAL"].includes(wo.status) &&
              can("production.post") && (
                <>
                  <button
                    className="btn"
                    onClick={() => {
                      setIssueMode("ISSUE");
                      setIssueOpen(true);
                    }}
                  >
                    <PackageMinus size={14} /> Issue material
                  </button>
                  <button
                    className="btn"
                    onClick={() => {
                      setIssueMode("RETURN");
                      setIssueOpen(true);
                    }}
                  >
                    <PackagePlus size={14} /> Return material
                  </button>
                  <button
                    className="btn btn-primary"
                    onClick={() => setOutputOpen(true)}
                  >
                    <ClipboardCheck size={14} /> Record output
                  </button>
                </>
              )}
          </>
        }
      />

      {blockers && (
        <div className="banner alert" style={{ marginBottom: 14 }}>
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

      {flow?.parallelDesignActive && <div className="wo-mode-note"><strong>Production and Design in parallel</strong><span>Plan this job now. Design can continue documents and clarifications with Sales. Approved BOM and required drawing controls remain before material release.</span><Link to="/production/work-orders?view=incoming">Plan and schedule <ArrowRight size={14} /></Link></div>}

      <section className="wo-quick-summary" aria-label="Work order overview">
        <div><small>Planned quantity</small><strong>{fmtNum(wo.quantity, 6)}</strong></div>
        <div><small>Produced</small><strong>{fmtNum(wo.producedQty, 6)}</strong></div>
        <div><small>Remaining to produce</small><strong>{fmtNum(Math.max(0, Number(wo.quantity || 0) - Number(wo.producedQty || 0)), 6)}</strong></div>
        <div><small>Material</small><strong>{flow?.materialStatus === "ISSUED" ? "Issued" : flow?.materialStatus === "AVAILABLE" ? "Available" : ["SHORTAGE","PARTIAL"].includes(flow?.materialStatus) ? "Shortage" : "Check pending"}</strong></div>
      </section>
      <section id="wo-actions" className="wo-section wo-top-actions">
        <WorkOrderTail key={id} workOrderId={id} stage={wo.productionStage} status={wo.status}
          revision={wo.updatedAt} producedQty={wo.producedQty} plannedQty={wo.quantity}
          onChanged={refreshAll} context={<WorkOrderSteps workOrderId={id} inline />} />
      </section>
      <nav className="wo-section-nav" aria-label="Work order sections">
        <a href="#wo-actions">Workflow actions</a><a href="#wo-readiness">Job readiness</a><a href="#wo-bom">BOM &amp; materials</a><a href="#wo-production">Production records</a><a href="#wo-controls">Approvals &amp; documents</a>
      </nav>
      <section id="wo-readiness" className="wo-section">
        {flow && <WorkflowStrip flow={flow} id={id} can={can} bomView={bomView} onChanged={refreshAll} />}
        <details className="wo-fold" open={wo.status === "PENDING_APPROVAL" || wo.status === "PENDING"}>
          <summary>Work order approval <StatusPill value={wo.approval?.status || wo.status} /></summary>
          <div className="wo-fold-body"><ApprovalPanel requestId={wo.approval?.requestId} decisionUrl={`/production/work-orders/${id}/decision`} onDecided={refreshAll} /></div>
        </details>
      </section>
      <section id="wo-bom" className="wo-section">
          <WorkOrderLineBom key={id} woId={id} wo={wo} availability={availability}>
            <WorkOrderBomPanel woId={id} view={bomView} viewLoading={bomLoading} bar onChanged={() => { reload(); reloadBom(); reloadAvailability(); reloadFlow(); }} />
          </WorkOrderLineBom>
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
          <details className="wo-fold"><summary>Design, drawings &amp; engineering release</summary>
            <div className="wo-fold-body"><DesignControl key={id} workOrderId={id} onChanged={refreshAll} />{wo.salesOrder && can("production.read") && <ApprovedOrderDocuments workOrderId={id} />}</div>
          </details>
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
    </>
  );
}

/* -----------------------------------------------------------------------------
   Where this work order sits in the order → production → store → purchase chain.

   Production kept opening this screen, finding an approved BOM was missing and
   having nowhere to go — the engineering step lived on a different screen with
   no link between them. This strip is that link. It states the three facts that
   decide what happens next (BOM, drawing, material) and puts the action for
   each one next to the fact, rather than expecting anyone to remember which
   menu it lives under.

   It renders nothing when the work order was raised outside the chain and has
   no stage recorded, so a plain BOM-driven work order looks exactly as it did.
   -------------------------------------------------------------------------- */
function WorkflowStrip({ flow, id, can, bomView, onChanged }) {
  const stage = flow.productionStage;
  const [moving, setMoving] = useState(false);
  const [moveErr, setMoveErr] = useState(null);
  if (!stage) return null;
  /* A newer revision of this design is approved and the order is still on an older one. */
  const newer = bomView?.design?.newerApproved;
  const mayMoveDrawing = can("design.approve", "design.update", "production.approve", "admin.update");
  const moveToApproved = async () => {
    setMoving(true); setMoveErr(null);
    try { await post(`/production/work-orders/${id}/design/adopt-approved`, {}, { silent: true }); onChanged?.(); }
    catch (e) { setMoveErr(e?.response?.data?.error?.message || e.message); } finally { setMoving(false); }
  };

  const bomDone = Boolean(flow.bom && flow.components?.length);
  const designNeeded = flow.designApprovalRequired !== false;
  const designDone = flow.designRevision?.status === "APPROVED" || Boolean(flow.designApprovedAt && flow.designRevision);
  const engineeringDone = bomDone && (designDone || !designNeeded);
  /* Everything but the two engineering stages counts as moved. A hand-written
     list of the downstream ones goes stale the moment a stage is added — which
     is exactly what happened when INSPECTION, QC_PASSED, INVOICING and CLOSED
     arrived and "Move to production" came back on a work order with quality. */
  const moved = !["ORDER_RECEIVED", "ENGINEERING"].includes(stage);

  const label = (v) =>
    String(v || "")
      .toLowerCase()
      .replace(/_/g, " ");
  /* Planning (BOM, drawing) is the planner's / production manager's or design's — not the floor operator's. */
  const mayEngineer = can(
    "production.create",
    "design.update",
    "admin.update",
  );

  return (
    <Panel
      title="Production workflow"
      actions={
        <>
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
        </>
      }
    >
      <div className="grid grid-3" style={{ gap: 12 }}>
        <FlowCard
          icon={Layers}
          title="Bill of materials"
          done={bomDone}
          detail={
            bomDone
              ? `${bomView?.bom?.label || `v${flow.bomVersion ?? "—"}`} · ${flow.components.length} components`
              : "Not attached"
          }
          action={
            !bomDone && mayEngineer
              ? { to: `/workflow/work-orders/${id}`, label: "Attach BOM" }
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
          title="Approved drawing"
          done={(designDone || !designNeeded) && !newer}
          warn={Boolean(newer)}
          detail={
            designDone
              ? <>{`${bomView?.design?.number ? `${bomView.design.number} · ` : ""}Rev ${flow.designRevisionNo}`}
                  {newer && <div className="cr-small" style={{ fontWeight: 400 }}>Rev {newer.revisionNo} is approved — this order is still on Rev {flow.designRevisionNo}.</div>}
                  {moveErr && <div className="cr-small" role="alert" style={{ color: "#b91c1c", fontWeight: 400 }}>{moveErr}</div>}</>
              : designNeeded
                ? (flow.designRevision ? "Awaiting drawing approval" : "Not attached")
                : "Not required"
          }
          action={
            newer && mayMoveDrawing
              ? { onClick: moveToApproved, label: moving ? "Moving…" : `Move to Rev ${newer.revisionNo}`, disabled: moving }
              : !designDone && designNeeded && mayEngineer
                ? { to: `/workflow/work-orders/${id}`, label: "Attach drawing" }
                : null
          }
        />
        <FlowCard
          icon={PackageSearch}
          title="Material"
          done={["AVAILABLE", "ISSUED"].includes(flow.materialStatus)}
          warn={
            flow.materialStatus === "SHORTAGE" ||
            flow.materialStatus === "PARTIAL"
          }
          detail={
            flow.materialCheckedAt ? label(flow.materialStatus) : "Not checked"
          }
          action={
            moved
              ? {
                  to: `/workflow/work-orders/${id}/material`,
                  label: "Store check",
                }
              : null
          }
        />
      </div>

      {!engineeringDone && (
        <div className="s-nudge s-nudge--warn" style={{ marginTop: 12 }}>
          {flow.parallelDesignActive ? "This job is visible for Production planning now. Complete any missing approved BOM or required drawing before releasing material. Review the " : "Complete the approved BOM and required drawing on the "}
          <Link to={`/workflow/work-orders/${id}`}>engineering screen</Link>.
        </div>
      )}

      {engineeringDone && !moved && mayEngineer && (
        <div className="s-nudge s-nudge--split s-nudge--info" style={{ marginTop: 12 }}>
          <Link
            className="btn btn-sm btn-signal"
            to={`/workflow/work-orders/${id}`}
          >
            Move to production <ArrowRight size={13} />
          </Link>
          <span style={{ marginLeft: 10 }}>
            Sends the BOM to the store for a material check. Releasing to the
            shop floor — which reserves the stock — stays on this screen.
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
    <div
      className={`s-stat ${done ? "s-stat--good" : warn ? "s-stat--bad" : ""}`}
      style={{ padding: 12 }}
    >
      <div className="s-stat__label">
        <Icon size={13} style={{ verticalAlign: -2 }} /> {title}
      </div>
      <div className="s-stat__value" style={{ fontSize: 15 }}>
        {detail}
      </div>
      {action && action.onClick && (
        <button type="button" className="btn btn-sm btn-signal" onClick={action.onClick} disabled={action.disabled} style={{ marginTop: 8 }}>
          {action.label}
        </button>
      )}
      {action && !action.onClick && (
        <Link
          className={`btn btn-sm ${action.quiet ? "btn-ghost" : "btn-signal"}`}
          to={action.to}
          style={{ marginTop: 8 }}
        >
          {action.label}
        </Link>
      )}
    </div>
  );
}
