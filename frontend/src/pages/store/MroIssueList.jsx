import { useState } from "react";
import { Plus, Trash2, Send, RefreshCw, Wrench } from "lucide-react";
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
 * MRO issues: material drawn for maintenance, repair and operations.
 *
 * Everything the store hands out that no bill of materials asked for — a bearing
 * for a breakdown, cutting fluid, gloves, a drill bit. It never comes back and
 * there is nothing to reconcile it against, which is exactly why it needs the
 * discipline the BOM path gets for free.
 *
 * Two rules the form enforces rather than suggests:
 *
 *   It must be charged to something — a machine, a department, a breakdown
 *   ticket or a cost centre. An MRO issue against nothing becomes a hole in the
 *   stock account that nobody can explain at year end, and "miscellaneous" is
 *   what every line becomes when the field is optional.
 *
 *   It is approved before it posts. A BOM issue is reconciled against production
 *   output; a consumable drawn "for maintenance" is reconciled against nothing
 *   at all, so the approval is the only check there is.
 */

const PURPOSES = [
  ["BREAKDOWN", "Breakdown repair"],
  ["PREVENTIVE", "Preventive maintenance"],
  ["CONSUMABLE", "Consumable"],
  ["TOOLING", "Tooling"],
  ["SAFETY", "Safety equipment"],
  ["HOUSEKEEPING", "Housekeeping"],
  ["OTHER", "Other"],
];

const TABS = [
  { key: "DRAFT,PENDING_APPROVAL", label: "Open" },
  { key: "APPROVED", label: "Ready to issue" },
  { key: "POSTED", label: "Issued" },
  { key: "", label: "All" },
];

const emptyLine = () => ({
  key: Math.random().toString(36).slice(2),
  item: "",
  quantity: "",
  remarks: "",
});

