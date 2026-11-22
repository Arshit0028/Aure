import { api as __api } from "../../api/client.js";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  Plus,
  Trash2,
  Send,
  PackageSearch,
  PackageCheck,
  TriangleAlert,
  Ban,
  RefreshCw,
  ArrowLeftRight,
  XCircle,
  History,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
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
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";

import { useStoreAccess } from "./storeAccess.js";
import ItemCell from "../../components/ItemCell.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import ItemChooser from "../../components/ItemChooser.jsx";
/**
 * Gate passes: material leaving the premises.
 *
 * Two documents on one screen, because the gate register is one book — but they
 * behave differently and the screen says so rather than hiding it behind a
 * toggle:
 *
 *   RGP   Returnable. A fixture out for plating, an instrument out for
 *         calibration. The plant still owns it, so it leaves the stores balance
 *         without leaving the books, and somebody has to chase it back. An RGP
 *         past its date is the single most useful row on this screen, which is
 *         why "Overdue" is a tab and not a filter buried in a dropdown.
 *
 *   NRGP  Non-returnable. Scrap sold, a sample, a free replacement. Gone, and
 *         closed the moment it posts.
 *
 * The reason list changes with the type. Offering SCRAP_SALE on a returnable
 * pass invites somebody to pick it, and then the pass sits open forever waiting
 * for scrap to come back.
 */

const REASONS = {
  RGP: [
    ["JOB_WORK", "Job work"],
    ["REPAIR", "Repair"],
    ["CALIBRATION", "Calibration"],
    ["PLATING", "Plating / coating"],
    ["TRIAL", "Trial"],
    ["EXHIBITION", "Exhibition"],
    ["LOAN", "Loan"],
    ["OTHER", "Other"],
  ],
  NRGP: [
    ["SCRAP_SALE", "Scrap sale"],
    ["SAMPLE", "Sample"],
    ["FREE_REPLACEMENT", "Free replacement"],
    ["WARRANTY", "Warranty"],
    ["GIFT", "Gift"],
    ["DISPOSAL", "Disposal"],
    ["OTHER", "Other"],
  ],
};

const TABS = [
  { key: "overdue", label: "Overdue returns", params: { overdue: "true" } },
  {
    key: "open",
    label: "Out on RGP",
    params: { type: "RGP", returnStatus: "PENDING,PARTIAL" },
  },
  { key: "rgp", label: "All RGP", params: { type: "RGP" } },
  { key: "nrgp", label: "NRGP", params: { type: "NRGP" } },
  { key: "all", label: "Everything", params: {} },
];

/* One key per form (create) or per click (post, receive, cancel): the server applies it once. */
const newKey = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const once = () => ({ silent: true, headers: { "Idempotency-Key": newKey() } });
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

/** Free stock of one item in the chosen store, beside the quantity being typed. */
function FreeStock({ item, warehouse, qty }) {
  const { data } = useResource(item && warehouse ? `/inventory/availability/${item}` : null, { warehouse }, { skip: !item || !warehouse });
  if (!item || !warehouse) return <span className="muted">—</span>;
  if (!data) return <span className="muted">…</span>;
  const short = Number(qty || 0) > Number(data.free || 0);
  return <span className={short ? "tone-risk" : "muted"} title={`On hand ${fmtNum(data.quantity)}, reserved ${fmtNum(data.reserved)}`}>{fmtNum(data.free)} free{short ? " — not enough" : ""}</span>;
}

const emptyLine = () => ({
  key: Math.random().toString(36).slice(2),
  item: "",
  picked: null,
  quantity: "",
  declaredValue: "",
  remarks: "",
});

