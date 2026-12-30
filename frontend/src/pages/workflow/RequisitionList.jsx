import { lazy, Suspense, useEffect, useState } from "react";
import { useProcurementDesk, PR_STATUS, PR_TONE } from "./procurementDesk.js";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Plus, Trash2, Send, RefreshCw, UserCheck, CircleAlert, Camera } from "lucide-react";
import AssignBuyer from "./AssignBuyer.jsx";
import { useResource } from "../../api/hooks.js";
import { get, post } from "../../api/client.js";
import ItemPicker from "../../components/ItemPicker.jsx";

const PhotoRequisitionModal = lazy(() => import("./PhotoRequisitionModal.jsx"));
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
} from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";

/**
 * Purchase requisitions, as a screen in their own right.
 *
 * Most of them are born on a work order's material check, and those are better
 * raised there — the shortfall is already computed and the BOM travels with it.
 * But a store buys plenty no BOM ever asked for: consumables, tooling, a
 * replacement hand-drill. Routing that through a fake work order to satisfy the
 * software is worse than giving it a front door, so this screen has one, and it
 * takes the same approval path as a BOM-driven requisition.
 *
 * Editing stops the moment a requisition is submitted. What was approved has to
 * stay what was approved, and a line quietly changed afterwards is the reason
 * approval limits stop meaning anything.
 */

const FILTERS = [
  { key: "", label: "All" },
  { key: "DRAFT", label: "Draft" },
  { key: "PENDING_APPROVAL", label: "With purchase" },
  { key: "APPROVED", label: "Accepted" },
  { key: "REJECTED", label: "Rejected" },
];

const emptyLine = () => ({
  key: Math.random().toString(36).slice(2),
  item: "",
  itemObj: null,
  free: null,
  quantity: "",
  remarks: "",
});


/* Purchase desk: whose requisitions. A buyer starts on their own; the manager sees every one. */
const PR_LINES = [
  {code:"TRANSFORMER",name:"Transformer",parent:"TRANSFORMER"},
  {code:"CSS",name:"CSS (Compact Sub-Station)",parent:"TRANSFORMER"},
  {code:"HT_PANEL",name:"HT Panel",parent:"TRANSFORMER"},
  {code:"LT_PANEL",name:"LT Panel",parent:"TRANSFORMER"},
  {code:"BUS_DUCT",name:"Bus Duct",parent:"TRANSFORMER"},
  {code:"MEDICAL",name:"Medical Equipment",parent:"MEDICAL"},
  {code:"POWDER_COATING",name:"Powder Coating",parent:null},
];
const ASSIGNED = [
  { key: "me", label: "My assigned" },
  { key: "", label: "All I can see" },
  { key: "none", label: "Not assigned", manager: true },
];

