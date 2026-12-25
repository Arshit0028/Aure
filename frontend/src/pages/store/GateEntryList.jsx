import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  Plus,
  Truck,
  RefreshCw,
  Ban,
  PackageCheck,
  LogOut,
  Clock,
  RotateCcw,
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
} from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";

import { useStoreAccess } from "./storeAccess.js";
import ItemCell from "../../components/ItemCell.jsx";
/**
 * The inward gate register.
 *
 * A vehicle arrives against a purchase order. Security records the vehicle, the
 * supplier's invoice number and what the paperwork claims, and the material
 * comes inside. The goods receipt happens afterwards, in the store, once
 * somebody has actually counted it.
 *
 * The screen opens on **On site** for one reason: the question this register
 * exists to answer is *what has arrived that we have not taken into stock yet*.
 * A plant with only GRNs cannot tell a lorry that came in an hour ago from one
 * that came in on Tuesday and is still parked by the weighbridge, and the hours
 * column is there so nobody has to work it out.
 *
 * Quantities default to what the invoice says, not to what was ordered. That is
 * the point of recording them — when the storekeeper counts and changes a
 * figure, the difference is a discrepancy against the supplier's own document
 * rather than a number somebody invented.
 */

const TABS = [
  { key: "OPEN,RECEIVED", label: "On site" },
  { key: "OPEN", label: "At the gate" },
  { key: "CLOSED", label: "Taken into stock" },
  { key: "TURNED_AWAY", label: "Turned away" },
  { key: "", label: "All" },
];

const GATE_TONE = {
  OPEN: "s-chip--warn",
  RECEIVED: "s-chip--info",
  CLOSED: "s-chip--good",
  TURNED_AWAY: "s-chip--bad",
};