export default function MroIssueList() {
  const [status, setStatus] = useState("DRAFT,PENDING_APPROVAL");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    purpose: "CONSUMABLE",
    machine: "",
    department: "",
    costCentre: "",
    warehouse: "",
    issuedToName: "",
    remarks: "",
    lines: [emptyLine()],
  });

  const {
    data: rows,
    loading,
    reload,
  } = useResource("/store/mro-issues", {
    status: status || undefined,
    limit: 100,
  });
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
  const { data: machines } = useResource(
    "/production/machines",
    { limit: 100 },
    { skip: !creating },
  );
  const { data: departments } = useResource(
    "/admin/departments",
    { limit: 50 },
    { skip: !creating },
  );

  const toast = useToast();
  const { can } = useAuth();
  /* See storeAccess.js — one model, mirroring the backend guards. */
  const access = useStoreAccess();
  const mayRaise = access.mayRaiseMro;
  const mayPost = access.mayIssueMro;

  const setLine = (key, patch) =>
    setForm((f) => ({
      ...f,
      lines: f.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)),
    }));

  const charged = form.machine || form.department || form.costCentre;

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

  const create = () =>
    run(async () => {
      const lines = form.lines
        .filter((l) => l.item && Number(l.quantity) > 0)
        .map((l) => ({
          item: l.item,
          quantity: Number(l.quantity),
          remarks: l.remarks || undefined,
        }));
      if (!lines.length)
        throw new Error("Add at least one item with a quantity");

      const { data } = await post(
        "/store/mro-issues",
        {
          purpose: form.purpose,
          machine: form.machine || undefined,
          department: form.department || undefined,
          costCentre: form.costCentre || undefined,
          warehouse: form.warehouse,
          issuedToName: form.issuedToName || undefined,
          remarks: form.remarks || undefined,
          lines,
        },
        { silent: true },
      );

      setCreating(false);
      setForm({
        purpose: "CONSUMABLE",
        machine: "",
        department: "",
        costCentre: "",
        warehouse: "",
        issuedToName: "",
        remarks: "",
        lines: [emptyLine()],
      });
      toast.success(
        `${data.number} raised — send it for approval before the material moves`,
      );
    });

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="MRO issues"
        subtitle="Consumables, spares and tooling drawn for upkeep rather than for a work order"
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
              <button
                className="btn btn-signal"
                onClick={() => setCreating(true)}
              >
                <Plus size={14} /> New MRO issue
              </button>
            )}
          </>
        }
      />

      <div className="tabs" style={{ marginBottom: 14 }}>
        {TABS.map((t) => (
          <button
            key={t.key || "all"}
            className={`tab${status === t.key ? " active" : ""}`}
            onClick={() => setStatus(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {loading && <Skeleton height={260} />}

      {!loading && (
        <Panel title={`${(rows || []).length} issue(s)`} padded={false}>
          {(rows || []).length === 0 ? (
            <div style={{ padding: 24 }}>
              <EmptyState
                title="Nothing here"
                body="Material drawn against a work order goes through the BOM path instead. This screen is for everything else the store hands out."
                action={
                  mayRaise ? (
                    <button
                      className="btn btn-signal"
                      onClick={() => setCreating(true)}
                    >
                      New MRO issue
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
                    <th>Issue</th>
                    <th>Purpose</th>
                    <th>Charged to</th>
                    <th>Store</th>
                    <th className="right">Lines</th>
                    <th className="right">Value</th>
                    <th>Status</th>
                    <th className="right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(rows || []).map((m) => (
                    <tr key={m._id}>
                      <td>
                        <div className="cell-key mono">{m.number}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {fmtDate(m.date)}
                        </div>
                      </td>
                      <td>
                        <span
                          className={`s-chip ${m.purpose === "BREAKDOWN" ? "s-chip--bad" : "s-chip--neutral"}`}
                        >
                          {(m.purpose || "").toLowerCase().replace(/_/g, " ")}
                        </span>
                      </td>
                      <td>
                        {m.machine ? (
                          <span>
                            <Wrench size={11} style={{ verticalAlign: -1 }} />{" "}
                            {m.machine.code}
                          </span>
                        ) : (
                          m.department?.name ||
                          m.costCentre || <span className="muted">—</span>
                        )}
                        {m.issuedToName && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            to {m.issuedToName}
                          </div>
                        )}
                      </td>
                      <td className="mono">{m.warehouse?.code || "—"}</td>
                      <td className="right cell-num">{m.lines?.length || 0}</td>
                      <td className="right cell-num">
                        {fmtMoney(m.totalValue)}
                      </td>
                      <td>
                        <StatusPill value={m.status} />
                      </td>
                      <td className="right">
                        <div
                          className="row"
                          style={{ gap: 6, justifyContent: "flex-end" }}
                        >
                          {m.status === "DRAFT" && mayRaise && (
                            <button
                              className="btn btn-sm btn-signal"
                              disabled={busy}
                              onClick={() =>
                                run(
                                  () =>
                                    post(
                                      `/store/mro-issues/${m._id}/submit`,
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
                          {m.status === "APPROVED" && mayPost && (
                            <button
                              className="btn btn-sm btn-signal"
                              disabled={busy}
                              onClick={() =>
                                run(
                                  () =>
                                    post(
                                      `/store/mro-issues/${m._id}/post`,
                                      {},
                                      { silent: true },
                                    ),
                                  "Issued and stock updated",
                                )
                              }
                            >
                              Issue and post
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
        open={creating}
        onClose={() => setCreating(false)}
        title="Draw material for maintenance or operations"
        footer={
          <>
            <button className="btn" onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !form.warehouse || !charged}
              onClick={create}
            >
              Raise issue
            </button>
          </>
        }
      >
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          For material a BOM asks for, use the work order's material check
          instead — it nets the shortfall and keeps the consumption against the
          job.
        </div>

        <div className="field-row">
          <Field label="Purpose">
            <Select
              value={form.purpose}
              onChange={(e) => setForm({ ...form, purpose: e.target.value })}
              options={PURPOSES.map(([value, label]) => ({ value, label }))}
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
          <Field label="Issued to">
            <TextInput
              value={form.issuedToName}
              onChange={(e) =>
                setForm({ ...form, issuedToName: e.target.value })
              }
              placeholder="Name on the slip"
            />
          </Field>
        </div>

        <div className="eyebrow" style={{ margin: "12px 0 4px" }}>
          Charge it to
        </div>
        <p className="hint" style={{ marginTop: 0 }}>
          One of these is required. An issue charged to nothing cannot be
          accounted for later.
        </p>
        <div className="field-row">
          <Field label="Machine">
            <Select
              value={form.machine}
              onChange={(e) =>
                setForm({
                  ...form,
                  machine: e.target.value,
                  department: "",
                  costCentre: "",
                })
              }
              options={(machines || []).map((m) => ({
                value: m._id,
                label: `${m.code} — ${m.name}`,
              }))}
            />
          </Field>
          <Field label="Department">
            <Select
              value={form.department}
              onChange={(e) =>
                setForm({
                  ...form,
                  department: e.target.value,
                  machine: "",
                  costCentre: "",
                })
              }
              options={(departments || []).map((d) => ({
                value: d._id,
                label: `${d.code} — ${d.name}`,
              }))}
            />
          </Field>
          <Field label="Cost centre">
            <TextInput
              value={form.costCentre}
              onChange={(e) =>
                setForm({
                  ...form,
                  costCentre: e.target.value,
                  machine: "",
                  department: "",
                })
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
              <th className="right">Quantity</th>
              <th>Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {form.lines.map((l) => (
              <tr key={l.key}>
                <td style={{ minWidth: 210 }}>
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

        <Field label="Remarks">
          <TextArea
            rows={2}
            value={form.remarks}
            onChange={(e) => setForm({ ...form, remarks: e.target.value })}
          />
        </Field>
      </Modal>
    </>
  );
}
