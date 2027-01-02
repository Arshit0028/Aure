import GateBillPhoto, { preparePhoto } from "../../components/GateBillPhoto.jsx";
import { exactOrder, matchBill } from "../../components/gateBillMatch.js";
import GateQuantities from "../../components/GateQuantities.jsx";
import { invoiceLines } from "../../components/receiptLines.js";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, Outlet, useNavigate, useLocation } from "react-router-dom";
import { Refused } from "../../auth/RequirePermission.jsx";
import {
  Truck,
  LogIn,
  LogOut,
  ShieldCheck,
  Paperclip,
  ArrowLeftRight,
  Clock,
  TriangleAlert,
  Search,
  RefreshCw,
  X,
  CheckCircle2,
  Ban,
} from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import PlantSwitcher from "../../components/PlantSwitcher.jsx";
import { PageSwap } from "../../components/motion.jsx";
import RouteBoundary from "../../components/RouteBoundary.jsx";
import "../../styles/hr.css";

/**
 * Gate security workspace — modern, tablet- and desktop-friendly guard desk.
 * Inward: vehicle in against a PO (or other), documents photographed, dwell-time
 * tracking, vehicle out / turned away (clean modals, zero window.prompt).
 * Outward: delivery challans with invoice/e-way checks, approved gate passes,
 * and returnable material (RGP) check-back-in. No prices, no stock, no other module.
 */
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const when = (d) =>
  d
    ? new Date(d).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

function dwellLabel(inAt, outAt) {
  if (!inAt) return null;
  const end = outAt ? new Date(outAt).getTime() : Date.now();
  const mins = Math.max(0, Math.round((end - new Date(inAt).getTime()) / 60000));
  const text = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return { text, long: !outAt && mins >= 240 };
}

function GateStatusPill({ status }) {
  const s = String(status || "").toUpperCase();
  const cls =
    s === "OPEN"
      ? "hr-pill--pending"
      : s === "RECEIVED"
        ? "hr-pill--leave"
        : s === "CLOSED"
          ? "hr-pill--active"
          : s === "TURNED_AWAY" || s === "CANCELLED"
            ? "hr-pill--exited"
            : "";
  return <span className={`hr-pill ${cls}`}>{s.replace(/_/g, " ").toLowerCase() || "—"}</span>;
}