export default function GateEntryList() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const prefillPo = params.get("po") || "";
  const [gateStatus, setGateStatus] = useState("OPEN,RECEIVED");
  const [search, setSearch] = useState("");
  const [poSearch, setPoSearch] = useState("");
  const [creating, setCreating] = useState(Boolean(prefillPo));
  const [receiving, setReceiving] = useState(null);
  const [turningAway, setTurningAway] = useState(null);
  const [closingShort, setClosingShort] = useState(null);
  const [reason, setReason] = useState("");
  const [recvQty, setRecvQty] = useState({});
  const [busy, setBusy] = useState(false);

  const [form, setForm] = useState({
    purchaseOrder: prefillPo,
    vehicleNumber: "",
    supplierInvoiceNo: "",
    supplierDcNumber: "",
    eWayBillNo: "",
    transporter: "",
    driverName: "",
    driverPhone: "",
    packageCount: "",
    warehouse: "",
    remarks: "",
    qty: {},
  });

  /* Searching by entry/PO/vehicle/invoice scans across all tabs so closed partial entries
     like GE/NEMR/2026/00004 are never hidden behind the default "On site" tab. */
  const activeSearch = search.trim();
  const {
    data: rows,
    loading,
    reload,
  } = useResource("/store/gate-entries", {
    gateStatus: activeSearch ? undefined : gateStatus || undefined,
    search: activeSearch || undefined,
    limit: 100,
  });
  const { data: openOrders, reload: reloadOpenOrders } = useResource(
    "/store/gate-entries/open-orders",
    {
      limit: 100,
      search: poSearch.trim() || undefined,
      purchaseOrder: !poSearch.trim() && prefillPo ? prefillPo : undefined,
    },
    { skip: !creating },
  );
  const { data: warehouses } = useResource(
    "/masters/warehouses",
    { limit: 50 },
    { skip: !creating && !receiving },
  );
  const { data: detail } = useResource(
    receiving ? `/store/gate-entries/${receiving._id}` : null,
    undefined,
    { skip: !receiving },
  );

  const toast = useToast();
  const { can } = useAuth();
  /* One capability model for the whole store desk — see storeAccess.js.
     `admin.update` used to be accepted here as an alternative; it bought an
     administrator nothing (ADMIN holds `*`) and quietly granted store writes
     to anyone given it for user maintenance. */
  const access = useStoreAccess();
  const mayEnter = access.mayRaiseGateEntry;
  const mayReceive = access.mayReceiveAgainstPo;

  const selectedPo = (openOrders || []).find(
    (p) => p._id === form.purchaseOrder,
  );

  useEffect(() => {
    if (prefillPo) {
      setCreating(true);
      setForm((f) => ({ ...f, purchaseOrder: prefillPo }));
    }
  }, [prefillPo]);

  useEffect(() => {
    if (creating) reloadOpenOrders({ fresh: true });
  }, [creating]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Pre-fill the declared quantities from the order's outstanding lines the
     moment an order is picked — the gate is copying an invoice, not composing
     a document, and an empty grid invites them to skip it. */
  useEffect(() => {
    if (!selectedPo) return;
    setForm((f) => ({
      ...f,
      warehouse: f.warehouse || selectedPo.warehouse || "",
      qty: Object.fromEntries(
        selectedPo.lines.map((l) => [l._id, String(l.outstandingQty)]),
      ),
    }));
  }, [form.purchaseOrder, selectedPo]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const closeCreateModal = () => {
    setCreating(false);
    setPoSearch("");
    if (prefillPo) {
      const next = new URLSearchParams(params);
      next.delete("po");
      setParams(next, { replace: true });
    }
  };

  const create = () =>
    run(async () => {
      if (!form.purchaseOrder)
        throw new Error("Pick the purchase order this delivery is against");
      if (!form.vehicleNumber.trim())
        throw new Error("Record the vehicle number");

      const lines = (selectedPo?.lines || [])
        .map((l) => ({
          purchaseOrderLine: l._id,
          documentQty: Number(form.qty[l._id] || 0),
        }))
        .filter((l) => l.documentQty > 0);

      const { data } = await post(
        "/store/gate-entries",
        {
          sourceType: "PURCHASE_ORDER",
          purchaseOrder: form.purchaseOrder,
          vehicleNumber: form.vehicleNumber,
          supplierInvoiceNo: form.supplierInvoiceNo || undefined,
          supplierDcNumber: form.supplierDcNumber || undefined,
          eWayBillNo: form.eWayBillNo || undefined,
          transporter: form.transporter || undefined,
          driverName: form.driverName || undefined,
          driverPhone: form.driverPhone || undefined,
          packageCount: form.packageCount
            ? Number(form.packageCount)
            : undefined,
          warehouse: form.warehouse || undefined,
          remarks: form.remarks || undefined,
          lines,
        },
        { silent: true },
      );

      closeCreateModal();
      setForm({
        purchaseOrder: "",
        vehicleNumber: "",
        supplierInvoiceNo: "",
        supplierDcNumber: "",
        eWayBillNo: "",
        transporter: "",
        driverName: "",
        driverPhone: "",
        packageCount: "",
        warehouse: "",
        remarks: "",
        qty: {},
      });
      toast.success(`${data.number} — vehicle logged in`);
    });

  const doReceive = () =>
    run(async () => {
      const lines = Object.entries(recvQty)
        .map(([lineId, v]) => ({
          gateEntryLine: lineId,
          receivedQty: Number(v),
        }))
        .filter((l) => l.receivedQty > 0);
      if (!lines.length)
        throw new Error("Enter a counted quantity on at least one line");

      const { data, meta } = await post(
        `/store/gate-entries/${receiving._id}/grn`,
        {
          warehouse: receiving.warehouse?._id || receiving.warehouse,
          lines,
        },
        { silent: true },
      );

      setReceiving(null);
      setRecvQty({});
      /* The server says what happens next: QC first for raw material, or post. */
      toast.success(
        meta?.message ||
          `Goods receipt ${data.number} raised — post it to put the stock on the ledger`,
      );
    });

  const doTurnAway = () =>
    run(async () => {
      await post(
        `/store/gate-entries/${turningAway._id}/turn-away`,
        { reason },
        { silent: true },
      );
      setTurningAway(null);
      setReason("");
      toast.success("Vehicle turned away");
    });

  const doCloseShort = () =>
    run(async () => {
      const { data } = await post(
        `/procurement/gate-entries/${closingShort._id}/close-short`,
        { reason },
        { silent: true },
      );
      setClosingShort(null);
      setReason("");
      toast.success(
        `${data?.number || closingShort.number} closed short — pending qty (${fmtNum(data?.releasedQty || 0)}) returned to PO for future gate entry`,
      );
    });

  const doReopen = (g) =>
    run(async () => {
      const { data } = await post(
        `/procurement/gate-entries/${g._id}/reopen`,
        { reason: "Reopened partial balance for GRN receipt" },
        { silent: true },
      );
      toast.success(
        `${g.number} reopened (${fmtNum(data?.reopenedQty || g.reopenableQty || 0)} pending ready for GRN)`,
      );
      navigate(`/inventory/grns/from-gate?number=${encodeURIComponent(g.number)}`);
    });

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="Gate entries"
        subtitle="Material arriving against a purchase order, before it is counted into stock"
        actions={
          <>
            <TextInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Vehicle, invoice or PO number"
              style={{ width: 230 }}
            />
            <button
              className="btn btn-ghost"
              onClick={reload}
              disabled={loading}
            >
              <RefreshCw size={14} /> Refresh
            </button>
            {mayEnter && (
              <button
                className="btn btn-signal"
                onClick={() => setCreating(true)}
              >
                <Truck size={14} /> Vehicle in
              </button>
            )}
          </>
        }
      />

      <div className="tabs" style={{ marginBottom: 14 }}>
        {TABS.map((t) => (
          <button
            key={t.key || "all"}
            className={`tab${gateStatus === t.key ? " active" : ""}`}
            onClick={() => setGateStatus(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {loading && <Skeleton height={280} />}

      {!loading && (
        <Panel title={`${(rows || []).length} entry(s)`} padded={false}>
          {(rows || []).length === 0 ? (
            <div style={{ padding: 24 }}>
              <EmptyState
                title="Nothing at the gate"
                body="Log a vehicle in against its purchase order when it arrives. The goods receipt is raised from here once the store has counted it."
                action={
                  mayEnter ? (
                    <button
                      className="btn btn-signal"
                      onClick={() => setCreating(true)}
                    >
                      Vehicle in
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
                    <th>Entry</th>
                    <th>Vehicle</th>
                    <th>Supplier</th>
                    <th>Against</th>
                    <th>Invoice</th>
                    <th className="right">Still to take in</th>
                    <th className="right">On site</th>
                    <th>Gate</th>
                    <th>Receipt</th>
                    <th className="right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(rows || []).map((g) => (
                    <tr key={g._id}>
                      <td>
                        <div className="cell-key mono">{g.number}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {fmtDate(g.entryDate)}
                        </div>
                      </td>
                      <td className="mono">{g.vehicleNumber}</td>
                      <td>{g.supplier?.name || g.partyName || "—"}</td>
                      <td className="mono">
                        {g.purchaseOrderNumber ||
                          (g.sourceType || "").toLowerCase().replace(/_/g, " ")}
                      </td>
                      <td className="mono">
                        {g.supplierInvoiceNo || g.supplierDcNumber || "—"}
                      </td>
                      <td className="right cell-num">
                        {g.outstandingQty > 0 ? (
                          fmtNum(g.outstandingQty)
                        ) : g.gateStatus === "CLOSED" && g.reopenableQty > 0 ? (
                          <span className="tone-warn" title="Closed after partial receipt; pending quantity is still receivable on the PO">
                            {fmtNum(g.reopenableQty)} <small>short</small>
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="right cell-num">
                        {g.hoursOnSite == null ? (
                          <span className="muted">—</span>
                        ) : (
                          <span
                            className={
                              g.hoursOnSite > 24
                                ? "tone-risk"
                                : g.hoursOnSite > 8
                                  ? "tone-warn"
                                  : ""
                            }
                          >
                            <Clock size={10} style={{ verticalAlign: -1 }} />{" "}
                            {g.hoursOnSite}h
                          </span>
                        )}
                      </td>
                      <td>
                        <span
                          className={`s-chip ${GATE_TONE[g.gateStatus] || "s-chip--neutral"}`}
                        >
                          {(g.gateStatus || "")
                            .toLowerCase()
                            .replace(/_/g, " ")}
                        </span>
                      </td>
                      <td>
                        {(g.grns || []).length ? (
                          g.grns.map((r) => (
                            <Link
                              key={r._id}
                              className="mono"
                              to={`/inventory/grns/${r._id}`}
                              style={{ display: "block" }}
                            >
                              {r.number}
                            </Link>
                          ))
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="right">
                        <div
                          className="row"
                          style={{ gap: 6, justifyContent: "flex-end" }}
                        >
                          {["OPEN", "RECEIVED"].includes(g.gateStatus) &&
                            g.outstandingQty > 0 &&
                            (mayReceive ? (
                              <>
                                <Link
                                  className="btn btn-sm btn-signal"
                                  to={`/inventory/grns/from-gate?number=${encodeURIComponent(g.number)}`}
                                >
                                  <PackageCheck size={12} /> Create GRN
                                </Link>
                                {g.gateStatus === "RECEIVED" && (
                                  <button
                                    className="btn btn-sm btn-ghost"
                                    title="Vehicle delivered short — close this gate entry and release pending qty back to the PO for a future truck"
                                    onClick={() => {
                                      setClosingShort(g);
                                      setReason("");
                                    }}
                                  >
                                    Close short
                                  </button>
                                )}
                              </>
                            ) : (
                              <span className="s-chip s-chip--sm s-chip--warn" title="The store creates the GRN from this gate entry">
                                waiting for the store's GRN
                              </span>
                            ))}
                          {g.gateStatus === "CLOSED" &&
                            g.reopenableQty > 0 &&
                            mayReceive && (
                              <button
                                className="btn btn-sm btn-signal"
                                disabled={busy}
                                title={`Reopen ${fmtNum(g.reopenableQty)} unreceived balance on ${g.number} for GRN receipt`}
                                onClick={() => doReopen(g)}
                              >
                                <RotateCcw size={12} /> Reopen &amp; GRN
                              </button>
                            )}
                          {g.gateStatus === "OPEN" && mayEnter && (
                            <button
                              className="btn btn-sm btn-ghost"
                              title="Turn away"
                              onClick={() => {
                                setTurningAway(g);
                                setReason("");
                              }}
                            >
                              <Ban size={12} />
                            </button>
                          )}
                          {g.gateStatus !== "OPEN" &&
                            !g.vehicleOutAt &&
                            mayEnter && (
                              <button
                                className="btn btn-sm btn-ghost"
                                title="Vehicle out"
                                disabled={busy}
                                onClick={() =>
                                  run(
                                    () =>
                                      post(
                                        `/store/gate-entries/${g._id}/vehicle-out`,
                                        {},
                                        { silent: true },
                                      ),
                                    "Vehicle out",
                                  )
                                }
                              >
                                <LogOut size={12} />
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

      {/* ----------------------------- Vehicle in ----------------------------- */}
      <Modal
        open={creating}
        onClose={closeCreateModal}
        title="Log a vehicle in"
        footer={
          <>
            <button className="btn" onClick={closeCreateModal}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={
                busy || !form.purchaseOrder || !form.vehicleNumber.trim()
              }
              onClick={create}
            >
              Log entry
            </button>
          </>
        }
      >
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          This records that material arrived and what the paperwork claims. It
          does not touch stock — the goods receipt does that, once the store has
          counted it.
        </div>

        <Field
          label="Find purchase order"
          hint="Filter by PO number (e.g. PO/2026/00024) or supplier name."
        >
          <TextInput
            value={poSearch}
            onChange={(e) => setPoSearch(e.target.value)}
            placeholder="Search PO number or supplier…"
          />
        </Field>

        <Field
          label="Against purchase order"
          hint="Approved orders still expecting material. If a partially received gate entry is still open on site, count the rest on that gate entry or Close short first."
        >
          <Select
            value={form.purchaseOrder}
            onChange={(e) =>
              setForm({ ...form, purchaseOrder: e.target.value })
            }
            options={(openOrders || []).map((p) => ({
              value: p._id,
              label: `${p.number} — ${p.supplier?.name || ""} (${p.lines.length} line${p.lines.length === 1 ? "" : "s"} due)`,
            }))}
          />
        </Field>

        <div className="field-row">
          <Field label="Vehicle number">
            <TextInput
              value={form.vehicleNumber}
              onChange={(e) =>
                setForm({
                  ...form,
                  vehicleNumber: e.target.value.toUpperCase(),
                })
              }
              placeholder="HP12A3456"
            />
          </Field>
          <Field label="Supplier invoice no.">
            <TextInput
              value={form.supplierInvoiceNo}
              onChange={(e) =>
                setForm({ ...form, supplierInvoiceNo: e.target.value })
              }
            />
          </Field>
          <Field label="Delivery note no.">
            <TextInput
              value={form.supplierDcNumber}
              onChange={(e) =>
                setForm({ ...form, supplierDcNumber: e.target.value })
              }
            />
          </Field>
        </div>

        <div className="field-row">
          <Field label="E-way bill">
            <TextInput
              value={form.eWayBillNo}
              onChange={(e) => setForm({ ...form, eWayBillNo: e.target.value })}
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
          <Field label="Driver">
            <TextInput
              value={form.driverName}
              onChange={(e) => setForm({ ...form, driverName: e.target.value })}
            />
          </Field>
          <Field label="Packages">
            <TextInput
              numeric
              type="number"
              value={form.packageCount}
              onChange={(e) =>
                setForm({ ...form, packageCount: e.target.value })
              }
            />
          </Field>
        </div>

        <Field label="Unload at">
          <Select
            value={form.warehouse}
            onChange={(e) => setForm({ ...form, warehouse: e.target.value })}
            options={(warehouses || []).map((w) => ({
              value: w._id,
              label: `${w.code} — ${w.name}`,
            }))}
          />
        </Field>

        {selectedPo && (
          <>
            <div className="eyebrow" style={{ margin: "14px 0 6px" }}>
              What the invoice says
            </div>
            <p className="hint" style={{ marginTop: 0 }}>
              Copy the figures from the supplier's document, even where they
              differ from the order. The store counts later; the difference
              between the two is the discrepancy.
            </p>
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="right">Still due on PO</th>
                  <th className="right">Invoice qty</th>
                </tr>
              </thead>
              <tbody>
                {selectedPo.lines.map((l) => (
                  <tr key={l._id}>
                    <td>
                      <ItemCell item={l.item} />
                    </td>
                    <td className="right cell-num muted">
                      {fmtNum(l.outstandingQty)} {l.uom?.code || ""}
                    </td>
                    <td className="right">
                      <input
                        className="input num-input"
                        style={{ width: 100, height: 28 }}
                        type="number"
                        min="0"
                        step="any"
                        value={form.qty[l._id] ?? ""}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            qty: { ...f.qty, [l._id]: e.target.value },
                          }))
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}

        <Field label="Remarks">
          <TextArea
            rows={2}
            value={form.remarks}
            onChange={(e) => setForm({ ...form, remarks: e.target.value })}
            placeholder="Seal intact, two cartons dented, etc."
          />
        </Field>
      </Modal>

      {/* ------------------------------- Receive ------------------------------ */}
      <Modal
        open={Boolean(receiving)}
        onClose={() => setReceiving(null)}
        title={`Take into stock — ${receiving?.number || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setReceiving(null)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy}
              onClick={doReceive}
            >
              Raise goods receipt
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          Quantities start at what the invoice claimed. Change any that do not
          match your count — that difference is the discrepancy against the
          supplier's own document. This creates the goods receipt as a draft;
          posting it is what puts the stock on the ledger.
        </p>
        <table className="grid-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Invoice said</th>
              <th className="right">Already taken</th>
              <th className="right">Counted</th>
            </tr>
          </thead>
          <tbody>
            {(detail?.lines || []).map((l) => {
              const outstanding =
                Number(l.documentQty) - Number(l.receivedQty || 0);
              if (outstanding <= 0) return null;
              return (
                <tr key={l._id}>
                  <td>
                    <ItemCell item={l.item} />
                  </td>
                  <td className="right cell-num">
                    {fmtNum(l.documentQty)} {l.uom?.code || ""}
                  </td>
                  <td className="right cell-num muted">
                    {fmtNum(l.receivedQty || 0)}
                  </td>
                  <td className="right">
                    <input
                      className="input num-input"
                      style={{ width: 100, height: 28 }}
                      type="number"
                      min="0"
                      step="any"
                      defaultValue={outstanding}
                      onChange={(e) =>
                        setRecvQty((q) => ({ ...q, [l._id]: e.target.value }))
                      }
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Modal>

      {/* ------------------------------ Turn away ----------------------------- */}
      <Modal
        open={Boolean(turningAway)}
        onClose={() => setTurningAway(null)}
        title={`Turn away ${turningAway?.vehicleNumber || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setTurningAway(null)}>
              Keep it
            </button>
            <button
              className="btn btn-danger"
              disabled={busy || !reason.trim()}
              onClick={doTurnAway}
            >
              Turn away
            </button>
          </>
        }
      >
        <Field
          label="Reason"
          hint="Required. The supplier will ask, and the buyer will need it to raise a debit note."
        >
          <TextArea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Two of six crates damaged in transit; seal broken."
          />
        </Field>
      </Modal>

      {/* ----------------------------- Close short ---------------------------- */}
      <Modal
        open={Boolean(closingShort)}
        onClose={() => setClosingShort(null)}
        title={`Close short — ${closingShort?.number || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setClosingShort(null)}>
              Keep open
            </button>
            <button
              className="btn btn-signal"
              disabled={busy}
              onClick={doCloseShort}
            >
              Close gate entry &amp; release to PO
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          This closes <strong>{closingShort?.number}</strong> and returns the remaining{" "}
          <strong>{fmtNum(closingShort?.outstandingQty || 0)}</strong> uncounted quantity back to PO{" "}
          <strong>{closingShort?.purchaseOrderNumber || ""}</strong> so a future vehicle / new gate entry can receive it.
        </p>
        <Field label="Reason (optional)">
          <TextArea
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Balance quantity to arrive on next truck."
          />
        </Field>
      </Modal>
    </>
  );
}
