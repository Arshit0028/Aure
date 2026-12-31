import { Fragment, useEffect, useMemo, useState } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  RefreshCw,
  ShoppingCart,
  AlertTriangle,
  PackageCheck,
  PackageMinus,
  PackagePlus,
  ChevronRight,
  ChevronDown,
  Layers,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { patch } from "../../api/client.js";
import {
  refreshMaterialCheck,
  raiseRequisition,
  issueMaterial,
} from "../../api/workflowApi.js";
import {
  PageHeader,
  Panel,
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
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { CalcBreakdown, ReconciliationBanner } from "../../components/MaterialCalc.jsx";
import "../../styles/material-plan.css";

/* Quantities to the ledger's four places — never shortened on screen (0.334 KG is not 0.33). */
const qn = (v) => fmtNum(v, 4);
/* One key per opened issue dialog: a retried or double-sent post is answered once (middleware/idempotency.js). */
const newKey = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

/**
 * The store's screen.
 *
 * It answers one question per BOM component: can I cover this from the shelf?
 *
 * "Free" is on hand minus reserved, not on hand — stock earmarked for another
 * released work order is not available to this one, and a check that ignores
 * that raises a requisition which gets cancelled a day later. Quantity already
 * on an open requisition is netted off too, so opening this screen twice does
 * not produce two requisitions for the same shortfall.
 *
 * The requisition quantities are editable before submission, because a
 * storekeeper routinely rounds a 3.4 m shortfall up to a 6 m bar — that is how
 * the material is sold, and forcing the exact figure just means someone edits
 * the purchase order later instead.
 */

const STATUS_CHIP = {
  AVAILABLE: "s-chip--good",
  ON_ORDER: "s-chip--info",
  SHORTAGE: "s-chip--bad",
};

/*
 * A BOM line's identity is its own component id, not its item.
 *
 * The same item can sit on a BOM twice — GI WASHER 12MM at 0.25 KG and again
 * at 1.5 KG, for two different assemblies. Keying by item gave both lines one
 * React key (the "two children with the same key" warning), one input in the
 * issue dialog, and one entry in the request — so the 1.5 KG line could never
 * be issued, and the dialog showed the other line's "0 still needs" beside a
 * 1.5 prefill, flagged red as over-issue on a line that was genuinely owed.
 *
 * Falls back to the item id for rows from an older backend that does not send
 * componentId, so the screen still works while the two halves are out of step.
 */
const rowKey = (row) => String(row.componentId || row.item._id);

export default function StoreMaterialCheck() {
  const { id } = useParams();
  const {
    data: check,
    loading,
    reload,
  } = useResource(`/workflow/work-orders/${id}/material-check`);
  /*
   * The stores material can come out of.
   *
   * Up here with the other hooks, and not beside the dialog that uses it.
   * It sat below the `if (loading || !check) return` on line 113, so the first
   * render bailed out before reaching it and every later render ran one hook
   * more than the last — which is exactly what React means by "rendered more
   * hooks than during the previous render". Hooks cannot live after a
   * conditional return, however naturally they read there.
   *
   * FG and quarantine are excluded: those hold output, not the material that
   * goes into it.
   */
  const { data: stores } = useResource("/masters/warehouses", {
    type: "RAW,GENERAL,STORES",
  });

  const { data: issues, reload: reloadIssues } = useResource(
    `/workflow/work-orders/${id}/material-issues`,
  );
  /* The requirement against the locked BOM revision — the same check that gates release. */
  const { data: recon, reload: reloadRecon } = useResource(
    `/workflow/work-orders/${id}/reconciliation`,
  );
  const [openRow, setOpenRow] = useState({});
  const [issueKey, setIssueKey] = useState(null);

  const [issuing, setIssuing] = useState(null); // 'ISSUE' | 'RETURN'
  const [issueQty, setIssueQty] = useState({});
  const [override, setOverride] = useState("");
  const [raising, setRaising] = useState(false);
  const [qty, setQty] = useState({});
  const [meta, setMeta] = useState({
    requiredBy: "",
    priority: "NORMAL",
    remarks: "",
  });
  const [busy, setBusy] = useState(false);
  const [sourceStore, setSourceStore] = useState("");

  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();

  const mayRefresh = can("inventory.post", "inventory.update", "admin.update");
  /* Only Store (inventory.post) can issue or return material against a work order — never Production. */
  const mayIssue = can("inventory.post");
  /* The store raises the PR for a shortage; purchase works it. */
  const mayRequisition = can(
    "inventory.create",
    "inventory.update",
    "admin.update",
  );

  const shortages = useMemo(
    () => (check?.rows || []).filter((r) => r.shortageQty > 0),
    [check],
  );

  /* Seed the editable quantities from the computed shortfall whenever the check
     is re-run, but keep anything the user has already typed. */
  useEffect(() => {
    if (!shortages.length) return;
    setQty((prev) => {
      const next = { ...prev };
      for (const row of shortages) {
        const key = rowKey(row);
        if (next[key] == null) next[key] = String(row.shortageQty);
      }
      return next;
    });
  }, [shortages]);

  if (loading || !check) return <Skeleton height={340} />;

  const wo = check.workOrder;

  const doRefresh = async () => {
    setBusy(true);
    try {
      await refreshMaterialCheck(id);
      reload();
    } catch (err) {
      toast.error(err.message || "Could not refresh availability");
    } finally {
      setBusy(false);
    }
  };

  /*
   * Opens the dialog with the quantities already filled in.
   *
   * A storekeeper issuing against a 93-line BOM was typing the same number the
   * screen was already showing them, ninety-three times, and every one of those
   * is a chance to fat-finger a decimal. The BOM says what the job needs; the
   * default should be that, and the typing should be the exception.
   *
   * Issue defaults to what is still outstanding. Return defaults to the excess
   * where there is one and nothing otherwise — the common reason to open a
   * return is to put back what went out over, and pre-filling the whole issued
   * quantity would invite somebody to return a job's entire material.
   */
  const openIssueDialog = (direction) => {
    const prefill = {};
    for (const row of check?.rows || []) {
      const key = rowKey(row);
      const qty = direction === "RETURN" ? row.excessQty : row.outstandingQty;
      if (qty > 0) prefill[key] = String(qty);
    }
    setIssueQty(prefill);
    setIssueKey(newKey());
    setIssuing(direction);
  };

  const doIssue = async () => {
    setBusy(true);
    try {
      /* Each entry names its BOM line, so the server never has to guess which
         of two identical items an issue was meant for. */
      const byKey = new Map((check?.rows || []).map((r) => [rowKey(r), r]));
      const lines = Object.entries(issueQty)
        .map(([key, quantity]) => {
          const row = byKey.get(key);
          return {
            item: row ? String(row.item._id) : key,
            component: row?.componentId,
            quantity: Number(quantity),
          };
        })
        .filter((l) => l.quantity > 0);
      if (!lines.length) {
        toast.error("Enter a quantity on at least one component");
        return;
      }

      /*
       * The store is sent with the issue.
       *
       * It used to be read only from the work order, and nothing could set it
       * there — so a work order raised from the order screen, which does not
       * ask for one, refused every issue with "set a source warehouse on it
       * first", pointing at a field no screen exposed.
       */
      const warehouse =
        wo.warehouseSource?._id || wo.warehouseSource || sourceStore;
      if (!warehouse) {
        toast.error("Choose the store this comes out of.");
        return;
      }

      await issueMaterial(id, {
        lines,
        warehouse,
        direction: issuing,
        overrideReason: override || undefined,
      }, issueKey);

      /* Remember it on the work order so the next issue does not ask again,
         and the material check reads against the same store. */
      if (!wo.warehouseSource && sourceStore) {
        try {
          await patch(`/workflow/work-orders/${id}/source-warehouse`, {
            warehouse: sourceStore,
          });
        } catch {
          /* The issue is already posted; failing to remember the store is not
             worth telling the storekeeper about. It will ask again, that is all. */
        }
      }
      toast.success(
        issuing === "ISSUE"
          ? "Material issued and stock updated"
          : "Material returned to store",
      );
      setIssuing(null);
      setIssueQty({});
      setOverride("");
      setIssueKey(null);
      reload();
      reloadIssues();
      reloadRecon();
    } catch (err) {
      toast.error(err.message || "Could not post the movement");
    } finally {
      setBusy(false);
    }
  };

  /* send: raise it and send it to the purchase desk in the same act; otherwise it is saved as a draft. */
  const doRaise = async (send = true) => {
    setBusy(true);
    try {
      const lines = shortages
        .map((row) => ({
          item: row.item._id,
          quantity: Number(qty[rowKey(row)]),
        }))
        .filter((l) => l.quantity > 0);

      if (!lines.length) {
        toast.error("Enter a quantity on at least one short line");
        return;
      }

      const { data } = await raiseRequisition(id, {
        lines,
        requiredBy: meta.requiredBy || undefined,
        priority: meta.priority,
        remarks: meta.remarks || undefined,
        send,
      });
      /* Worded from what the server did, not from what was asked. */
      if (data.status === "PENDING_APPROVAL") toast.success(`${data.number} raised and sent to purchase`);
      else toast.warn(`${data.number} saved as a draft`, "Purchase does not have it until it is sent.");
      setRaising(false);
      navigate(`/inventory/purchase-requisitions/${data._id}`);
    } catch (err) {
      toast.error(err.message || "Could not raise the requisition");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Store · material check"
        title={wo.number}
        subtitle={
          `BOM v${wo.bomVersion ?? "—"}` +
          (wo.designRevisionNo ? ` · drawing rev ${wo.designRevisionNo}` : "") +
          (check.warehouse
            ? ` · ${check.warehouse.code} ${check.warehouse.name}`
            : "") +
          (wo.requiredBy ? ` · needed ${fmtDate(wo.requiredBy)}` : "")
        }
        actions={
          <>
            <Link className="btn btn-ghost" to={`/workflow/work-orders/${id}`}>
              Work order
            </Link>
            {recon?.salesOrder && (
              <Link className="btn btn-ghost" to={`/workflow/orders/${recon.salesOrder}/materials`}>
                <Layers size={14} /> Order plan
              </Link>
            )}
            {mayRefresh && (
              <button
                className="btn btn-ghost"
                disabled={busy}
                onClick={doRefresh}
              >
                <RefreshCw size={14} /> Re-check stock
              </button>
            )}
            {mayIssue && (
              <>
                <button
                  className="btn btn-ghost"
                  onClick={() => openIssueDialog("RETURN")}
                >
                  <PackagePlus size={14} /> Return
                </button>
                <button
                  className="btn btn-signal"
                  onClick={() => openIssueDialog("ISSUE")}
                >
                  <PackageMinus size={14} /> Issue material
                </button>
              </>
            )}
            {mayRequisition && shortages.length > 0 && (
              <button
                className="btn btn-signal"
                onClick={() => setRaising(true)}
              >
                <ShoppingCart size={14} /> Raise requisition
              </button>
            )}
          </>
        }
      />

      <div className="grid-kpi" style={{ marginBottom: 14 }}>
        <Kpi label="Components" value={fmtNum(check.summary.components, 0)} />
        <Kpi
          label="Lines issued"
          value={`${fmtNum(check.summary.issuedLines || 0, 0)}/${fmtNum(check.summary.components, 0)}`}
          tone={check.summary.outstandingLines ? undefined : "good"}
        />
        <Kpi
          label="Short"
          value={fmtNum(check.summary.shortages, 0)}
          tone={check.summary.shortages ? "bad" : "good"}
        />
        <Kpi
          label="Shortfall value"
          value={fmtMoney(check.summary.shortageValue)}
        />
        <Kpi
          label="Checked"
          value={
            check.summary.checkedAt
              ? fmtDate(check.summary.checkedAt)
              : "not yet"
          }
        />
      </div>

      <ReconciliationBanner recon={recon} workOrderId={id} compact />

      {shortages.length > 0 && (
        <div className="banner tone-risk" style={{ marginBottom: 14 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>
              {shortages.length} component(s) cannot be covered from stock.
            </strong>{" "}
            Raise a requisition against this work order — it carries the BOM as
            its specification, so the buyer can quote without asking what it is
            for.
          </div>
        </div>
      )}

      {shortages.length === 0 && (
        <div className="banner tone-ok" style={{ marginBottom: 14 }}>
          <PackageCheck size={16} />
          <div>
            Everything on this BOM is covered by free stock or already on order.
            Production can release the work order from the{" "}
            <Link to={`/production/work-orders/${id}`}>work-order screen</Link>,
            which is where the reservation is made.
          </div>
        </div>
      )}

      {check.summary?.overIssued > 0 && (
        <div className="s-nudge s-nudge--bad">
          <strong>
            {check.summary.overIssued} component
            {check.summary.overIssued === 1 ? " has" : "s have"} more issued
            than the BOM asked for
            {check.summary.overIssuedValue > 0
              ? ` — about ${fmtMoney(check.summary.overIssuedValue)} of material`
              : ""}
            .
          </strong>{" "}
          That is allowed and nothing is blocked, but it stays flagged until it
          is returned.
        </div>
      )}

      <Panel title="BOM against stock" padded={false}>
        {check.rows.length === 0 ? (
          <div style={{ padding: 24 }}>
            <EmptyState
              title="No components"
              body="This work order has no BOM attached yet."
            />
          </div>
        ) : (
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Component</th>
                  <th className="right">BOM needs</th>
                  <th className="right">Issued</th>
                  <th className="right">Remaining</th>
                  <th className="right">On hand</th>
                  <th className="right">Reserved</th>
                  <th className="right">Free</th>
                  <th className="right">On order</th>
                  <th className="right">Short</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {check.rows.map((row) => (
                  /* Red until the excess comes back. Not an error state — the
                     material went out on purpose — but it stays visible so it
                     is returned rather than quietly absorbed into the job. */
                  <Fragment key={rowKey(row)}>
                  <tr
                    className={row.excessQty > 0 ? "is-over" : undefined}
                  >
                    <td>
                      <button
                        type="button"
                        className="mp-toggle"
                        aria-expanded={Boolean(openRow[rowKey(row)])}
                        title="How this requirement was worked out, and what has moved against it"
                        onClick={() => setOpenRow({ ...openRow, [rowKey(row)]: !openRow[rowKey(row)] })}
                      >
                        {openRow[rowKey(row)] ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                        <ItemCell item={row.item} />
                      </button>
                      {row.isCritical && (
                        <span
                          className="s-chip s-chip--sm s-chip--warn"
                          style={{ marginLeft: 6 }}
                        >
                          critical
                        </span>
                      )}
                      {row.fifoBatches?.length > 0 && (
                        <div className="cr-small" title="Issues draw the oldest batch first (FIFO)">
                          Issue from <span className="mono-xs"><b>{row.fifoBatches[0].batchNo || "unbatched"}</b></span> ({fmtNum(row.fifoBatches[0].quantity)})
                          {row.fifoBatches.length > 1 ? `, then ${row.fifoBatches.slice(1).map((b) => b.batchNo || "unbatched").join(", ")}` : ""}
                        </div>
                      )}
                      <div className="muted" style={{ fontSize: 12 }}>
                        {row.leadTimeDays
                          ? ` · ${row.leadTimeDays} day lead`
                          : ""}
                        {row.preferredSupplier?.name
                          ? ` · usually ${row.preferredSupplier.name}`
                          : ""}
                      </div>
                    </td>
                    <td className="right cell-num">
                      {qn(row.requiredQty)} {row.uom || ""}
                    </td>
                    <td className="right cell-num">
                      {qn(row.netIssuedQty ?? row.issuedQty)}
                      {row.returnedQty > 0 && (
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          {qn(row.issuedQty)} out, {qn(row.returnedQty)}{" "}
                          back
                        </div>
                      )}
                      {row.excessQty > 0 && (
                        <div className="qty-over">
                          {qn(row.excessQty)} over the BOM
                        </div>
                      )}
                    </td>
                    <td className="right cell-num">
                      {(row.remainingQty ?? row.outstandingQty) > 0 ? (
                        <span className="mp-remaining">{qn(row.remainingQty ?? row.outstandingQty)}</span>
                      ) : (
                        <span className="mp-done">done</span>
                      )}
                    </td>
                    <td className="right cell-num">{qn(row.onHandQty)}</td>
                    <td className="right cell-num muted">
                      {qn(row.reservedQty)}
                    </td>
                    <td className="right cell-num">
                      <strong>{qn(row.freeQty)}</strong>
                    </td>
                    <td className="right cell-num muted">
                      {row.onRequestQty ? qn(row.onRequestQty) : "—"}
                    </td>
                    <td className="right cell-num">
                      {row.shortageQty > 0 ? (
                        <strong className="tone-risk">
                          {qn(row.shortageQty)}
                        </strong>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      <span
                        className={`s-chip ${STATUS_CHIP[row.status] || "s-chip--neutral"}`}
                      >
                        {row.status.toLowerCase().replace(/_/g, " ")}
                      </span>
                    </td>
                  </tr>
                  {openRow[rowKey(row)] && (
                    <tr className="mp-sub">
                      <td colSpan={10}>
                        <CalcBreakdown calc={row.calc} uom={row.uom} requiredQty={row.requiredQty} />
                        <ComponentMoves row={row} issues={issues} />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {(issues || []).length > 0 && (
        <Panel title="Material movements" padded={false}>
          <table className="grid-table">
            <thead>
              <tr>
                <th>Note</th>
                <th>Direction</th>
                <th>Items and batches (FIFO)</th>
                <th>Store</th>
                <th>Posted</th>
                <th>By</th>
              </tr>
            </thead>
            <tbody>
              {issues.map((m) => (
                <tr key={m._id}>
                  <td className="cell-key mono">{m.number}</td>
                  <td>
                    <span
                      className={`s-chip ${m.direction === "RETURN" ? "s-chip--warn" : "s-chip--info"}`}
                    >
                      {m.direction.toLowerCase()}
                    </span>
                  </td>
                  <td>
                    {(m.lines || []).map((l, i) => (
                      <div key={i} className="cr-small">
                        <b>{l.item?.name || l.item?.sku || "Item"}</b> × {fmtNum(l.quantity)}
                        {" — "}
                        <span className="mono-xs">
                          {(l.batchesUsed || []).length
                            ? l.batchesUsed.map((b) => `${b.batchNo || "unbatched"}${l.batchesUsed.length > 1 ? ` (${fmtNum(b.quantity)})` : ""}`).join(", ")
                            : l.batchNo || "batch not recorded"}
                        </span>
                      </div>
                    ))}
                  </td>
                  <td>{m.warehouse ? `${m.warehouse.code}` : "—"}</td>
                  <td>{fmtDate(m.postedAt)}</td>
                  <td>{m.postedBy?.name || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {/* ------------------------------ Issue material ---------------------------- */}
      <Modal
        open={Boolean(issuing)}
        onClose={() => setIssuing(null)}
        title={
          issuing === "RETURN"
            ? `Return material from ${wo.number}`
            : `Issue material to ${wo.number}`
        }
        footer={
          <>
            <button className="btn" onClick={() => setIssuing(null)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy}
              onClick={doIssue}
            >
              {busy
                ? "Posting…"
                : issuing === "RETURN"
                  ? "Return and post"
                  : "Issue and post"}
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          {issuing === "RETURN"
            ? "Material coming back from the floor. It re-enters stock at the cost it left at."
            : "This writes to the stock ledger the moment you post it. Free stock is what is on hand less anything reserved for another job."}
        </p>

        {/* Only when the work order has no store of its own. Asking every time
            would be noise; asking once, here, is the one moment it matters. */}
        {!wo.warehouseSource && (
          <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
            <label style={{ display: "block" }}>
              <strong style={{ display: "block", marginBottom: 4 }}>
                Which store does this come out of?
              </strong>
              <span
                className="hint"
                style={{ display: "block", marginBottom: 6 }}
              >
                This work order has no issuing store set. Choosing one here
                saves it, so it only asks once.
              </span>
              <select
                className="input"
                value={sourceStore}
                onChange={(e) => setSourceStore(e.target.value)}
              >
                <option value="">Select a store…</option>
                {(stores || []).map((w) => (
                  <option key={w._id} value={w._id}>
                    {w.code} — {w.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        <table className="grid-table">
          <thead>
            <tr>
              <th>Component</th>
              <th className="right">
                {issuing === "RETURN" ? "Issued" : "BOM still needs"}
              </th>
              <th className="right">Free stock</th>
              <th className="right">Quantity</th>
            </tr>
          </thead>
          <tbody>
            {check.rows.map((row) => {
              const key = rowKey(row);
              /* A return can only give back what the job is actually holding —
                 net of anything already returned, not the running total that
                 has ever gone out. */
              const cap =
                issuing === "RETURN" ? row.netIssuedQty : row.outstandingQty;

              const typed = Number(issueQty[key] ?? 0);
              /*
               * How far past the BOM this line would go once posted.
               *
               * Counted against what is already over, not just what is being
               * typed — a line 5 over from yesterday is still 5 over before
               * anyone touches it today, and the storekeeper should see that
               * rather than a clean slate.
               */
              const over =
                issuing === "RETURN"
                  ? Math.max(0, row.excessQty - typed)
                  : Math.max(
                      0,
                      row.excessQty + Math.max(0, typed - row.outstandingQty),
                    );

              return (
                <tr key={key} className={over > 0 ? "is-over" : undefined}>
                  <td>
                    <ItemCell item={row.item} />
                    {row.fifoBatches?.length > 0 && (
                      <div className="muted cr-small">FIFO: {row.fifoBatches.map((b) => `${b.batchNo || "unbatched"} (${fmtNum(b.quantity)})`).join(" → ")}</div>
                    )}
                  </td>
                  <td className="right cell-num">
                    {fmtNum(cap)} {row.uom || ""}
                    {row.excessQty > 0 && (
                      <div className="qty-over">
                        {fmtNum(row.excessQty)} over already
                      </div>
                    )}
                  </td>
                  <td className="right cell-num">{fmtNum(row.freeQty)}</td>
                  <td className="right">
                    <input
                      className={`input num-input${over > 0 ? " is-over" : ""}`}
                      style={{ width: 110, height: 28 }}
                      type="number"
                      min="0"
                      step="any"
                      value={issueQty[key] ?? ""}
                      onChange={(e) =>
                        setIssueQty({ ...issueQty, [key]: e.target.value })
                      }
                      aria-invalid={over > 0}
                    />
                    {/* Red, and not blocked. A storekeeper cutting a 6-metre
                        length off a bar sends the offcut with it; refusing that
                        makes them write down a quantity that is not true. */}
                    {over > 0 && (
                      <div className="qty-over">
                        {fmtNum(over)} {row.uom || ""} over the BOM
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {issuing === "ISSUE" && (
          <Field
            label="Override reason"
            hint="Only needed when issuing more than the BOM asks for — a re-cut after scrap, say. Stored on the audit trail."
          >
            <TextInput
              value={override}
              onChange={(e) => setOverride(e.target.value)}
              placeholder="e.g. re-cut after two frames scrapped"
            />
          </Field>
        )}
      </Modal>

      {/* --------------------------- Raise requisition --------------------------- */}
      <Modal
        open={raising}
        onClose={() => setRaising(false)}
        title={`Purchase requisition against ${wo.number}`}
        footer={
          <>
            <button className="btn" onClick={() => setRaising(false)}>
              Cancel
            </button>
            <button className="btn btn-ghost" disabled={busy} onClick={() => doRaise(false)} title="Keep it with the store for now — purchase will not see it until it is sent">
              Save as draft
            </button>
            <button
              className="btn btn-signal"
              disabled={busy}
              onClick={() => doRaise(true)}
            >
              Raise and send to purchase
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          Quantities default to the exact shortfall. Round them up if that is
          how the material is bought — a 6 m bar for a 3.4 m need is a
          purchasing decision, not an error.
        </p>

        <table className="grid-table" style={{ marginBottom: 12 }}>
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Short by</th>
              <th className="right">Requisition qty</th>
            </tr>
          </thead>
          <tbody>
            {shortages.map((row) => {
              const key = rowKey(row);
              return (
                <tr key={key}>
                  <td>
                    <ItemCell item={row.item} />
                    {row.fifoBatches?.length > 0 && (
                      <div className="muted cr-small">FIFO: {row.fifoBatches.map((b) => `${b.batchNo || "unbatched"} (${fmtNum(b.quantity)})`).join(" → ")}</div>
                    )}
                  </td>
                  <td className="right cell-num">
                    {fmtNum(row.shortageQty)} {row.uom || ""}
                  </td>
                  <td className="right">
                    <input
                      className="input num-input"
                      style={{ width: 110, height: 28 }}
                      type="number"
                      min="0"
                      step="any"
                      value={qty[key] ?? ""}
                      onChange={(e) =>
                        setQty({ ...qty, [key]: e.target.value })
                      }
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <div className="field-row">
          <Field label="Needed by">
            <TextInput
              type="date"
              value={meta.requiredBy}
              onChange={(e) => setMeta({ ...meta, requiredBy: e.target.value })}
            />
          </Field>
          <Field label="Priority">
            <Select
              value={meta.priority}
              onChange={(e) => setMeta({ ...meta, priority: e.target.value })}
              options={["LOW", "NORMAL", "HIGH", "URGENT"].map((v) => ({
                value: v,
                label: v,
              }))}
            />
          </Field>
        </div>
        <Field
          label="Note for the buyer"
          hint="Grade, finish, acceptable substitutes — anything that changes what they should ask for."
        >
          <TextArea
            rows={3}
            value={meta.remarks}
            onChange={(e) => setMeta({ ...meta, remarks: e.target.value })}
          />
        </Field>
      </Modal>
    </>
  );
}

/** Issues and returns that moved against one BOM line (by its component id; older issues by item). */
function ComponentMoves({ row, issues }) {
  const moves = [];
  for (const m of issues || []) {
    for (const l of m.lines || []) {
      const sameLine = l.component ? String(l.component) === String(row.componentId) : String(l.item?._id || l.item) === String(row.item._id);
      if (sameLine) moves.push({ number: m.number, direction: m.direction, quantity: l.quantity, at: m.postedAt, by: m.postedBy?.name });
    }
  }
  if (!moves.length) return <div className="mp-calc__note">Nothing issued against this line yet.</div>;
  return (
    <ul className="mp-moves" aria-label="Movements against this line">
      {moves.map((m, i) => (
        <li key={i}>
          <span className="mono">{m.number}</span> · {m.direction === "RETURN" ? "returned" : "issued"} {qn(m.quantity)} {row.uom || ""} · {fmtDate(m.at)}{m.by ? ` · ${m.by}` : ""}
        </li>
      ))}
    </ul>
  );
}

function Kpi({ label, value, tone }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div
        className={`kpi-value${tone === "bad" ? " tone-risk" : tone === "good" ? " tone-ok" : ""}`}
      >
        {value}
      </div>
    </div>
  );
}
