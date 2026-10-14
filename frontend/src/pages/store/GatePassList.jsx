import { api as __api } from "../../api/client.js";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Plus,
  Trash2,
  Send,
  PackageCheck,
  TriangleAlert,
  Ban,
  RefreshCw,
  ArrowLeftRight,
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

const emptyLine = () => ({
  key: Math.random().toString(36).slice(2),
  item: "",
  quantity: "",
  declaredValue: "",
  remarks: "",
});

export default function GatePassList() {
  const [tab, setTab] = useState("overdue");
  const [creating, setCreating] = useState(null); // 'RGP' | 'NRGP'
  const [returning, setReturning] = useState(null);
  const [writingOff, setWritingOff] = useState(null);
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
  });

  const active = TABS.find((t) => t.key === tab);
  const {
    data: rows,
    loading,
    reload,
  } = useResource("/store/gate-passes", { ...active.params, limit: 100 });
  const { data: items } = useResource(
    "/masters/items",
    { limit: 200 },
    { skip: !creating },
  );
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
        { lines },
        { silent: true },
      );
      setReturning(null);
      setReturnQty({});
      toast.success("Return received and stock updated");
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
            Chase it, or write the pass off with a reason.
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
                            overdue
                          </span>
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
                          style={{ gap: 6, justifyContent: "flex-end" }}
                        >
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
                                      { silent: true },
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
              hint="Required. A pass with no date to chase is never chased."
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
        <table className="grid-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Qty</th>
              <th className="right">Declared value</th>
              <th>Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {form.lines.map((l) => (
              <tr key={l.key}>
                <td style={{ minWidth: 190 }}>
                  <Select
                    value={l.item}
                    onChange={(e) => setLine(l.key, { item: e.target.value })}
                    options={(items || []).map((i) => ({
                      value: i._id,
                      label: `${i.sku} — ${i.name}`,
                    }))}
                  />
                </td>
                <td className="right">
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
                <td className="right">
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
        <button
          className="btn btn-sm btn-ghost"
          style={{ marginTop: 8 }}
          onClick={() =>
            setForm((f) => ({ ...f, lines: [...f.lines, emptyLine()] }))
          }
        >
          <Plus size={12} /> Add item
        </button>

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
                    <div className="cell-key">{l.item?.sku}</div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {l.item?.name}
                    </div>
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
