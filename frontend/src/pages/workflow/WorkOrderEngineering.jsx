import { useState } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  Layers,
  PencilRuler,
  PlayCircle,
  AlertTriangle,
  PackageSearch,
  CheckCircle2,
} from "lucide-react";
import { PR_STATUS, PR_TONE } from "./procurementDesk.js";
import { useResource } from "../../api/hooks.js";
import WorkOrderTail from "../../components/WorkOrderTail.jsx";
import WorkOrderPackagePanel from "../../components/WorkOrderPackagePanel.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { ReconciliationBanner } from "../../components/MaterialCalc.jsx";
import { attachEngineering, moveToProduction } from "../../api/workflowApi.js";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  Field,
  Select,
  fmtDate,
  fmtNum,
  fmtMoney,
} from "../../components/primitives.jsx";
import { FileUpload } from "../../components/FileUpload.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { api, upload as uploadFiles } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";

/**
 * Production's screen.
 *
 * Two things happen here and nothing else: the approved BOM goes on, and the
 * approved drawing goes on. Then the work order moves, which is the act that
 * puts the BOM in front of the store.
 *
 * The pickers only ever offer approved documents — the server refuses anything
 * else, and offering an unapproved BOM in the list only to reject it on save
 * teaches people that the buttons lie. When there is nothing approved to pick,
 * the empty state says what to go and do instead.
 */

const stageLabel = (s) => (s || "").toLowerCase().replace(/_/g, " ");