export default function GatePassList() {
  const [tab, setTab] = useState("overdue");
  const [creating, setCreating] = useState(null); // 'RGP' | 'NRGP'
  const [returning, setReturning] = useState(null);
  const [writingOff, setWritingOff] = useState(null);
  /* The item-master browser for the new-pass form. */
  const [choosing, setChoosing] = useState(false);
  const [cancelling, setCancelling] = useState(null);
  const [cancelReason, setCancelReason] = useState("");
  const [historyOf, setHistoryOf] = useState(null);
  const [reason, setReason] = useState("");
  const [returnQty, setReturnQty] = useState({});
  const [busy, setBusy] = useState(false);

  const [form, setForm] = useState({
    reason: "",
    partyName: "",
    supplier: "",
    warehouse: "",
    expectedReturnDate: "",
    vehicleNumber: "",
    transporter: "",
    purposeNote: "",
    lines: [emptyLine()],
    requestKey: newKey(),
  });

  const active = TABS.find((t) => t.key === tab);
  const {
    data: rows,
    loading,
    reload,
  } = useResource("/store/gate-passes", { ...active.params, limit: 100 });
  const { data: warehouses } = useResource(
    "/masters/warehouses",
    { limit: 50 },
    { skip: !creating },
  );
  const { data: suppliers } = useResource(
    "/masters/suppliers",
    { limit: 200 },
    { skip: !creating },
  );
  const { data: reminderSettings } = useResource("/store/gate-passes/reminder-settings", undefined, { skip: creating !== "RGP" });
  const { data: history } = useResource(historyOf ? `/store/gate-passes/${historyOf._id}/history` : null, undefined, { skip: !historyOf });
  const defaultDays = reminderSettings?.settings?.defaultReturnDays?.[form.reason || "OTHER"];
  const { data: detail } = useResource(
    returning ? `/store/gate-passes/${returning._id}` : null,
    undefined,
    { skip: !returning },
  );

  const toast = useToast();
  const { can } = useAuth();
  /* See storeAccess.js — one model, mirroring the backend guards. */
  const access = useStoreAccess();
  const mayRaise = access.mayRaiseGatePass;
  const mayPost = access.mayPostGatePass;
  const mayWriteOff = access.mayWriteOffGatePass;
  const mayCancel = (g) => g.cancellable && (g.status === "POSTED" ? access.mayCancelPostedGatePass : access.mayCancelGatePass);

  const overdueCount = useMemo(
    () => (rows || []).filter((r) => r.isOverdue).length,
    [rows],
  );

  const setLine = (key, patch) =>
    setForm((f) => ({
      ...f,
      lines: f.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)),
    }));

  const run = async (fn, message) => {
    setBusy(true);
    try {
      await fn();
      if (message) toast.success(message);
      reload();
    } catch (err) {
      toast.error(err.message || "That did not work");
    } finally {
      setBusy(false);
    }
  };

  const openCreate = (type) => {
    setCreating(type);
    setForm({
      reason: "",
      partyName: "",
      supplier: "",
      warehouse: "",
      expectedReturnDate: "",
      vehicleNumber: "",
      transporter: "",
      purposeNote: "",
      lines: [emptyLine()],
      requestKey: newKey(),
    });
  };

  const create = () =>
    run(async () => {
      const lines = form.lines
        .filter((l) => l.item && Number(l.quantity) > 0)
        .map((l) => ({
          item: l.item,
          quantity: Number(l.quantity),
          declaredValue: l.declaredValue ? Number(l.declaredValue) : undefined,
          remarks: l.remarks || undefined,
        }));
      if (!lines.length)
        throw new Error("Add at least one item with a quantity");

      const { data } = await post(
        "/store/gate-passes",
        {
          type: creating,
          reason: form.reason,
          warehouse: form.warehouse,
          party: { supplier: form.supplier || undefined, name: form.partyName },
          expectedReturnDate:
            creating === "RGP" ? form.expectedReturnDate : undefined,
          vehicleNumber: form.vehicleNumber || undefined,
          transporter: form.transporter || undefined,
          purposeNote: form.purposeNote || undefined,
          lines,
          requestKey: form.requestKey,
        },
        { silent: true },
      );

      setCreating(null);
      toast.success(
        `${data.number} raised — send it for approval before the material moves`,
      );
    });

  const doReturn = () =>
    run(async () => {
      const lines = Object.entries(returnQty)
        .map(([lineId, v]) => ({
          gatePassLine: lineId,
          quantity: Number(v.qty),
          condition: v.condition || "GOOD",
        }))
        .filter((l) => l.quantity > 0);
      if (!lines.length)
        throw new Error("Enter a quantity on at least one line");

      await post(
        `/store/gate-passes/${returning._id}/return`,
        { lines, requestKey: newKey() },
        once(),
      );
      setReturning(null);
      setReturnQty({});
      toast.success("Return received and stock updated");
    });

  const doCancel = () =>
    run(async () => {
      await post(`/store/gate-passes/${cancelling._id}/cancel`, { reason: cancelReason }, once());
      const reversed = cancelling.status === "POSTED";
      setCancelling(null);
      setCancelReason("");
      toast.success(reversed ? "Cancelled — the stock movement was reversed" : "Cancelled — nothing had moved");
    });

  const doWriteOff = () =>
    run(async () => {
      await post(
        `/store/gate-passes/${writingOff._id}/write-off`,
        { reason },
        { silent: true },
      );
      setWritingOff(null);
      setReason("");
      toast.success("Pass written off");
    });

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="Gate passes"
        subtitle="Material leaving the premises — returnable and not"
        actions={
          <>
            <button
              className="btn btn-ghost"
              onClick={reload}
              disabled={loading}
            >
              <RefreshCw size={14} /> Refresh
            </button>
            {mayRaise && (
              <>
                <button
                  className="btn btn-ghost"
                  onClick={() => openCreate("NRGP")}
                >
                  <Plus size={14} /> NRGP
                </button>
                <button
                  className="btn btn-signal"
                  onClick={() => openCreate("RGP")}
                >
                  <Plus size={14} /> RGP
                </button>
              </>
            )}
          </>
        }
      />

      {tab === "overdue" && overdueCount > 0 && (
        <div className="banner tone-risk" style={{ marginBottom: 14 }}>
          <TriangleAlert size={16} />
          <div>
            <strong>
              {overdueCount} returnable pass{overdueCount === 1 ? "" : "es"}{" "}
              past the return date.
            </strong>{" "}
            The material is still on the plant's books and not in the plant.
            Chase it, or write the pass off with a reason.{" "}
            <Link to="/inventory/overdue-returns">Open overdue returns</Link> for reminders and escalations.
          </div>
        </div>
      )}

      <div className="tabs" style={{ marginBottom: 14 }}>
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`tab${tab === t.key ? " active" : ""}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {loading && <Skeleton height={280} />}

      {!loading && (
        <Panel title={`${(rows || []).length} pass(es)`} padded={false}>
          {(rows || []).length === 0 ? (
            <div style={{ padding: 24 }}>
              <EmptyState
                title={tab === "overdue" ? "Nothing overdue" : "No gate passes"}
                body={
                  tab === "overdue"
                    ? "Every returnable pass is either back or still within its date."
                    : "Raise an RGP for material that must come back, or an NRGP for material that will not."
                }
              />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Pass</th>
                    <th>Type</th>
                    <th>Going to</th>
                    <th>Reason</th>
                    <th className="right">Lines</th>
                    <th className="right">Still out</th>
                    <th className="right">Value</th>
                    <th>Due back</th>
                    <th>Status</th>
                    <th className="right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(rows || []).map((g) => (
                    <tr key={g._id}>
                      <td>
                        <div className="cell-key mono">{g.number}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {fmtDate(g.date)}
                        </div>
                        {/* RGP / NRGP print in the corporate layout. */}
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={async (e) => {
                            e.stopPropagation();
                            try {
                              const res = await __api.get(`/print/gate-passes/${g._id}`, { responseType: "blob" });
                              window.open(URL.createObjectURL(res.data instanceof Blob ? res.data : new Blob([res.data], { type: "application/pdf" })), "_blank", "noopener");
                            } catch (err) { alert(err?.response?.data?.error?.message || err.message); }
                          }}
                        >
                          Print
                        </button>
                      </td>
                      <td>
                        <span
                          className={`s-chip ${g.type === "RGP" ? "s-chip--info" : "s-chip--neutral"}`}
                        >
                          {g.type}
                        </span>
                      </td>
                      <td>
                        {g.party?.supplier?.name ||
                          g.party?.customer?.name ||
                          g.party?.name ||
                          "—"}
                      </td>
                      <td className="muted">
                        {(g.reason || "").toLowerCase().replace(/_/g, " ")}
                      </td>
                      <td className="right cell-num">{g.lines?.length || 0}</td>
                      <td className="right cell-num">
                        {g.type === "RGP" && g.outstandingQty > 0 ? (
                          <strong className={g.isOverdue ? "tone-risk" : ""}>
                            {fmtNum(g.outstandingQty)}
                          </strong>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="right cell-num">
                        {fmtMoney(g.totalValue)}
                      </td>
                      <td>
                        {g.type === "RGP" ? (
                          fmtDate(g.expectedReturnDate)
                        ) : (
                          <span className="muted">—</span>
                        )}
                        {g.isOverdue && (
                          <span
                            className="s-chip s-chip--sm s-chip--bad"
                            style={{ marginLeft: 6 }}
                          >
                            overdue {g.daysOverdue} d
                          </span>
                        )}
                        {g.deliveryChallanNumber && (
                          <div className="muted" style={{ fontSize: 11 }}>DC {g.deliveryChallanNumber}</div>
                        )}
                      </td>
                      <td>
                        <StatusPill value={g.status} />
                        {g.type === "RGP" && g.status === "POSTED" && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {(g.returnStatus || "").toLowerCase()}
                          </div>
                        )}
                      </td>
                      <td className="right">
                        <div
                          className="row"
                          style={{ gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}
                        >
                          <button className="btn btn-sm btn-ghost" title="History: returns, reminders, cancellation" onClick={() => setHistoryOf(g)}>
                            <History size={12} />
                          </button>
                          {mayCancel(g) && (
                            <button className="btn btn-sm btn-ghost" title={g.status === "POSTED" ? "Cancel — reverses the stock movement" : "Cancel"} onClick={() => { setCancelling(g); setCancelReason(""); }}>
                              <XCircle size={12} /> Cancel
                            </button>
                          )}
                          {g.status === "DRAFT" && mayRaise && (
                            <button
                              className="btn btn-sm btn-signal"
                              disabled={busy}
                              onClick={() =>
                                run(
                                  () =>
                                    post(
                                      `/store/gate-passes/${g._id}/submit`,
                                      {},
                                      { silent: true },
                                    ),
                                  "Sent for approval",
                                )
                              }
                            >
                              <Send size={12} /> Submit
                            </button>
                          )}
                          {/*
                             The store releases before anybody approves. Sales
                             can raise a pass for material it cannot see, so the
                             racks are checked first and the approver signs
                             something real. Releasing moves no stock — that is
                             still Post, and only Post.
                           */}
                          {g.status === "PENDING_APPROVAL" &&
                            g.release?.status !== "RELEASED" &&
                            mayPost && (
                              <button
                                className="btn btn-sm btn-signal"
                                disabled={busy}
                                title="Confirm the material is picked and staged against this pass"
                                onClick={() =>
                                  run(
                                    () =>
                                      post(
                                        `/store/gate-passes/${g._id}/release`,
                                        {},
                                        once(),
                                      ),
                                    "Released — it can be approved now",
                                  )
                                }
                              >
                                <PackageCheck size={12} /> Release
                              </button>
                            )}
                          {g.status === "PENDING_APPROVAL" &&
                            g.release?.status === "RELEASED" && (
                              <span className="pill pill--ok" title={`Released by the store${g.release?.at ? ` on ${new Date(g.release.at).toLocaleDateString()}` : ""}`}>
                                Released · awaiting approval
                              </span>
                            )}
                          {g.status === "APPROVED" && mayPost && (
                            <button
                              className="btn btn-sm btn-signal"
                              disabled={busy}
                              onClick={() =>
                                run(
                                  () =>
                                    post(
                                      `/store/gate-passes/${g._id}/post`,
                                      {},
                                      once(),
                                    ),
                                  "Posted — material has left",
                                )
                              }
                            >
                              Post
                            </button>
                          )}
                          {g.type === "RGP" &&
                            g.status === "POSTED" &&
                            ["PENDING", "PARTIAL"].includes(g.returnStatus) && (
                              <>
                                {mayPost && (
                                  <button
                                    className="btn btn-sm btn-signal"
                                    onClick={() => {
                                      setReturning(g);
                                      setReturnQty({});
                                    }}
                                  >
                                    <PackageCheck size={12} /> Receive
                                  </button>
                                )}
                                {mayWriteOff && (
                                  <button
                                    className="btn btn-sm btn-ghost"
                                    title="Write off"
                                    onClick={() => {
                                      setWritingOff(g);
                                      setReason("");
                                    }}
                                  >
                                    <Ban size={12} />
                                  </button>
                                )}
                              </>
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

      {/* ------------------------------- Create ------------------------------- */}
      <Modal
        open={Boolean(creating)}
        onClose={() => setCreating(null)}
        title={
          creating === "RGP"
            ? "Returnable gate pass"
            : "Non-returnable gate pass"
        }
        footer={
          <>
            <button className="btn" onClick={() => setCreating(null)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !form.reason || !form.warehouse}
              onClick={create}
            >
              Raise {creating}
            </button>
          </>
        }
      >
        <div
          className={`s-nudge ${creating === "RGP" ? "s-nudge--info" : "s-nudge--warn"}`}
          style={{ marginBottom: 12 }}
        >
          {creating === "RGP"
            ? "The plant still owns this material while it is out. It leaves the stores balance but not the books, and somebody has to chase it back."
            : "This material is not coming back. Posting reduces stock permanently and closes the pass."}
        </div>

        <div className="field-row">
          <Field label="Reason">
            <Select
              value={form.reason}
              onChange={(e) => setForm({ ...form, reason: e.target.value })}
              options={(REASONS[creating] || []).map(([value, label]) => ({
                value,
                label,
              }))}
            />
          </Field>
          <Field label="From store">
            <Select
              value={form.warehouse}
              onChange={(e) => setForm({ ...form, warehouse: e.target.value })}
              options={(warehouses || []).map((w) => ({
                value: w._id,
                label: `${w.code} — ${w.name}`,
              }))}
            />
          </Field>
          {creating === "RGP" && (
            <Field
              label="Expected back"
              hint={form.expectedReturnDate
                ? "Reminders go to Store and Accounts once this date passes."
                : defaultDays
                  ? `Leave blank: due back in ${defaultDays} days for this reason (${fmtDate(addDays(new Date(), defaultDays))}). Set in Overdue returns › Settings.`
                  : "Leave blank to use the reason's default return days."}
            >
              <TextInput
                type="date"
                value={form.expectedReturnDate}
                onChange={(e) =>
                  setForm({ ...form, expectedReturnDate: e.target.value })
                }
              />
            </Field>
          )}
        </div>

        <div className="field-row">
          <Field
            label="Supplier"
            hint="Leave blank and type a name below if they are not on the master."
          >
            <Select
              value={form.supplier}
              onChange={(e) => setForm({ ...form, supplier: e.target.value })}
              options={(suppliers || []).map((s) => ({
                value: s._id,
                label: `${s.code} — ${s.name}`,
              }))}
            />
          </Field>
          <Field label="Or party name">
            <TextInput
              value={form.partyName}
              onChange={(e) => setForm({ ...form, partyName: e.target.value })}
            />
          </Field>
        </div>

        <div className="field-row">
          <Field label="Vehicle number">
            <TextInput
              value={form.vehicleNumber}
              onChange={(e) =>
                setForm({ ...form, vehicleNumber: e.target.value })
              }
            />
          </Field>
          <Field label="Transporter">
            <TextInput
              value={form.transporter}
              onChange={(e) =>
                setForm({ ...form, transporter: e.target.value })
              }
            />
          </Field>
        </div>

        <div className="eyebrow" style={{ margin: "14px 0 6px" }}>
          Material
        </div>
        {/* Below 720px each line becomes a card with full-width fields: the
            28px boxes in a sideways-scrolling table were unusable with a thumb. */}
        <table className="grid-table gp-lines">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Qty</th>
              <th className="right">In store</th>
              <th className="right">Declared value</th>
              <th>Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {form.lines.map((l) => (
              <tr key={l.key}>
                <td data-label="Item" style={{ minWidth: 240 }}>
                  {/* Searches the whole item master — a fixed list of the newest 200 left most items out. */}
                  <ItemPicker
                    includeProducts
                    value={l.picked}
                    onChange={(it) => setLine(l.key, { item: it?._id || "", picked: it })}
                    exclude={form.lines.filter((x) => x.key !== l.key && x.item).map((x) => String(x.item))}
                  />
                </td>
                <td data-label="Qty" className="right">
                  <input
                    className="input num-input"
                    style={{ width: 80, height: 28 }}
                    type="number"
                    min="0"
                    step="any"
                    value={l.quantity}
                    onChange={(e) =>
                      setLine(l.key, { quantity: e.target.value })
                    }
                  />
                </td>
                <td data-label="In store" className="right" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                  <FreeStock item={l.item} warehouse={form.warehouse} qty={l.quantity} />
                </td>
                <td data-label="Declared value" className="right">
                  <input
                    className="input num-input"
                    style={{ width: 100, height: 28 }}
                    type="number"
                    min="0"
                    step="any"
                    placeholder="book value"
                    value={l.declaredValue}
                    onChange={(e) =>
                      setLine(l.key, { declaredValue: e.target.value })
                    }
                  />
                </td>
                <td data-label="Note">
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
                      onClick={() =>
                        setForm((f) => ({
                          ...f,
                          lines: f.lines.filter((x) => x.key !== l.key),
                        }))
                      }
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="gp-add">
          {/* The one people want: browse the master and tick several at once,
              rather than adding a blank row and guessing a code into it. */}
          <button type="button" className="btn btn-signal btn-sm" onClick={() => setChoosing(true)}>
            <PackageSearch size={13} /> Choose from the item master
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() =>
              setForm((f) => ({ ...f, lines: [...f.lines, emptyLine()] }))
            }
          >
            <Plus size={12} /> Blank line
          </button>
        </div>

        <ItemChooser
          open={choosing}
          onClose={() => setChoosing(false)}
          warehouse={form.warehouse || null}
          exclude={form.lines.filter((l) => l.item).map((l) => String(l.item))}
          includeProducts
          heading="Add items to the pass"
          onAdd={(items) =>
            setForm((f) => {
              /* The first line is usually the untouched blank one the form
                 opens with; filling it beats leaving an empty row behind. */
              const blanks = f.lines.filter((l) => !l.item);
              const kept = f.lines.filter((l) => l.item);
              const made = items.map((it, i) => ({
                ...(blanks[i] || emptyLine()),
                item: it._id,
                picked: it,
              }));
              const spare = blanks.slice(items.length);
              return { ...f, lines: [...kept, ...made, ...spare] };
            })
          }
        />

        <Field
          label="Purpose note"
          hint="What is being done to it, and by whom."
        >
          <TextArea
            rows={2}
            value={form.purposeNote}
            onChange={(e) => setForm({ ...form, purposeNote: e.target.value })}
          />
        </Field>
      </Modal>

      {/* ------------------------------- Return ------------------------------- */}
      <Modal
        open={Boolean(returning)}
        onClose={() => setReturning(null)}
        title={`Receive against ${returning?.number || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setReturning(null)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy}
              onClick={doReturn}
            >
              Receive and post
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          Partial returns are normal — record what actually came back. Material
          marked scrapped closes the line but does not re-enter stock; it was
          consumed elsewhere.
        </p>
        <table className="grid-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Still out</th>
              <th className="right">Receiving</th>
              <th>Condition</th>
            </tr>
          </thead>
          <tbody>
            {(detail?.lines || []).map((l) => {
              const outstanding =
                Number(l.quantity) - Number(l.returnedQty || 0);
              if (outstanding <= 0) return null;
              return (
                <tr key={l._id}>
                  <td>
                    <ItemCell item={l.item} />
                  </td>
                  <td className="right cell-num">
                    {fmtNum(outstanding)} {l.uom?.code || ""}
                  </td>
                  <td className="right">
                    <input
                      className="input num-input"
                      style={{ width: 90, height: 28 }}
                      type="number"
                      min="0"
                      step="any"
                      value={returnQty[l._id]?.qty ?? ""}
                      onChange={(e) =>
                        setReturnQty({
                          ...returnQty,
                          [l._id]: { ...returnQty[l._id], qty: e.target.value },
                        })
                      }
                    />
                  </td>
                  <td>
                    <Select
                      value={returnQty[l._id]?.condition || "GOOD"}
                      onChange={(e) =>
                        setReturnQty({
                          ...returnQty,
                          [l._id]: {
                            ...returnQty[l._id],
                            condition: e.target.value,
                          },
                        })
                      }
                      options={[
                        { value: "GOOD", label: "Good" },
                        { value: "DAMAGED", label: "Damaged" },
                        { value: "SCRAPPED", label: "Scrapped" },
                      ]}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Modal>

      {/* ------------------------------- Cancel ------------------------------- */}
      <Modal
        open={Boolean(cancelling)}
        onClose={() => setCancelling(null)}
        title={`Cancel ${cancelling?.number || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setCancelling(null)}>Keep it</button>
            <button className="btn btn-danger" disabled={busy || cancelReason.trim().length < 5} onClick={doCancel}>
              {cancelling?.status === "POSTED" ? "Cancel and reverse stock" : "Cancel pass"}
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          {cancelling?.status === "POSTED"
            ? "This pass is posted but has not left the gate. Cancelling puts the stock back — the same batches, quantities and costs that went out — and any delivery challan issued for it is cancelled too."
            : "Nothing has moved yet, so nothing is reversed. A pending approval is withdrawn."}
        </p>
        <Field label="Reason (at least 5 characters)">
          <TextArea rows={3} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="Job worker postponed; material not sent." />
        </Field>
      </Modal>

      {/* ------------------------------- History ------------------------------ */}
      <Modal open={Boolean(historyOf)} onClose={() => setHistoryOf(null)} title={`History — ${historyOf?.number || ""}`}
        footer={<button className="btn" onClick={() => setHistoryOf(null)}>Close</button>}>
        {!history ? <Skeleton height={120} /> : (
          <div className="stack" style={{ gap: 12 }}>
            <div className="muted" style={{ fontSize: 13 }}>
              {history.party} · {String(history.status).toLowerCase().replace(/_/g, " ")}
              {history.type === "RGP" && history.expectedReturnDate ? ` · due back ${fmtDate(history.expectedReturnDate)}${history.overdue ? ` (overdue ${history.daysOverdue} d)` : ""}` : ""}
              {history.deliveryChallanNumber ? ` · DC ${history.deliveryChallanNumber}` : ""}
            </div>
            {history.cancelledAt && <div className="banner tone-risk">Cancelled {fmtDate(history.cancelledAt)} by {history.cancelledBy || "—"}: {history.cancelReason}</div>}
            {history.writeOffReason && <div className="banner tone-warn">Written off: {history.writeOffReason}</div>}
            {history.pending?.length > 0 && (
              <div>
                <div className="eyebrow">Still out</div>
                {history.pending.map((l) => <div key={l.line} style={{ fontSize: 13 }}>{l.sku} — {l.name}: <strong>{fmtNum(l.outstanding)}</strong> of {fmtNum(l.quantity)} {l.uom}</div>)}
              </div>
            )}
            <div>
              <div className="eyebrow">Returns</div>
              {history.returns?.length ? history.returns.map((r, i) => (
                <div key={i} style={{ fontSize: 13 }}>{fmtDate(r.date)} · {r.lines.reduce((s, l) => s + Number(l.quantity || 0), 0)} received{r.documentNo ? ` · ${r.documentNo}` : ""}{r.receivedBy ? ` · ${r.receivedBy}` : ""}</div>
              )) : <div className="muted" style={{ fontSize: 13 }}>None yet.</div>}
            </div>
            <div>
              <div className="eyebrow">Reminders and escalations</div>
              {history.reminders?.length ? history.reminders.map((r, i) => (
                <div key={i} style={{ fontSize: 13 }}>
                  {fmtDate(r.at)} · {r.note && !r.daysOverdue ? r.note : `${r.escalated ? "Escalated" : "Reminder"} — ${r.daysOverdue} d overdue, ${fmtNum(r.pendingQty)} still out, ${r.recipients} told`} · {r.byName || (r.kind === "AUTO" ? "Automatic" : "")}
                </div>
              )) : <div className="muted" style={{ fontSize: 13 }}>No reminders sent.</div>}
            </div>
          </div>
        )}
      </Modal>

      {/* ------------------------------ Write off ----------------------------- */}
      <Modal
        open={Boolean(writingOff)}
        onClose={() => setWritingOff(null)}
        title={`Write off ${writingOff?.number || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setWritingOff(null)}>
              Keep chasing
            </button>
            <button
              className="btn btn-danger"
              disabled={busy || !reason.trim()}
              onClick={doWriteOff}
            >
              Write off
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          The stock already left when the pass was posted, so nothing further
          moves. This closes the pass and records why the material is not coming
          back — an unreturned pass written off silently is indistinguishable
          from theft.
        </p>
        <Field label="Reason">
          <TextArea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Job worker confirms the fixture was scrapped during machining."
          />
        </Field>
      </Modal>
    </>
  );
}