export function GateShell() {
  const { user, signOut, can, ready } = useAuth();
  const refused = Boolean(user && ready && !can("gate.read"));
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const nav = [
    { to: "/gate", end: true, label: "Today", icon: ShieldCheck },
    { to: "/gate/inward", label: "Inward", icon: LogIn },
    { to: "/gate/outward", label: "Outward", icon: LogOut },
  ];
  return (
    <div className="hr-app">
      <aside className="hr-side">
        <div className="hr-brand">
          <span className="hr-brand__mark">G</span>
          <div>
            <strong>Gate</strong>
            <small>Security desk</small>
          </div>
        </div>
        <div className="hr-side__plant">
          <PlantSwitcher variant="side" />
        </div>
        <nav className="hr-nav" aria-label="Gate">
          {nav.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end}
              className={({ isActive }) => `hr-nav__item${isActive ? " is-on" : ""}`}
            >
              <n.icon size={16} aria-hidden="true" /> {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="hr-side__foot">
          {(can("inventory.read") || can("admin.read")) && (
            <Link to="/" className="hr-nav__item">
              <ArrowLeftRight size={16} /> Open the ERP
            </Link>
          )}
          <div className="hr-user">
            <span>{user?.name}</span>
            <small>{user?.email}</small>
          </div>
          <button
            type="button"
            className="hr-nav__item hr-signout"
            onClick={async () => {
              await signOut?.();
              navigate("/login");
            }}
          >
            <LogOut size={16} /> Sign out
          </button>
        </div>
      </aside>
      <main className="hr-main">
        {refused ? (
          <Refused needed={["gate.read"]} />
        ) : (
          <RouteBoundary pathname={pathname} contained home="/gate">
            <Suspense fallback={<div className="hr-skel" />}>
              <PageSwap>
                <Outlet />
              </PageSwap>
            </Suspense>
          </RouteBoundary>
        )}
      </main>
    </div>
  );
}

export function GateToday() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [d, setD] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const load = useCallback(() => {
    api
      .get("/gate/dashboard")
      .then((r) => setD(unwrap(r)))
      .catch(() => setD({}));
  }, []);
  useEffect(() => {
    load();
  }, [load, refreshTick]);

  const tiles = [
    { label: "Vehicles on site", value: d?.onSite, hint: "Currently inside gate", icon: Truck, tone: d?.onSite ? "ok" : null },
    { label: "Inward today", value: d?.inToday, hint: "Trucks logged in today", icon: LogIn, tone: null },
    { label: "Passes waiting to leave", value: d?.passesWaitingToLeave, hint: "Approved outward passes", icon: LogOut, tone: d?.passesWaitingToLeave ? "warn" : null },
    { label: "Returnable overdue", value: d?.rgpOverdue, hint: "RGP past return date", icon: TriangleAlert, tone: d?.rgpOverdue ? "warn" : null },
  ];
  const gateOf = !d ? "" : d.plants === "ALL" ? "All plants" : (d.plants || []).map((p) => p.code).join(", ");

  return (
    <div className="hr-page">
      <header className="hr-head">
        <div>
          <h1>Gate{gateOf ? ` · ${gateOf}` : ""} — today</h1>
          <p className="hr-muted">
            {new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
          </p>
        </div>
        <div className="hr-actions">
          <button type="button" className="btn" onClick={() => setRefreshTick((t) => t + 1)}>
            <RefreshCw size={14} /> Refresh
          </button>
          <Link className="btn" to="/gate/outward">
            <LogOut size={14} /> Outward queue
          </Link>
          {can("gate.create") && (
            <button type="button" className="btn btn--primary" onClick={() => navigate("/gate/inward?new=1")}>
              <Truck size={14} /> Record vehicle in
            </button>
          )}
        </div>
      </header>

      {d?.noPlant && (
        <p className="hr-warn">
          This login is not assigned to a plant, so no gate data can be shown. Ask an administrator to assign your plant (Setup › Access).
        </p>
      )}

      <div className="hr-grid hr-grid--4">
        {tiles.map((t) => (
          <div key={t.label} className={`hr-stat${t.tone ? ` hr-stat--${t.tone}` : ""}`}>
            <span className="hr-stat__label">
              <t.icon size={14} /> {t.label}
            </span>
            <span className="hr-stat__value">{t.value ?? "…"}</span>
            <span className="hr-stat__hint">{t.hint}</span>
          </div>
        ))}
      </div>

      <GateInward compact refreshSignal={refreshTick} onChanged={load} />
    </div>
  );
}

function Docs({ type, id }) {
  const toast = useToast();
  const [list, setList] = useState(null);
  const load = () =>
    api
      .get(`/gate/documents/${type}/${id}`)
      .then((r) => setList(unwrap(r) || []))
      .catch(() => setList([]));
  useEffect(() => {
    load();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const add = async (file) => {
    const fd = new FormData();
    fd.append("file", file);
    try {
      await api.post(`/gate/documents/${type}/${id}`, fd);
      toast.success("Document attached");
      load();
    } catch (e) {
      toast.error(err(e));
    }
  };
  const open = async (docId) => {
    const r = await api.get(`/gate/document/${docId}`, { responseType: "blob" });
    window.open(URL.createObjectURL(r.data), "_blank", "noopener");
  };
  return (
    <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
      {(list || []).map((d) => (
        <button key={d._id} type="button" className="hr-chip" style={{ border: "1px solid var(--line)", cursor: "pointer" }} onClick={() => open(d._id)}>
          <Paperclip size={11} /> {d.fileName}
        </button>
      ))}
      <label className="hr-link" style={{ cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 3 }}>
        <Paperclip size={12} /> add
        <input
          type="file"
          accept="image/*,application/pdf"
          capture="environment"
          hidden
          onChange={(e) => e.target.files[0] && add(e.target.files[0])}
        />
      </label>
    </span>
  );
}

export function GateInward({ compact = false, refreshSignal = 0, onChanged }) {
  const toast = useToast();
  const { can } = useAuth();
  const { search } = useLocation();
  const [view, setView] = useState("ONSITE");
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(null);
  const [turnAwayTarget, setTurnAwayTarget] = useState(null);
  const [turnAwayReason, setTurnAwayReason] = useState("");
  const [orders, setOrders] = useState([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    api
      .get("/gate/inward", { params: { view } })
      .then((r) => setRows(unwrap(r) || []))
      .catch((e) => toast.error(err(e)))
      .finally(() => setLoading(false));
  }, [view]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    load();
  }, [load, refreshSignal]);

  const [scan, setScan] = useState(null);
  const [reviewed, setReviewed] = useState(false);
  const launched = useRef(false);
  const searchId = useRef(0);
  const findPo = useCallback(async q => {
    const id = ++searchId.current;
    const rows = unwrap(await api.get("/gate/open-orders", { params: { search: q } })) || [];
    if (id !== searchId.current) return [];
    setOrders(rows);
    return rows;
  }, []);

  const readPhoto = async original => {
    if (form.purchaseOrder && Object.values(form.qty).some(Boolean) &&
        !window.confirm("Replace the entered quantities with a new bill review?")) return;
    ++searchId.current;
    setScan({ loading: true });
    setReviewed(false);
    let file;
    let bill;
    try {
      file = await preparePhoto(original);
      const data = new FormData();
      data.append("file", file);
      bill = unwrap(await api.post("/gate/bill-preview", data, { timeout: 55000, silent: true }));
      const rows = await findPo(bill.poNumber || "");
      const order = exactOrder(bill, rows);
      if (!order && !rows.length && bill.poNumber) await findPo("");
      setForm(prev => prev && ({ ...prev, invoiceNo: bill.invoiceNo, invoiceDate: bill.invoiceDate,
        driverName: bill.driverName || prev.driverName, driverPhone: bill.driverPhone || prev.driverPhone,
        vehicleNumber: bill.vehicleNumber || prev.vehicleNumber,
        purchaseOrder: order?._id || "", qty: matchBill(bill, order).qty }));
      setScan({ file, bill });
    } catch (e) {
      if (file) setForm(prev => prev && ({ ...prev, purchaseOrder: "", qty: {}, invoiceNo: bill?.invoiceNo || "", invoiceDate: bill?.invoiceDate || "" }));
      setScan({ file, bill, error: err(e) });
    }
  };

  const openVehicleIn = useCallback(() => {
    setScan(null);
    setReviewed(false);
    setForm({
      sourceType: "PURCHASE_ORDER",
      vehicleNumber: "",
      driverName: "",
      driverPhone: "",
      invoiceNo: "",
      purchaseOrder: "", qty: {},
      partyName: "",
      remarks: "",
    });
    findPo("").catch(() => setOrders([]));
  }, [findPo]);

  useEffect(() => {
    if (compact || new URLSearchParams(search).get("new") !== "1") {
      launched.current = false;
    } else if (!launched.current && can("gate.create")) {
      launched.current = true;
      openVehicleIn();
    }
  }, [compact, search, can, openVehicleIn]);

  const act = async (fn, ok) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      setForm(null);
      setScan(null);
      setTurnAwayTarget(null);
      setTurnAwayReason("");
      load();
      onChanged?.();
    } catch (e) {
      toast.error(err(e));
    } finally {
      setBusy(false);
    }
  };

  const cancelArrival = () => { setForm(null); setScan(null); setReviewed(false); };
  const selectedOrder = orders.find((o) => o._id === form?.purchaseOrder);
  const recordArrival = () => {
    const { qty, ...payload } = form;
    if (payload.sourceType === "PURCHASE_ORDER") {
      payload.lines = invoiceLines(selectedOrder?.lines, qty);
      if (!payload.lines.length) throw new Error("Enter at least one invoice quantity.");
    } else delete payload.purchaseOrder;
    if (scan?.file) {
      if (!reviewed || !selectedOrder) throw new Error("Review the bill and PO first.");
      const data = new FormData();
      data.append("entry", JSON.stringify({ ...payload, reviewed }));
      data.append("file", scan.file);
      return api.post("/gate/inward-bill", data);
    }
    return api.post("/gate/inward", payload);
  };

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return rows;
    return rows.filter((g) =>
      [g.number, g.vehicleNumber, g.driverName, g.driverPhone, g.party, g.purchaseOrder, g.invoiceNo]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(term),
    );
  }, [rows, query]);

  return (
    <div className={compact ? "" : "hr-page"}>
      {!compact && (
        <header className="hr-head">
          <div>
            <h1>Inward register</h1>
            <p className="hr-muted">Log arriving vehicles, link Purchase Orders, attach challans, and check vehicles out.</p>
          </div>
          <div className="hr-actions">
            <button type="button" className="btn" onClick={load} disabled={loading}>
              <RefreshCw size={14} /> Refresh
            </button>
            {can("gate.create") && (
              <button type="button" className="btn btn--primary" disabled={!!form} onClick={openVehicleIn}>
                <Truck size={14} /> Vehicle in
              </button>
            )}
          </div>
        </header>
      )}

      {form && (
        <fieldset disabled={busy || scan?.loading} onChangeCapture={() => setReviewed(false)} className="hr-card" style={{ minWidth: 0, padding: 16, display: "grid", gap: 12, marginBottom: compact ? 14 : 0, borderColor: "#14b8a6" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <Truck size={16} /> Record arriving vehicle
            </strong>
            <button type="button" className="btn btn--ghost btn--sm" onClick={cancelArrival} aria-label="Close">
              <X size={14} />
            </button>
          </div>
          {form.sourceType === "PURCHASE_ORDER" && <GateBillPhoto scan={scan} order={selectedOrder}
            onPhoto={readPhoto} onRemove={openVehicleIn} />}
          <div className="hr-form">
            <label className="hr-field">
              <span>Against</span>
              <select className="input" disabled={!!scan?.file} value={form.sourceType} onChange={(e) => setForm({ ...form, sourceType: e.target.value })}>
                <option value="PURCHASE_ORDER">Purchase order</option>
                <option value="OTHER">Other (no PO)</option>
              </select>
            </label>
            {form.sourceType === "PURCHASE_ORDER" ? (
              <label className="hr-field hr-field--wide">
                <span>Purchase order *</span>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 8 }}>
                  <input className="input" key={scan?.file ? "bill" : "manual"} placeholder="Search PO or supplier…" onChange={(e) => {
                    setForm({ ...form, purchaseOrder: "", qty: {} });
                    findPo(e.target.value).catch(e => toast.error(err(e)));
                  }} />
                  <select className="input" value={form.purchaseOrder} onChange={(e) => {
                    const order = orders.find(o => o._id === e.target.value);
                    setForm({ ...form, purchaseOrder: e.target.value, qty: scan?.bill ? matchBill(scan.bill, order).qty : {} });
                  }}>
                    <option value="">Choose PO…</option>
                    {orders.map((o) => (
                      <option key={o._id} value={o._id}>
                        {o.number} · {o.supplier}
                      </option>
                    ))}
                  </select>
                </div>
              </label>
            ) : (
              <label className="hr-field">
                <span>From (party) *</span>
                <input className="input" value={form.partyName} onChange={(e) => setForm({ ...form, partyName: e.target.value })} placeholder="Supplier / courier / visitor" />
              </label>
            )}
            <label className="hr-field">
              <span>Vehicle no. *</span>
              <input className="input" value={form.vehicleNumber} onChange={(e) => setForm({ ...form, vehicleNumber: e.target.value.toUpperCase() })} placeholder="HR55AB1234" />
            </label>
            <label className="hr-field">
              <span>Driver name</span>
              <input className="input" value={form.driverName} onChange={(e) => setForm({ ...form, driverName: e.target.value })} />
            </label>
            <label className="hr-field">
              <span>Driver&apos;s phone</span>
              <input className="input" inputMode="tel" value={form.driverPhone} onChange={(e) => setForm({ ...form, driverPhone: e.target.value })} />
            </label>
            <label className="hr-field">
              <span>Invoice / challan no.</span>
              <input className="input" value={form.invoiceNo} onChange={(e) => setForm({ ...form, invoiceNo: e.target.value })} />
            </label>
            <label className="hr-field">
              <span>Remarks</span>
              <input className="input" value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} placeholder="Seal no., packages, notes…" />
            </label>
            {scan?.file && <label className="hr-field"><span>Bill date</span>
              <input className="input" type="date" value={form.invoiceDate || ""} onChange={e => setForm({ ...form, invoiceDate: e.target.value })}/>
            </label>}
          </div>
          {form.sourceType === "PURCHASE_ORDER" && selectedOrder && (
            <GateQuantities lines={selectedOrder.lines} qty={form.qty} onChange={(qty) => setForm({ ...form, qty })} />
          )}
          {scan?.file && <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)}/>
            I checked the supplier, PO, invoice number, vehicle and all delivered quantities against the photo.
          </label>}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button type="button" className="btn" onClick={cancelArrival}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy || (scan?.file && (!reviewed || !form.invoiceNo.trim() || !selectedOrder || !Object.values(form.qty).some(q => Number(q) > 0))) || !form.vehicleNumber.trim() || (form.sourceType === "PURCHASE_ORDER" && !form.purchaseOrder)}
              onClick={() => act(recordArrival, "Vehicle logged in — Store notified")}
            >
              <CheckCircle2 size={14} /> {busy ? "Recording…" : scan?.file ? "Log entry & attach bill" : "Record vehicle in"}
            </button>
          </div>
        </fieldset>
      )}

      <div className="hr-card">
        <div className="hr-toolbar">
          <div style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
            {[
              ["ONSITE", "On site"],
              ["TODAY", "Today"],
              ["ALL", "History"],
            ].map(([k, l]) => (
              <button key={k} type="button" className={`chip${view === k ? " is-on" : ""}`} onClick={() => setView(k)}>
                {l}
              </button>
            ))}
          </div>
          <label className="hr-search">
            <Search size={14} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search vehicle, PO, supplier or challan…"
            />
          </label>
          {compact && can("gate.create") && !form && (
            <button type="button" className="btn btn--sm btn--primary" onClick={openVehicleIn}>
              <Truck size={13} /> Vehicle in
            </button>
          )}
          <span className="hr-muted hr-small">{visible.length} entr{visible.length === 1 ? "y" : "ies"}</span>
        </div>

        <div className="hr-table-wrap">
          <table className="hr-table">
            <thead>
              <tr>
                <th>Entry &amp; status</th>
                <th>Vehicle &amp; driver</th>
                <th>From</th>
                <th>PO / invoice</th>
                <th>In / dwell</th>
                <th>Out</th>
                <th>Documents</th>
                <th className="r">Action</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((g) => {
                const dwell = dwellLabel(g.at, g.outAt);
                return (
                  <tr key={g._id}>
                    <td className="hr-nowrap">
                      <div className="hr-mono">{g.number}</div>
                      <div style={{ marginTop: 3 }}>
                        <GateStatusPill status={g.status} />
                      </div>
                    </td>
                    <td>
                      <strong>{g.vehicleNumber}</strong>
                      <div className="hr-muted hr-small">{[g.driverName, g.driverPhone].filter(Boolean).join(" · ") || "—"}</div>
                    </td>
                    <td>{g.party || "—"}</td>
                    <td className="hr-small">
                      <div className="hr-mono">{g.purchaseOrder || "No PO"}</div>
                      {g.invoiceNo && <div className="hr-muted">Challan {g.invoiceNo}</div>}
                    </td>
                    <td className="hr-small hr-nowrap">
                      <div>{when(g.at)}</div>
                      {dwell && (
                        <div className={dwell.long ? "hr-warn-text" : "hr-muted"} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                          <Clock size={11} /> {g.outAt ? dwell.text : `On site ${dwell.text}`}
                        </div>
                      )}
                    </td>
                    <td className="hr-small hr-nowrap">{when(g.outAt)}</td>
                    <td>
                      <Docs type="GateEntry" id={g._id} />
                    </td>
                    <td className="r hr-nowrap">
                      {!g.outAt && can("gate.update") ? (
                        <div style={{ display: "inline-flex", gap: 6, justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            className="btn btn--sm btn--primary"
                            disabled={busy}
                            onClick={() => act(() => api.post(`/gate/inward/${g._id}/out`), `${g.vehicleNumber} checked out`)}
                          >
                            Vehicle out
                          </button>
                          {g.status === "OPEN" && (
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              disabled={busy}
                              onClick={() => {
                                setTurnAwayTarget(g);
                                setTurnAwayReason("");
                              }}
                            >
                              <Ban size={13} /> Turn away
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="hr-muted hr-small">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!loading && !visible.length && (
          <p className="hr-empty" style={{ textAlign: "center" }}>
            {query ? "No gate entries match your search." : view === "ONSITE" ? "No vehicles currently on site." : "No gate entries recorded."}
          </p>
        )}
      </div>

      {turnAwayTarget && (
        <div className="hr-modal" role="dialog" aria-modal="true" aria-label="Turn away vehicle">
          <div className="hr-modal__box" style={{ maxWidth: 460 }}>
            <div className="hr-modal__head">
              <strong>Turn away {turnAwayTarget.vehicleNumber}</strong>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setTurnAwayTarget(null)}>
                <X size={14} />
              </button>
            </div>
            <p className="hr-muted hr-small" style={{ marginTop: 6 }}>
              Entry <span className="hr-mono">{turnAwayTarget.number}</span> · {turnAwayTarget.party || "—"}. Enter why the vehicle is being turned away (min 5 characters).
            </p>
            <label className="hr-field" style={{ marginTop: 10 }}>
              <span>Reason *</span>
              <input
                className="input"
                autoFocus
                value={turnAwayReason}
                onChange={(e) => setTurnAwayReason(e.target.value)}
                placeholder="e.g. Wrong PO, damaged material, missing invoice"
              />
            </label>
            <div className="hr-modal__actions">
              <button type="button" className="btn" onClick={() => setTurnAwayTarget(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || turnAwayReason.trim().length < 5}
                onClick={() =>
                  act(
                    () => api.post(`/gate/inward/${turnAwayTarget._id}/turn-away`, { reason: turnAwayReason.trim() }),
                    `${turnAwayTarget.vehicleNumber} turned away`,
                  )
                }
              >
                Confirm turn away
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function GateOutward() {
  const toast = useToast();
  const { can } = useAuth();
  const [view, setView] = useState("WAITING");
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [exitTarget, setExitTarget] = useState(null);
  const [exitVehicle, setExitVehicle] = useState("");

  const load = useCallback(() => {
    setLoading(true);
    api
      .get("/gate/outward", { params: { view } })
      .then((r) => setRows(unwrap(r) || []))
      .catch((e) => toast.error(err(e)))
      .finally(() => setLoading(false));
  }, [view]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    load();
  }, [load]);

  const act = async (fn, ok) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      setExitTarget(null);
      setExitVehicle("");
      load();
    } catch (e) {
      toast.error(err(e));
    } finally {
      setBusy(false);
    }
  };

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return rows;
    return rows.filter((p) =>
      [p.number, p.type, p.party, p.vehicleNumber, ...(p.lines || []).map((l) => l.item)]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(term),
    );
  }, [rows, query]);

  return (
    <div className="hr-page">
      <header className="hr-head">
        <div>
          <h1>Outward register</h1>
          <p className="hr-muted">Customer dispatches leaving on delivery challans, approved RGP/NRGP gate passes, and returnable material coming back.</p>
        </div>
        <div className="hr-actions">
          <button type="button" className="btn" onClick={load} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </header>

      <GateShipments />

      <div className="hr-card">
        <div className="hr-toolbar">
          <div style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
            {[
              ["WAITING", "Waiting to leave"],
              ["RGP_OUT", "Returnable — out"],
              ["ALL", "History"],
            ].map(([k, l]) => (
              <button key={k} type="button" className={`chip${view === k ? " is-on" : ""}`} onClick={() => setView(k)}>
                {l}
              </button>
            ))}
          </div>
          <label className="hr-search">
            <Search size={14} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search gate pass, party, vehicle or material…" />
          </label>
          <span className="hr-muted hr-small">{visible.length} pass{visible.length === 1 ? "" : "es"}</span>
        </div>

        <div className="hr-table-wrap">
          <table className="hr-table">
            <thead>
              <tr>
                <th>Gate pass</th>
                <th>To</th>
                <th>Material</th>
                <th>Left</th>
                <th>Return / due</th>
                <th>Documents</th>
                <th className="r">Action</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((p) => {
                const overdue = p.type === "RGP" && p.exitedAt && !p.returnedInAt && p.expectedReturnDate && new Date(p.expectedReturnDate) < new Date();
                return (
                  <tr key={p._id}>
                    <td className="hr-nowrap">
                      <div className="hr-mono">{p.number}</div>
                      <div className="hr-muted hr-small">
                        <span className={`hr-pill ${p.type === "RGP" ? "hr-pill--leave" : ""}`}>{p.type}</span>
                        {p.purpose ? ` · ${String(p.purpose).toLowerCase().replace(/_/g, " ")}` : ""}
                      </div>
                    </td>
                    <td>{p.party || "—"}</td>
                    <td className="hr-small">{p.lines.map((l) => `${l.item} × ${l.qty}${l.uom ? ` ${l.uom}` : ""}`).join("; ")}</td>
                    <td className="hr-small hr-nowrap">{p.exitedAt ? `${when(p.exitedAt)}${p.vehicleNumber ? ` · ${p.vehicleNumber}` : ""}` : "Waiting"}</td>
                    <td className="hr-small hr-nowrap">
                      {p.returnedInAt ? (
                        <span className="hr-pill hr-pill--active">Back {when(p.returnedInAt)}</span>
                      ) : p.type === "RGP" ? (
                        <span className={overdue ? "hr-pill hr-pill--exited" : "hr-muted"}>
                          {overdue ? "Overdue · " : "Due "}
                          {p.expectedReturnDate ? new Date(p.expectedReturnDate).toLocaleDateString("en-IN") : "—"}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      <Docs type="GatePass" id={p._id} />
                    </td>
                    <td className="r hr-nowrap">
                      {can("gate.update") && !p.exitedAt && (
                        <button
                          type="button"
                          className="btn btn--sm btn--primary"
                          disabled={busy}
                          onClick={() => {
                            setExitTarget(p);
                            setExitVehicle(p.vehicleNumber || "");
                          }}
                        >
                          Check out
                        </button>
                      )}
                      {can("gate.update") && p.type === "RGP" && p.exitedAt && !p.returnedInAt && (
                        <button
                          type="button"
                          className="btn btn--sm btn--primary"
                          disabled={busy}
                          onClick={() => act(() => api.post(`/gate/outward/${p._id}/return-in`, {}), `${p.number} checked back in`)}
                        >
                          Material back in
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!loading && !visible.length && (
          <p className="hr-empty" style={{ textAlign: "center" }}>
            {query ? "No gate passes match your search." : "Nothing waiting in this view."}
          </p>
        )}
      </div>

      {exitTarget && (
        <div className="hr-modal" role="dialog" aria-modal="true" aria-label="Check out gate pass">
          <div className="hr-modal__box" style={{ maxWidth: 440 }}>
            <div className="hr-modal__head">
              <strong>Check out {exitTarget.number}</strong>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setExitTarget(null)}>
                <X size={14} />
              </button>
            </div>
            <p className="hr-muted hr-small" style={{ marginTop: 6 }}>
              {exitTarget.type} to <strong>{exitTarget.party || "—"}</strong>. Confirm the vehicle number leaving the gate.
            </p>
            <label className="hr-field" style={{ marginTop: 10 }}>
              <span>Vehicle number *</span>
              <input
                className="input"
                autoFocus
                value={exitVehicle}
                onChange={(e) => setExitVehicle(e.target.value.toUpperCase())}
                placeholder="HR55XY1234"
              />
            </label>
            <div className="hr-modal__actions">
              <button type="button" className="btn" onClick={() => setExitTarget(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || !exitVehicle.trim()}
                onClick={() =>
                  act(
                    () => api.post(`/gate/outward/${exitTarget._id}/exit`, { vehicleNumber: exitVehicle.trim() }),
                    `${exitTarget.number} checked out`,
                  )
                }
              >
                Confirm exit
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Dispatches waiting at the gate (O2C-604): a delivery challan is issued; the vehicle leaves only
 * with the posted tax invoice and, above the e-way bill limit, the e-way bill. No prices.
 */
function GateShipments() {
  const toast = useToast();
  const { can } = useAuth();
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState(null);
  const load = () =>
    api
      .get("/dispatch/gate/shipments")
      .then((r) => setRows(unwrap(r) || []))
      .catch(() => setRows([]));
  useEffect(() => {
    load();
  }, []);
  const out = async () => {
    setBusy(true);
    try {
      await api.post(`/dispatch/shipments/${form.id}/gate-out`, {
        vehicleNumber: form.vehicleNumber,
        ewayBillNumber: form.ewayBillNumber || undefined,
        ewayExemptReason: form.ewayExemptReason || undefined,
        remarks: form.remarks || undefined,
      });
      toast.success(`${form.challan} dispatched out`);
      setForm(null);
      load();
    } catch (e) {
      toast.error(err(e));
    } finally {
      setBusy(false);
    }
  };
  if (!rows.length) return null;
  return (
    <div className="hr-card" style={{ marginBottom: 14 }}>
      <div className="hr-toolbar">
        <strong>Dispatches on a delivery challan — waiting to leave ({rows.length})</strong>
      </div>
      <div className="hr-table-wrap">
        <table className="hr-table">
          <thead>
            <tr>
              <th>Challan / gate pass</th>
              <th>To</th>
              <th>Goods</th>
              <th>Vehicle</th>
              <th>Invoice · e-way bill</th>
              <th className="r">Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((g) => (
              <tr key={g._id}>
                <td className="hr-nowrap">
                  <div className="hr-mono">{g.challanNumber || g.number}</div>
                  <div className="hr-muted hr-small">
                    {g.gatePassNumber || ""} · {g.number}
                  </div>
                </td>
                <td>
                  <strong>{g.customer || "—"}</strong>
                  <div className="hr-muted hr-small">{g.salesOrderNumber}</div>
                </td>
                <td className="hr-small">
                  {g.lines.map((l) => `${l.item} × ${l.quantity}`).join("; ")}
                  {g.packages ? ` · ${g.packages} package(s)` : ""}
                </td>
                <td>
                  <strong>{g.vehicleNumber || "—"}</strong>
                  <div className="hr-muted hr-small">
                    {[g.transporter, g.driverName, g.lrNumber ? `LR ${g.lrNumber}` : ""].filter(Boolean).join(" · ")}
                  </div>
                </td>
                <td className="hr-small">
                  {g.invoiceNumber || "no invoice yet"}
                  {g.ewayBillNumber ? ` · EWB ${g.ewayBillNumber}` : g.ewayExemptReason ? " · no EWB needed" : ""}
                  {!g.canLeave && <div className="hr-warn-text">{g.blockers.join(" ")}</div>}
                </td>
                <td className="r hr-nowrap">
                  {can("gate.update", "dispatch.update") && (
                    <button
                      type="button"
                      className="btn btn--sm btn--primary"
                      disabled={busy}
                      onClick={() =>
                        setForm({
                          id: g._id,
                          challan: g.challanNumber || g.number,
                          expected: g.vehicleNumber || "",
                          vehicleNumber: g.vehicleNumber || "",
                          ewayBillNumber: g.ewayBillNumber || "",
                          ewayExemptReason: "",
                          remarks: "",
                        })
                      }
                    >
                      Check out
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {form && (
        <div className="hr-form" style={{ padding: 14, marginTop: 10, borderTop: "1px solid var(--line)" }}>
          <label className="hr-field">
            <span>Vehicle at the gate *</span>
            <input className="input" value={form.vehicleNumber} onChange={(e) => setForm({ ...form, vehicleNumber: e.target.value.toUpperCase() })} />
          </label>
          <label className="hr-field">
            <span>E-way bill no. (12 digits)</span>
            <input className="input" inputMode="numeric" value={form.ewayBillNumber} onChange={(e) => setForm({ ...form, ewayBillNumber: e.target.value })} />
          </label>
          {!form.ewayBillNumber && (
            <label className="hr-field">
              <span>No e-way bill because…</span>
              <input className="input" value={form.ewayExemptReason} onChange={(e) => setForm({ ...form, ewayExemptReason: e.target.value })} />
            </label>
          )}
          <label className="hr-field">
            <span>
              {form.expected && form.vehicleNumber.replace(/\s+/g, "") !== form.expected
                ? `Why not ${form.expected}? (10+ characters)`
                : "Remarks (seal no., etc.)"}
            </span>
            <input className="input" value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} />
          </label>
          <div className="hr-field--wide" style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button type="button" className="btn" onClick={() => setForm(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn--primary" disabled={busy || !form.vehicleNumber} onClick={out}>
              Let {form.challan} out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default GateShell;