export default function RequisitionList() {
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [query,setQuery]=useState("");
  useEffect(()=>{const timer=setTimeout(()=>setQuery(search.trim()),350);return()=>clearTimeout(timer);},[search]);
  const [creating, setCreating] = useState(false);
  const [photoOpen, setPhotoOpen] = useState(false);
  /* /workflow/requisitions?new=1 opens the manual requisition; ?photo=1 opens the Groq AI photo scanner. */
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (params.get("new") === "1") { setCreating(true); params.delete("new"); setParams(params, { replace: true }); }
    else if (params.get("photo") === "1") { setPhotoOpen(true); params.delete("photo"); setParams(params, { replace: true }); }
  }, [params, setParams]);
  const [form, setForm] = useState({
    requiredBy: "",
    priority: "NORMAL",
    warehouse: "",
    remarks: "",
    lines: [emptyLine()],
  });
  const [cancelling, setCancelling] = useState(null);
  /* { mr, mode: "submit" | "assign" } — the buyer picker. */
  const [picking, setPicking] = useState(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const { can } = useAuth();
  /* Only the store raises, submits and cancels purchase requisitions. */
  const { desk, prBase } = useProcurementDesk();
  const manager = can("purchase.approve", "admin.update");
  const [assigned, setAssigned] = useState(null);
  /* A buyer opens on My assigned; the purchase manager and the store on everything they can see. */
  const assignedNow = assigned ?? (desk === "purchase" && !manager ? "me" : "");
  const {
    data: rows,
    loading,
    reload,
  } = useResource("/workflow/requisitions", {
    status: status || undefined,
    search: query || undefined,
    assigned: desk === "purchase" ? assignedNow || undefined : undefined,
    limit: 100,
  }, { live: ["MaterialRequest", "PurchaseOrder"] });
  /* How many stand at each step — and the two that wait on nobody: a draft the store has not sent,
     and one sent to the desk with no buyer named. */
  const { data: counts, reload: reloadCounts } = useResource("/workflow/requisitions/counts", null, { live: ["MaterialRequest"] });
  const { data: warehouses } = useResource(
    "/masters/warehouses",
    { limit: 50 },
    { skip: !creating },
  );

  const navigate = useNavigate();
  const toast = useToast();
  const mayCreate = desk === "store" && can("inventory.create", "inventory.update", "admin.update");
  /* Drafts on screen: the store sends them to purchase in one go. Until they are sent, purchase
     cannot accept them or buy against them — which is how work-order requisitions used to sit. */
  const draftRows = (rows || []).filter((r) => ["DRAFT", "REJECTED"].includes(r.status));
  const sendDrafts = async () => {
    setBusy(true);
    try {
      const { data: out } = await post("/workflow/requisitions/send", { ids: draftRows.map((r) => r._id) }, { silent: true });
      const failed = out.results.filter((r) => !r.ok);
      if (out.sent) toast.success(`${out.sent} requisition(s) sent to purchase`);
      if (failed.length) toast.warn(`${failed.length} could not be sent`, failed.map((f) => `${f.number || "one"}: ${f.reason}`).join(" · ").slice(0, 200));
      reload(); reloadCounts();
    } catch (err) { toast.error(err); } finally { setBusy(false); }
  };
  const mayCancel = desk === "store" && can("inventory.update", "inventory.cancel", "admin.update");

  const setLine = (key, patchObj) =>
    setForm((f) => ({
      ...f,
      lines: f.lines.map((l) => (l.key === key ? { ...l, ...patchObj } : l)),
    }));

  const addLine = () =>
    setForm((f) => ({ ...f, lines: [...f.lines, emptyLine()] }));
  const dropLine = (key) =>
    setForm((f) => ({ ...f, lines: f.lines.filter((l) => l.key !== key) }));

  /* Picking an item shows its free stock. A requisition carries no price — the purchase team prices the order. */
  const pickItem = async (key, item) => {
    setLine(key, { item: item?._id || "", itemObj: item, free: null });
    if (!item) return;
    try {
      const { data } = await get(`/masters/items/${item._id}/availability`, form.warehouse ? { warehouse: form.warehouse } : undefined, { silent: true });
      setLine(key, { free: data?.free ?? null });
    } catch { /* stock is a hint, not a requirement */ }
  };
  const lineReady = (l) => Boolean(l.item) && Number(l.quantity) > 0;
  const incomplete = form.lines.some((l) => (l.item || l.quantity) && !lineReady(l));
  /* Division isolation: a general requisition (no work order behind it) is filed under the raiser's
     division. Someone with several chooses; someone with none cannot raise one (GET /access/me). */
  const { data: access } = useResource(creating ? "/access/me" : null, null, { skip: !creating, quiet: true });
  const divisionChoices = access?.enforced ? access.choices || [] : [];
  const noDivision = Boolean(access?.enforced && !access.all && !(access.divisions || []).length);
  const pickDivision = divisionChoices.length > 0;
  const chosenDivision = divisionChoices.some(d=>d.code===form.division) ? form.division : divisionChoices.some(d=>d.code===access?.primary) ? access.primary : divisionChoices[0]?.code || "";
  const lineOptions = (access?.operationalDivisions || PR_LINES).filter(x=>!x.parent||x.parent===chosenDivision);
  const chosenLine = lineOptions.some(x=>x.code===form.procurementDivision) ? form.procurementDivision : "";
  const canRaise = form.lines.some(lineReady) && !incomplete && !noDivision;

  const create = async () => {
    setBusy(true);
    try {
      if (incomplete) {
        toast.error("Every line needs an item from the item master and a quantity");
        return;
      }
      const lines = form.lines
        .filter(lineReady)
        .map((l) => ({
          item: l.item,
          quantity: Number(l.quantity),
          remarks: l.remarks || undefined,
        }));
      if (!lines.length) {
        toast.error("Add at least one item with a quantity");
        return;
      }

      const { data } = await post(
        "/workflow/requisitions",
        {
          requiredBy: form.requiredBy || undefined,
          priority: form.priority,
          warehouse: form.warehouse || undefined,
          remarks: form.remarks || undefined,
          division: pickDivision ? chosenDivision || undefined : undefined,
          procurementDivision: chosenLine || undefined,
          lines,
        },
        /* silent: the catch below shows a refusal once (it used to appear twice); success is toasted here. */
        { silent: true },
      );

      toast.success(`Requisition ${data.number || ""} raised`.replace("  ", " "));
      setCreating(false);
      setForm({
        requiredBy: "",
        priority: "NORMAL",
        warehouse: "",
        remarks: "",
        lines: [emptyLine()],
      });
      navigate(`${prBase}/${data._id}`);
    } catch (err) {
      toast.error(err.message || "Could not raise the requisition");
    } finally {
      setBusy(false);
    }
  };

  const doCancel = async () => {
    setBusy(true);
    try {
      await post(
        `/workflow/requisitions/${cancelling._id}/cancel`,
        { reason },
        { notify: "Requisition cancelled" },
      );
      setCancelling(null);
      setReason("");
      reload();
    } catch (err) {
      toast.error(err.message || "Could not cancel");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Store · purchase"
        title="Purchase requisitions"
        subtitle="What the plant has asked to buy, and how far each request has got"
        actions={
          <>
            <TextInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Requisition or work order number"
              style={{ width: 240 }}
            />
            <button
              className="btn btn-ghost"
              onClick={reload}
              disabled={loading}
            >
              <RefreshCw size={14} /> Refresh
            </button>
            {mayCreate && (
              <>
                <button
                  className="btn btn-ghost"
                  onClick={() => setPhotoOpen(true)}
                  title="Upload or capture a photo of a store PR slip — Groq AI reads items & quantities, matches or creates Item Master records, assigns a purchaser and sends ERP mail"
                >
                  <Camera size={14} /> Scan PR photo (AI)
                </button>
                <button
                  className="btn btn-signal"
                  onClick={() => setCreating(true)}
                >
                  <Plus size={14} /> New requisition
                </button>
              </>
            )}
          </>
        }
      />

      {desk === "purchase" && (
        <div className="tabs" style={{ marginBottom: 8 }} role="tablist" aria-label="Whose requisitions">
          {ASSIGNED.filter((a) => !a.manager || manager).map((a) => (
            <button key={a.key || "all"} role="tab" aria-selected={assignedNow === a.key} className={`tab${assignedNow === a.key ? " active" : ""}`} style={{ display: "inline-flex", alignItems: "center", gap: 4 }} onClick={() => setAssigned(a.key)}>
              {a.key === "me" && <UserCheck size={13} aria-hidden="true" />}{a.label}
            </button>
          ))}
        </div>
      )}
      <div className="tabs" style={{ marginBottom: 14 }}>
        {FILTERS.map((f) => (
          <button
            key={f.key || "all"}
            className={`tab${status === f.key ? " active" : ""}`}
            onClick={() => setStatus(f.key)}
          >
            {counts && (f.key ? counts.status?.[f.key] : counts.total) ? <b style={{ marginRight: 5, fontVariantNumeric: "tabular-nums" }}>{f.key ? counts.status[f.key] : counts.total}</b> : null}
            {f.label}
          </button>
        ))}
      </div>

      {/* The two states where a requisition waits on nobody. */}
      {desk === "store" && draftRows.length > 0 && mayCreate && (
        <div className="banner tone-warn" role="status" style={{ marginBottom: 12, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <CircleAlert size={15} aria-hidden="true" />
          <span style={{ flex: "1 1 20rem", minWidth: 0 }}>
            <b>{draftRows.length} requisition{draftRows.length === 1 ? " is a draft" : "s are drafts"}</b> — purchase cannot see {draftRows.length === 1 ? "it" : "them"} until sent. Nothing is ordered against a draft.
          </span>
          <button className="btn btn-signal btn--sm" disabled={busy} onClick={sendDrafts}><Send size={13} /> Send {draftRows.length === 1 ? "it" : `all ${draftRows.length}`} to purchase</button>
        </div>
      )}
      {desk === "purchase" && counts?.waitingUnassigned > 0 && manager && (
        <div className="banner tone-warn" role="status" style={{ marginBottom: 12 }}>
          <b>{counts.waitingUnassigned} requisition(s) with no buyer</b> — assign each to someone on the desk, or whoever picks it up reviews it.
        </div>
      )}

      {loading && <Skeleton height={280} />}

      {!loading && (
        <Panel title={`${(rows || []).length} requisition(s)`} padded={false}>
          {(rows || []).length === 0 ? (
            <div style={{ padding: 24 }}>
              <EmptyState
                title="Nothing here"
                body="Requisitions arrive from a work order's material check, or you can raise one by hand for anything the BOM never asked for."
                action={
                  mayCreate ? (
                    <button
                      className="btn btn-signal"
                      onClick={() => setCreating(true)}
                    >
                      New requisition
                    </button>
                  ) : null
                }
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
                    <th>Status</th>
                    <th>Procurement</th>
                    <th>Assigned to</th>
                    <th>Needed by</th>
                    <th className="right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(rows || []).map((mr) => (
                    <tr key={mr._id}>
                      <td
                        className="clickable"
                        onClick={() =>
                          navigate(`${prBase}/${mr._id}`)
                        }
                      >
                        <div className="cell-key mono">{mr.number}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {fmtDate(mr.date)}{mr.procurementDivision && <> · {PR_LINES.find(x=>x.code===mr.procurementDivision)?.name||mr.procurementDivision}</>}
                        </div>
                      </td>
                      <td>
                        {mr.workOrder ? (
                          <Link
                            className="mono"
                            to={`/workflow/work-orders/${mr.workOrder._id}`}
                          >
                            {mr.workOrder.number}
                          </Link>
                        ) : (
                          <span className="muted">
                            {(mr.source || "MANUAL")
                              .toLowerCase()
                              .replace(/_/g, " ")}
                          </span>
                        )}
                        {mr.salesOrder?.number && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            for {mr.salesOrder.number}
                          </div>
                        )}
                      </td>
                      <td className="right cell-num">
                        {mr.lines?.length || 0}
                      </td>
                      <td>
                        <StatusPill value={PR_STATUS[mr.status] || mr.status} tone={PR_TONE[mr.status]} />
                      </td>
                      <td>
                        <span className="s-chip s-chip--neutral">
                          {(mr.procurementStatus || "NOT_STARTED")
                            .toLowerCase()
                            .replace(/_/g, " ")}
                        </span>
                      </td>
                      <td>
                        {mr.assignment?.toName ? <span>{mr.assignment.toName}</span> : <span className="muted">Not assigned</span>}
                        {manager && desk === "purchase" && !["DRAFT", "REJECTED", "CANCELLED", "CLOSED", "COMPLETED"].includes(mr.status) && (
                          <button className="btn btn-sm btn-ghost" style={{ marginLeft: 6 }} onClick={() => setPicking({ mr, mode: "assign" })} title={mr.assignment?.toName ? "Reassign" : "Assign"}>
                            <UserCheck size={12} /> {mr.assignment?.toName ? "Reassign" : "Assign"}
                          </button>
                        )}
                      </td>
                      <td>{fmtDate(mr.requiredBy)}</td>
                      <td className="right">
                        <div
                          className="row"
                          style={{ gap: 6, justifyContent: "flex-end" }}
                        >
                          {["DRAFT", "REJECTED"].includes(mr.status) &&
                            mayCreate && (
                              <button
                                className="btn btn-sm btn-signal"
                                disabled={busy}
                                onClick={() => setPicking({ mr, mode: "submit" })}
                              >
                                <Send size={12} /> Submit
                              </button>
                            )}
                          {["DRAFT", "REJECTED", "PENDING_APPROVAL"].includes(
                            mr.status,
                          ) &&
                            mayCancel && (
                              <button
                                className="btn btn-sm btn-ghost"
                                onClick={() => {
                                  setCancelling(mr);
                                  setReason("");
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            )}
                          <Link
                            className="btn btn-sm btn-ghost"
                            to={`${prBase}/${mr._id}`}
                          >
                            Open
                          </Link>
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

      <AssignBuyer mr={picking?.mr} mode={picking?.mode} open={Boolean(picking)} onClose={() => setPicking(null)} onDone={reload} />

      {/* ------------------------------- Create ------------------------------- */}
      <Modal
        open={creating}
        onClose={() => setCreating(false)}
        title="Raise a purchase requisition"
        width={860}
        footer={
          <>
            <button className="btn" onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button className="btn btn-signal" disabled={busy || !canRaise} onClick={create} title={canRaise ? undefined : noDivision ? "Your account has no division — ask an administrator" : "Pick each item from the item master and enter a quantity"}>
              Raise requisition
            </button>
          </>
        }
      >
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          For material a BOM asks for, raise the requisition from the work
          order's material check instead — it carries the shortfall and the
          specification with it, so the buyer does not have to ask what the
          parts are for.
        </div>

        <div className="field-row">
          <Field label="Needed by">
            <TextInput
              type="date"
              value={form.requiredBy}
              onChange={(e) => setForm({ ...form, requiredBy: e.target.value })}
            />
          </Field>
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
          <Field label="Deliver to store">
            <Select
              value={form.warehouse}
              onChange={(e) => setForm({ ...form, warehouse: e.target.value })}
              options={(warehouses || []).map((w) => ({
                value: w._id,
                label: `${w.code} — ${w.name}`,
              }))}
            />
          </Field>
          {pickDivision && (
            <Field label="Business division" hint="Existing access boundary for the requisition and its PO.">
              <Select
                value={chosenDivision}
                onChange={(e) => setForm({ ...form, division: e.target.value, procurementDivision: "" })}
                options={divisionChoices.map((d) => ({ value: d.code, label: d.name }))}
              />
            </Field>
          )}
          {chosenDivision && <Field label="Procurement division" hint="Product line or shared service. Existing security and order links stay unchanged.">
            <Select value={chosenLine} onChange={e=>setForm({...form,procurementDivision:e.target.value})} options={[{value:"",label:"General / not specified"},...lineOptions.map(x=>({value:x.code,label:x.name}))]} />
          </Field>}
        </div>
        {noDivision && (
          <div className="banner banner--alert" role="alert" style={{ marginTop: 10 }}>
            <strong>Your account has no division</strong> — a requisition with no work order behind it takes
            the division of the person raising it, so it cannot be saved. Ask an administrator to assign your
            division in Setup › Divisions &amp; isolation.
          </div>
        )}

        <div className="eyebrow" style={{ margin: "14px 0 6px" }}>
          Items
        </div>
        <table className="grid-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Quantity</th>
              <th>Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {form.lines.map((l) => (
              <tr key={l.key}>
                <td style={{ minWidth: 300 }}>
                  <ItemPicker
                    value={l.itemObj}
                    onChange={(item) => pickItem(l.key, item)}
                    exclude={form.lines.filter((x) => x.key !== l.key && x.item).map((x) => x.item)}
                    invalid={Boolean(l.quantity) && !l.item}
                  />
                  {l.itemObj && (
                    <span className="pr-line-meta">
                      {l.itemObj.uom?.code ? `UOM ${l.itemObj.uom.code}` : ""}
                      {l.free != null ? ` · ${l.free} free in stock` : ""}
                    </span>
                  )}
                </td>
                <td className="right">
                  <input
                    className="input num-input"
                    style={{ width: 90, height: 28 }}
                    type="number"
                    min="0"
                    step="any"
                    value={l.quantity}
                    onChange={(e) =>
                      setLine(l.key, { quantity: e.target.value })
                    }
                  />
                </td>
                <td>
                  <input
                    className="input"
                    style={{ height: 28 }}
                    value={l.remarks}
                    onChange={(e) =>
                      setLine(l.key, { remarks: e.target.value })
                    }
                  />
                </td>
                <td className="right">
                  {form.lines.length > 1 && (
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => dropLine(l.key)}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="spread" style={{ marginTop: 8 }}>
          <button className="btn btn-sm btn-ghost" onClick={addLine}>
            <Plus size={12} /> Add item
          </button>
          <span className="muted">
            No prices on a requisition — the purchase team prices the order.
          </span>
        </div>

        <Field
          label="Note for the buyer"
          hint="Grade, finish, acceptable substitutes — anything that changes what they should ask for."
        >
          <TextArea
            rows={2}
            value={form.remarks}
            onChange={(e) => setForm({ ...form, remarks: e.target.value })}
          />
        </Field>
      </Modal>

      {/* ------------------------------- Cancel ------------------------------- */}
      <Modal
        open={Boolean(cancelling)}
        onClose={() => setCancelling(null)}
        title={`Cancel ${cancelling?.number || ""}`}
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
              Cancel requisition
            </button>
          </>
        }
      >
        <Field
          label="Reason"
          hint="Required. The store raised this and will want to know why it went away."
        >
          <TextArea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </Modal>

      {photoOpen && (
        <Suspense fallback={null}>
          <PhotoRequisitionModal
            open={photoOpen}
            onClose={() => setPhotoOpen(false)}
            onCreated={(out) => {
              setPhotoOpen(false);
              reload();
              reloadCounts();
              if (out?.requisition?._id) navigate(`${prBase}/${out.requisition._id}`);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