export default function WorkOrderEngineering({workOrderId,onChanged}={}) {
  const params=useParams();const id=workOrderId||params.id;
  /* BOM and design register numbers (BOM/NEMR001/0003 v1 · DES/NEMR001/0002). */
  const { data: bomView } = useResource(`/bom-engineering/work-orders/${id}/bom`);
  const {
    data: wo,
    loading,error,
    reload:refresh,
  } = useResource(`/workflow/work-orders/${id}`);
  const reload=()=>{refresh();onChanged?.();};
  const { data: options, loading: loadingOptions } = useResource(
    `/workflow/work-orders/${id}/engineering-options`,
  );
  const { data: files, reload: reloadFiles } = useResource("/files", {
    entityType: "WorkOrder",
    entityId: id,
  });
  /* The requirement recomputed from the locked BOM revision — what "Move to production" checks. */
  const { data: recon, reload: reloadRecon } = useResource(`/workflow/work-orders/${id}/reconciliation`);

  const [bomId, setBomId] = useState("");
  const [packageId, setPackageId] = useState("");
  const [revisionId, setRevisionId] = useState("");
  const [blockers, setBlockers] = useState(null);
  const [busy, setBusy] = useState(false);

  const toast = useToast();
  const navigate = useNavigate();
  const { can } = useAuth();
  /* Planning: the planner / production manager (production.create) and design — not the floor operator. */
  const mayEdit = can(
    "production.create",
    "design.update",
    "admin.update",
  );
  /* Production decides the material: only production attaches the BOM. Drawings stay with design. */
  const mayAttachBom = can("production.create");

  if(error)return <div role="alert">Work order could not be loaded. <button className="btn" onClick={reload}>Retry</button></div>;
  if (loading || !wo) return <Skeleton height={340} />;

  const boms = options?.boms || [];
  const designs = options?.designs || [];
  const selectedPackage = designs.find(
    (d) => String(d._id) === String(packageId),
  );

  const bomAttached = Boolean(wo.bom && wo.components?.length);
  const designAttached = Boolean(wo.designRevision);
  const designNeeded = wo.designApprovalRequired !== false;
  const ready = bomAttached && (designAttached || !designNeeded);
  /* Issue progress across every BOM line, net of returns. */
  const issue = (() => {
    const lines = wo?.components || [];
    const net = (c) => Number(c.issuedQty || 0) - Number(c.returnedQty || 0);
    return {
      total: lines.length,
      complete: lines.filter((c) => net(c) >= Number(c.requiredQty || 0) && Number(c.requiredQty || 0) > 0).length,
      started: lines.filter((c) => net(c) > 0).length,
    };
  })();

  /*
   * Has this work order left engineering?
   *
   * This was a hand-written list of the five stages that existed when it was
   * written. Four more were added downstream — INSPECTION, QC_PASSED,
   * INVOICING, CLOSED — and none was added here, so a work order sitting with
   * quality read as "not yet moved" and offered "Move to production" again.
   *
   * Inverted, so it cannot go stale the same way: everything except the two
   * stages that are still engineering's counts as moved. A stage added later
   * is downstream by default, which is the safe direction for this answer to
   * be wrong in.
   */
  const alreadyMoved = !["ORDER_RECEIVED", "ENGINEERING"].includes(
    wo.productionStage,
  );

  /* A BOM / drawing uploaded for this work order and sent for approval. */
  const pendingBom = wo.pendingBom && !bomAttached ? wo.pendingBom : null;
  const pendingRev = wo.pendingDesignRevision && wo.pendingDesignRevision.status !== "APPROVED" ? wo.pendingDesignRevision : null;
  /* Round 101: production attaches the BOM and the drawing as one package. Shown while the work
     order has neither (and neither is waiting for approval); the one-at-a-time pickers below stay
     for design (drawings only) and for finishing a half that is pending. */
  const showPackage = mayAttachBom && !alreadyMoved && !bomAttached && !pendingBom && (!designNeeded || (!designAttached && !pendingRev));
  const STATUS_TEXT = { DRAFT: "saved as a draft — not yet sent", PENDING_APPROVAL: "waiting for approval by management / admin", REJECTED: "rejected — fix it and send again", CHANGES_REQUESTED: "changes requested — upload the corrected drawing" };
  const customerOf = (x) => (x?.customerName ? ` · ${x.customerName}${x.customerCode ? ` (${x.customerCode})` : ""}` : "");
  /* Where a pickable BOM / drawing comes from: this order's package, or the product's library. */
  const fromPackage = options?.fromPackage || {};
  const scopeOf = (x) => (x?.scope === "PACKAGE" ? " · this order" : x?.packageRef ? ` · ${x.packageRef}` : x?.salesOrderNumber ? ` · from ${x.salesOrderNumber}` : " · library");

  const sendBom = async () => {
    setBusy(true);
    try {
      await api.post(`/workflow/work-orders/${id}/bom/submit`);
      toast.success("BOM sent for approval — it attaches here once approved");
      reload();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not send the BOM");
    } finally {
      setBusy(false);
    }
  };

  /* Changing an attached BOM = drafting its next version, editing it, sending it for approval. */
  const reviseBom = async () => {
    const changeReason = window.prompt("What needs to change in this BOM, and why? (at least 8 characters — the approver reads it)");
    if (changeReason === null) return;
    if (changeReason.trim().length < 8) return toast.error("Give a reason of at least 8 characters.");
    setBusy(true);
    try {
      const res = await api.post(`/workflow/work-orders/${id}/bom/revise`, { changeReason });
      const rev = res.data?.data;
      toast.success(`Revision v${rev?.version} drafted — edit it, then send it for approval`);
      if (rev?._id) navigate(`/production/boms/${rev._id}/edit`);
      else reload();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not create the revision");
    } finally {
      setBusy(false);
    }
  };

  const sendDrawing = async (fileList) => {
    const files = [...(fileList || [])];
    if (!files.length) return;
    let changeReason;
    if (wo.designRevision) {
      changeReason = window.prompt("This replaces the current drawing. What changed? (goes to the approver)") || "";
      if (changeReason.trim().length < 3) return toast.error("Say what changed — the approver reads it.");
    }
    const fd = new FormData();
    files.forEach((f) => fd.append("files", f));
    if (changeReason) fd.append("changeReason", changeReason);
    setBusy(true);
    try {
      await uploadFiles(`/workflow/work-orders/${id}/design-upload`, fd);
      toast.success("Drawing sent for approval — it attaches here once approved");
      reload();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not upload the drawing");
    } finally {
      setBusy(false);
    }
  };

  const save = async (body, message) => {
    setBusy(true);
    setBlockers(null);
    try {
      await attachEngineering(id, body);
      toast.success(message);
      reload();
    } catch (err) {
      toast.error(err.message || "Could not update the engineering package");
    } finally {
      setBusy(false);
    }
  };

  const move = async () => {
    setBusy(true);
    setBlockers(null);
    try {
      await moveToProduction(id, {});
      reload();
      reloadRecon();
    } catch (err) {
      reloadRecon();
      if (err.details?.blockers) setBlockers(err.details.blockers);
      else toast.error(err.message || "Could not move this work order");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Production"
        title={wo.number}
        subtitle={
          `${wo.item?.name ? `${wo.item.name} (${wo.item.sku})` : wo.item?.sku || ""} · ${fmtNum(wo.quantity)} off` +
          /* Written on the sales order line (round 105), not on the product. */
          (wo.voltageRatio ? ` · voltage ratio ${wo.voltageRatio}` : "") +
          (wo.salesOrder?.number ? ` · for ${wo.salesOrder.number}` : "") +
          (wo.customer?.name ? ` · ${wo.customer.name}` : "")
        }
        actions={
          <>
            <StatusPill value={wo.status} />
            <span className="s-chip s-chip--info">
              {stageLabel(wo.productionStage)}
            </span>
            {(options?.package || wo.packageRef) && (
              <Link
                className="s-chip"
                title="The order package: the BOM & Design package and WO package of this order line"
                to={`/engineering/packages/${options?.package?._id || wo.orderPackage?._id || wo.orderPackage}`}
              >
                {options?.package?.ref || wo.packageRef}
              </Link>
            )}
            {alreadyMoved && (
              <Link
                className="btn btn-ghost"
                to={`/workflow/work-orders/${id}/material`}
              >
                <PackageSearch size={14} /> Material check
              </Link>
            )}
            {!alreadyMoved && mayEdit && (
              <button
                className="btn btn-signal"
                disabled={busy || !ready}
                onClick={move}
                title={
                  ready ? "" : "Attach the BOM and the approved drawing first"
                }
              >
                <PlayCircle size={14} /> Move to production
              </button>
            )}
          </>
        }
      />

      {blockers && (
        <div className="banner tone-risk" style={{ marginBottom: 14 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>This work order cannot move yet.</strong>
            <ul style={{ margin: "6px 0 0 18px" }}>
              {blockers.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Shown once a BOM is on: the store only ever sees a requirement that matches it. */}
      {recon && wo.bom && (
        <ReconciliationBanner
          recon={recon}
          workOrderId={id}
          canRecalculate={mayEdit}
          onChanged={() => { reload(); reloadRecon(); }}
        />
      )}

      {ready && !alreadyMoved && (
        <div className="banner tone-ok" style={{ marginBottom: 14 }}>
          <CheckCircle2 size={16} />
          <div>
            Engineering is complete. Moving this to production sends the BOM to
            the store for a material check — that is what starts the purchase
            chain if anything is short.
          </div>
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
          {/* ------------------------ Engineering package ------------------------ */}
          {showPackage && (loadingOptions || !options ? <Skeleton height={140} /> : (options.boms || []).length === 0 ? (
            <div className="s-nudge s-nudge--warn">
              No approved BOM exists for {wo.item?.sku}. Create one under <Link to="/production/boms">Bills of material</Link> and
              get it approved — the package needs an approved BOM{designNeeded ? " and an approved drawing" : ""}.
            </div>
          ) : (
            <WorkOrderPackagePanel
              wo={wo}
              options={options}
              needDesign={designNeeded}
              onBlockers={setBlockers}
              onDone={() => { reload(); reloadRecon(); }}
            />
          ))}

          {/* ------------------------------- BOM ------------------------------- */}
          <Panel
            title={
              <>
                <Layers size={15} style={{ verticalAlign: "-2px" }} /> Bill of
                materials
              </>
            }
            actions={
              bomAttached ? (
                <span className="s-chip s-chip--good">
                  v{wo.bomVersion} attached
                </span>
              ) : (
                <span className="s-chip s-chip--warn">Not attached</span>
              )
            }
          >
            {pendingBom && (
              <div className={`s-nudge ${pendingBom.status === "REJECTED" ? "s-nudge--warn" : ""}`} style={{ marginBottom: 10 }}>
                BOM <Link to={`/production/boms/${pendingBom._id}`}>{pendingBom.number || pendingBom.code} v{pendingBom.version}</Link>
                {customerOf(pendingBom)} — {STATUS_TEXT[pendingBom.status] || pendingBom.status.toLowerCase()}.
                {pendingBom.status === "PENDING_APPROVAL" && " It attaches to this work order automatically once approved."}
                {mayAttachBom && ["DRAFT", "REJECTED"].includes(pendingBom.status) && (
                  <button className="btn btn-sm" style={{ marginLeft: 8 }} disabled={busy} onClick={sendBom}>Send for approval</button>
                )}
              </div>
            )}
            {!mayAttachBom && !bomAttached && !alreadyMoved && !pendingBom && (
              <div className="s-nudge">Production attaches the BOM for this work order.</div>
            )}
            {mayAttachBom && bomAttached && !pendingBom && issue.started === 0 && (
              <div className="field-row" style={{ marginBottom: 10 }}>
                <button className="btn btn-sm" disabled={busy} onClick={reviseBom}>Create revision</button>
                <span className="hint" style={{ alignSelf: "center" }}>
                  Drafts v{(wo.bomVersion || wo.bom?.version || 0) + 1} from this BOM for editing; once approved it replaces v{wo.bomVersion || wo.bom?.version} here.
                </span>
              </div>
            )}
            {mayAttachBom &&
              !alreadyMoved &&
              !pendingBom &&
              !bomAttached &&
              !showPackage &&
              (loadingOptions ? (
                <Skeleton height={64} />
              ) : boms.length === 0 ? (
                <div className="s-nudge s-nudge--warn">
                  No approved BOM exists for {wo.item?.sku}. Create one under{" "}
                  <Link to="/production/boms">Bills of material</Link> and get
                  it approved — an unapproved BOM cannot drive a work order.
                </div>
              ) : (
                <div className="field-row">
                  <Field
                    label={fromPackage.boms ? "Attach this order's BOM" : "Start from an approved BOM"}
                    hint={fromPackage.boms
                      ? `From ${options?.package?.ref || "the order package"}. Components are exploded and scaled to the work-order quantity.`
                      : "None is in this order's package yet — pick a compatible approved BOM of this product. It joins the package."}
                  >
                    <Select
                      value={bomId}
                      onChange={(e) => setBomId(e.target.value)}
                      options={boms.map((b) => ({
                        value: b._id,
                        label: `${b.number || b.code} v${b.version} — ${b.componentCount} component(s)${b.isDefault ? " · product default" : ""}${customerOf(b)}${scopeOf(b)}`,
                      }))}
                    />
                  </Field>
                  <button
                    className="btn btn-signal"
                    style={{ alignSelf: "end" }}
                    disabled={busy || !bomId}
                    onClick={() => save({ bomId }, "BOM attached")}
                  >
                    Attach
                  </button>
                </div>
              ))}

            {bomAttached && (
              <div className="table-wrap" style={{ marginTop: 10 }}>
                <table className="grid-table">
                  <thead>
                    <tr>
                      <th>Component</th>
                      <th className="right">Required</th>
                      <th className="right">Issued</th>
                      <th className="right">Short</th>
                    </tr>
                  </thead>
                  <tbody>
                    {wo.components.map((c) => (
                      <tr key={c._id || c.item?._id}>
                        <td>
                          <div>
                            <ItemCell item={c.item} />
                            {c.isCritical && (
                              <span
                                className="s-chip s-chip--sm s-chip--warn"
                                style={{ marginLeft: 6 }}
                              >
                                critical
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="right cell-num">
                          {fmtNum(c.requiredQty)} {c.uom?.code || ""}
                        </td>
                        <td className="right cell-num">
                          {fmtNum(c.issuedQty || 0)}
                        </td>
                        <td className="right cell-num">
                          {c.shortageQty > 0 ? (
                            <strong className="tone-risk">
                              {fmtNum(c.shortageQty)}
                            </strong>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          {/* ----------------------------- Drawing ----------------------------- */}
          <Panel
            title={
              <>
                <PencilRuler size={15} style={{ verticalAlign: "-2px" }} />{" "}
                Approved drawing
              </>
            }
            actions={
              designAttached ? (
                <span className="s-chip s-chip--good">
                  Rev {wo.designRevisionNo}
                </span>
              ) : designNeeded ? (
                <span className="s-chip s-chip--warn">Not attached</span>
              ) : (
                <span className="s-chip s-chip--neutral">Not required</span>
              )
            }
          >
            {pendingRev && (
              <div className={`s-nudge ${["REJECTED", "CHANGES_REQUESTED"].includes(pendingRev.status) ? "s-nudge--warn" : ""}`} style={{ marginBottom: 10 }}>
                Drawing {pendingRev.package?.code} {pendingRev.revisionNo}{customerOf(pendingRev.package)} — {STATUS_TEXT[pendingRev.status] || pendingRev.status.toLowerCase()}.
                {pendingRev.status === "PENDING_APPROVAL" && " It attaches to this work order automatically once approved."}
              </div>
            )}
            {mayEdit && !alreadyMoved && designNeeded && (
              <div className="field-row" style={{ marginBottom: 10 }}>
                <label className="btn btn-sm" style={{ cursor: busy ? "default" : "pointer" }}>
                  {pendingRev ? "Upload corrected drawing" : designAttached ? "Upload a new revision for approval" : "Upload drawing for approval"}
                  <input type="file" hidden multiple disabled={busy} accept=".pdf,.png,.jpg,.jpeg,.webp,.dwg,.dxf,.step,.stp"
                    onChange={(e) => { const f = e.target.files; e.target.value = ""; sendDrawing(f); }} />
                </label>
                <span className="hint" style={{ alignSelf: "center" }}>
                  {wo.packageRef
                    ? <>Files it as this order's own drawing ({String(wo.packageRef).replace(/^PKG\//, "DSG/")}{wo.customer?.name ? `, ${wo.customer.name}` : ""}) and sends it for approval. No other customer's work order is moved by it.</>
                    : <>Creates the design package for {wo.item?.sku}{wo.customer?.name ? ` (${wo.customer.name})` : ""} and sends it to management for approval.</>}
                </span>
              </div>
            )}
            {mayEdit &&
              !alreadyMoved &&
              designNeeded &&
              !pendingRev &&
              !designAttached &&
              !showPackage &&
              (loadingOptions ? (
                <Skeleton height={64} />
              ) : designs.length === 0 ? (
                <div className="s-nudge s-nudge--warn">
                  No approved drawing of {wo.item?.sku} is in this order's package or the
                  product library. Upload one below, or approve a revision under{" "}
                  <Link to="/design/packages">Design packages</Link> first — the
                  floor works from the drawing, and an unapproved one is how the
                  wrong revision gets cut.
                </div>
              ) : (
                <>
                  <div className="field-row">
                    <Field
                      label={fromPackage.designs ? "This order's drawing" : "Start from an approved drawing"}
                      hint={fromPackage.designs ? undefined : "None is in this order's package yet. A change uploaded later becomes this order's own drawing; the library one is never altered."}
                    >
                      <Select
                        value={packageId}
                        onChange={(e) => {
                          setPackageId(e.target.value);
                          setRevisionId("");
                        }}
                        options={designs.map((d) => ({
                          value: d._id,
                          label: `${d.number || d.code} — ${d.title}${customerOf(d)}${scopeOf(d)}`,
                        }))}
                      />
                    </Field>
                    <Field
                      label="Revision"
                      hint="Only approved revisions are listed."
                    >
                      <Select
                        value={revisionId}
                        onChange={(e) => setRevisionId(e.target.value)}
                        disabled={!selectedPackage}
                        options={(selectedPackage?.revisions || []).map(
                          (r) => ({
                            value: r._id,
                            label: `Rev ${r.revisionNo}${r.effectiveDate ? ` · ${fmtDate(r.effectiveDate)}` : ""}`,
                          }),
                        )}
                      />
                    </Field>
                    <button
                      className="btn btn-signal"
                      style={{ alignSelf: "end" }}
                      disabled={busy || !revisionId}
                      onClick={() =>
                        save(
                          {
                            designPackageId: packageId,
                            designRevisionId: revisionId,
                          },
                          "Drawing attached",
                        )
                      }
                    >
                      Attach
                    </button>
                  </div>
                </>
              ))}

            {designAttached && (
              <dl className="kv" style={{ marginTop: 8 }}>
                <dt>Package</dt>
                <dd>
                  <Link to={`/design/packages/${wo.designPackage?._id}`}>
                    {wo.designPackage?.code} — {wo.designPackage?.title}
                  </Link>
                </dd>
                <dt>Revision</dt>
                <dd>
                  {wo.designRevisionNo}{" "}
                  <StatusPill value={wo.designRevision?.status} />
                </dd>
                <dt>Attached</dt>
                <dd>{fmtDate(wo.designAttachedAt)}</dd>
              </dl>
            )}
          </Panel>

          <Panel title="Drawings and specifications on this work order">
            <FileUpload
              category="design"
              entityType="WorkOrder"
              entityId={id}
              existing={files || []}
              onUploaded={reloadFiles}
            />
          </Panel>
        </div>

        {/* ------------------------------- Rail -------------------------------- */}
        <div className="stack">
          <Panel title="Where this stands">
            <ol className="s-steps">
              <StepRow
                done
                label="Order confirmed"
                meta={wo.salesOrder?.number}
              />
              <StepRow
                done
                label="Work order opened"
                meta={fmtDate(wo.createdAt)}
              />
              <StepRow
                done={bomAttached}
                label="BOM attached"
                meta={
                  bomAttached
                    ? `${bomView?.bom?.label || `v${wo.bomVersion}`} · ${wo.components.length} components`
                    : "pending"
                }
              />
              <StepRow
                done={designAttached || !designNeeded}
                label="Drawing attached"
                meta={
                  designAttached
                    ? `${bomView?.design?.number ? `${bomView.design.number} · ` : ""}Rev ${wo.designRevisionNo}`
                    : designNeeded
                      ? "pending"
                      : "not required"
                }
              />
              {/*
                The chain, in the order the plant actually works it.

                "Moved to production" used to sit here, between the drawing and
                the store's check — which read as though the work order reached
                the floor before anyone had looked at stock. It is a paperwork
                step, not a physical one, so it has moved down to where it
                belongs: production starts when material has been issued.
              */}
              <StepRow
                done={Boolean(wo.materialCheckedAt)}
                label="Store material check"
                meta={
                  wo.materialCheckedAt
                    ? `${fmtDate(wo.materialCheckedAt)} · ${stageLabel(wo.materialStatus)}`
                    : "pending"
                }
              />
              {/*
                Counted from the components, not read from materialStatus.

                This said "pending" on a work order with most of its material
                already on the floor, because it waited for materialStatus to
                reach ISSUED — which needs every one of 93 lines to owe nothing.
                One line short of that and the step read as though nothing had
                happened. The count says what actually happened.
              */}
              <StepRow
                done={issue.total > 0 && issue.complete === issue.total}
                label="Store issued material"
                meta={
                  issue.total === 0
                    ? "no BOM lines"
                    : issue.complete === issue.total
                      ? `all ${issue.total} lines`
                      : issue.started > 0
                        ? `${issue.complete} of ${issue.total} lines · ${issue.total - issue.complete} still owed`
                        : "pending"
                }
              />
              <StepRow
                done={Boolean(wo.actualStart)}
                label="Production started"
                meta={
                  wo.actualStart
                    ? `${fmtDate(wo.actualStart)} · ${wo.producedQty || 0} of ${wo.quantity} built`
                    : "pending"
                }
              />
              <StepRow
                done={Boolean(wo.actualEnd)}
                label="Production complete"
                meta={
                  wo.actualEnd
                    ? `${fmtDate(wo.actualEnd)} · ${wo.producedQty || 0} built`
                    : wo.actualStart
                      ? "on the floor"
                      : "pending"
                }
              />
              <StepRow
                done={Boolean(wo.qcApprovedAt)}
                label="Quality and PDI"
                meta={
                  wo.qcApprovedAt
                    ? fmtDate(wo.qcApprovedAt)
                    : wo.sentToInspectionAt
                      ? "with quality"
                      : "pending"
                }
              />
              <StepRow
                done={wo.productionStage === "CLOSED"}
                label="Dispatch"
                meta={
                  wo.productionStage === "CLOSED"
                    ? "closed"
                    : wo.invoiceNumber
                      ? (wo.salesOrder?.dispatchDecision === "YES" || wo.salesRelease === "YES" ? "released — dispatch on the right" : "awaiting the sales release")
                      : "pending"
                }
                last
              />
            </ol>
          </Panel>

          {/*
            Start, complete, and on to quality — on this screen as well as the
            Production module's. It lived only there, so a planner working
            the chain from Plant flow had no way to move a work order past
            "material issued" without switching modules to find the button.
          */}
          <WorkOrderTail
            workOrderId={id}
            stage={wo.productionStage}
            onChanged={reload}
          />

          <Panel title="Work order">
            <dl className="kv">
              <dt>Item</dt>
              <dd>
                <ItemCell item={wo.item} />
              </dd>
              <dt>Quantity</dt>
              <dd className="cell-num">{fmtNum(wo.quantity)}</dd>
              <dt>Priority</dt>
              <dd>{wo.priority}</dd>
              <dt>Needed by</dt>
              <dd>{fmtDate(wo.requiredBy)}</dd>
              <dt>Issue store</dt>
              <dd>
                {wo.warehouseSource
                  ? `${wo.warehouseSource.code} — ${wo.warehouseSource.name}`
                  : "—"}
              </dd>
              <dt>Customer PO</dt>
              <dd>{wo.customerPoNumber || "—"}</dd>
              <dt>Cost so far</dt>
              <dd className="cell-num">{fmtMoney(wo.totalCost)}</dd>
            </dl>
          </Panel>

          {(wo.materialRequests || []).length > 0 && (
            <Panel title="Requisitions raised" padded={false}>
              <table className="grid-table">
                <tbody>
                  {wo.materialRequests.map((mr) => (
                    <tr key={mr._id}>
                      <td>
                        <Link
                          className="mono"
                          to={`/workflow/requisitions/${mr._id}`}
                        >
                          {mr.number}
                        </Link>
                      </td>
                      <td>
                        <StatusPill value={PR_STATUS[mr.status] || mr.status} tone={PR_TONE[mr.status]} />
                      </td>
                      <td className="muted">
                        {(mr.procurementStatus || "NOT_STARTED").toLowerCase().replace(/_/g, " ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          )}

          {(wo.stageHistory || []).length > 0 && (
            <Panel title="History">
              <ul className="timeline">
                {[...wo.stageHistory].reverse().map((h, i) => (
                  <li className="timeline__node" key={i}>
                    <span className="timeline__dot timeline__dot--ok" />
                    <div className="timeline__title">{stageLabel(h.to)}</div>
                    <div className="timeline__meta">
                      {fmtDate(h.at)}
                      {h.note ? ` · ${h.note}` : ""}
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}

function StepRow({ done, label, meta, last }) {
  return (
    <li className={`s-step ${done ? "s-step--approved" : "s-step--pending"}`}>
      <span className="s-step__marker" />
      <div className="s-step__head">
        <strong>{label}</strong>
        <span className="s-step__meta">{meta}</span>
      </div>
      {!last && <span aria-hidden />}
    </li>
  );
}
