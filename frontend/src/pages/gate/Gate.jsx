import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useNavigate, useLocation } from "react-router-dom";
import { Refused } from "../../auth/RequirePermission.jsx";
import { Truck, LogIn, LogOut, ShieldCheck, Paperclip, ArrowLeftRight } from "lucide-react";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import PlantSwitcher from "../../components/PlantSwitcher.jsx";
import "../../styles/hr.css";

/**
 * Gate security workspace — the only screens a guard has. Inward: vehicle in
 * against a PO (or other), documents photographed, vehicle out / turned away.
 * Outward: approved gate passes leave with time and vehicle; returnable
 * material is checked back in. No prices, no stock, no other module.
 */
import { unwrap } from "../../api/client.js";
import { Suspense } from "react";
import { PageSwap } from "../../components/motion.jsx";
import RouteBoundary from "../../components/RouteBoundary.jsx";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

export function GateShell() {
  const { user, signOut, can, ready } = useAuth();
  /* Every gate screen reads gate data; without gate.read the address shows the same
     refusal as the ERP shell instead of empty tables. */
  const refused = Boolean(user && ready && !can("gate.read"));
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const nav = [{ to: "/gate", end: true, label: "Today", icon: ShieldCheck }, { to: "/gate/inward", label: "Inward", icon: LogIn }, { to: "/gate/outward", label: "Outward", icon: LogOut }];
  return (
    <div className="hr-app">
      <aside className="hr-side">
        <div className="hr-brand"><span className="hr-brand__mark">G</span><div><strong>Gate</strong><small>Security desk</small></div></div>
        <div className="hr-side__plant"><PlantSwitcher variant="side" /></div>
        <nav className="hr-nav" aria-label="Gate">
          {nav.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => `hr-nav__item${isActive ? " is-on" : ""}`}><n.icon size={16} aria-hidden="true" /> {n.label}</NavLink>
          ))}
        </nav>
        <div className="hr-side__foot">
          {(can("inventory.read") || can("admin.read")) && <Link to="/" className="hr-nav__item"><ArrowLeftRight size={16} /> Open the ERP</Link>}
          <div className="hr-user"><span>{user?.name}</span><small>{user?.email}</small></div>
          <button type="button" className="hr-nav__item hr-signout" onClick={async () => { await signOut?.(); navigate("/login"); }}><LogOut size={16} /> Sign out</button>
        </div>
      </aside>
      <main className="hr-main">{refused ? <Refused needed={["gate.read"]} /> : <RouteBoundary pathname={pathname} contained home="/gate"><Suspense fallback={<div className="hr-skel" />}><PageSwap><Outlet /></PageSwap></Suspense></RouteBoundary>}</main>
    </div>
  );
}

export function GateToday() {
  const [d, setD] = useState(null);
  useEffect(() => { api.get("/gate/dashboard").then((r) => setD(unwrap(r))).catch(() => setD({})); }, []);
  const tiles = [["Vehicles on site", d?.onSite], ["Inward today", d?.inToday], ["Gate passes waiting to leave", d?.passesWaitingToLeave], ["Returnable material overdue", d?.rgpOverdue]];
  /* Which gate: the plant(s) this desk covers right now. */
  const gateOf = !d ? "" : d.plants === "ALL" ? "All plants" : (d.plants || []).map((p) => p.code).join(", ");
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Gate{gateOf ? ` · ${gateOf}` : ""} — today</h1><p className="hr-muted">{new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })}</p></div></header>
      {d?.noPlant && <p className="hr-warn">This login is not assigned to a plant, so no gate data can be shown. Ask an administrator to assign your plant (Setup › Access).</p>}
      <div className="hr-grid">{tiles.map(([l, v]) => <div key={l} className={`hr-stat${l.includes("overdue") && v ? " hr-stat--warn" : ""}`}><span className="hr-stat__label">{l}</span><span className="hr-stat__value">{v ?? "…"}</span></div>)}</div>
      <GateInward compact />
    </div>
  );
}

function Docs({ type, id }) {
  const toast = useToast();
  const [list, setList] = useState(null);
  const load = () => api.get(`/gate/documents/${type}/${id}`).then((r) => setList(unwrap(r) || [])).catch(() => setList([]));
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const add = async (file) => {
    const fd = new FormData(); fd.append("file", file);
    try { await api.post(`/gate/documents/${type}/${id}`, fd); toast.success("Document added"); load(); } catch (e) { toast.error(err(e)); }
  };
  const open = async (docId) => { const r = await api.get(`/gate/document/${docId}`, { responseType: "blob" }); window.open(URL.createObjectURL(r.data), "_blank", "noopener"); };
  return (
    <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
      {(list || []).map((d) => <button key={d._id} className="hr-link" onClick={() => open(d._id)}>{d.fileName}</button>)}
      <label className="hr-link" style={{ cursor: "pointer" }}><Paperclip size={12} /> add<input type="file" accept="image/*,application/pdf" capture="environment" hidden onChange={(e) => e.target.files[0] && add(e.target.files[0])} /></label>
    </span>
  );
}

export function GateInward({ compact = false }) {
  const toast = useToast();
  const { can } = useAuth();
  const [view, setView] = useState("ONSITE");
  const [rows, setRows] = useState([]);
  const [form, setForm] = useState(null);
  const [orders, setOrders] = useState([]);
  const [busy, setBusy] = useState(false);
  const load = () => api.get("/gate/inward", { params: { view } }).then((r) => setRows(unwrap(r) || [])).catch((e) => toast.error(err(e)));
  useEffect(() => { load(); }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  const findPo = (q) => api.get("/gate/open-orders", { params: { search: q } }).then((r) => setOrders(unwrap(r) || [])).catch(() => {});
  const act = async (fn, ok) => { setBusy(true); try { await fn(); toast.success(ok); setForm(null); load(); } catch (e) { toast.error(err(e)); } finally { setBusy(false); } };
  return (
    <div className={compact ? "" : "hr-page"}>
      {!compact && <header className="hr-head"><div><h1>Inward</h1><p className="hr-muted">Vehicles bringing material in.</p></div>
        {can("gate.create") && <button className="btn btn--primary" onClick={() => { setForm({ sourceType: "PURCHASE_ORDER", vehicleNumber: "", driverName: "", driverPhone: "", invoiceNo: "", purchaseOrder: "", partyName: "", remarks: "" }); findPo(""); }}><Truck size={14} /> Vehicle in</button>}</header>}
      {form && (
        <div className="hr-card" style={{ padding: 14, display: "grid", gap: 8 }}>
          <div className="hr-form">
            <label className="hr-field"><span>Against</span><select className="input" value={form.sourceType} onChange={(e) => setForm({ ...form, sourceType: e.target.value })}><option value="PURCHASE_ORDER">Purchase order</option><option value="OTHER">Other (no PO)</option></select></label>
            {form.sourceType === "PURCHASE_ORDER"
              ? <label className="hr-field"><span>Purchase order</span><input className="input" placeholder="Search PO or supplier" onChange={(e) => findPo(e.target.value)} />
                  <select className="input" value={form.purchaseOrder} onChange={(e) => setForm({ ...form, purchaseOrder: e.target.value })}><option value="">Choose…</option>{orders.map((o) => <option key={o._id} value={o._id}>{o.number} · {o.supplier}</option>)}</select></label>
              : <label className="hr-field"><span>From (party)</span><input className="input" value={form.partyName} onChange={(e) => setForm({ ...form, partyName: e.target.value })} /></label>}
            <label className="hr-field"><span>Vehicle no.</span><input className="input" value={form.vehicleNumber} onChange={(e) => setForm({ ...form, vehicleNumber: e.target.value.toUpperCase() })} /></label>
            <label className="hr-field"><span>Driver</span><input className="input" value={form.driverName} onChange={(e) => setForm({ ...form, driverName: e.target.value })} /></label>
            <label className="hr-field"><span>Driver's phone</span><input className="input" value={form.driverPhone} onChange={(e) => setForm({ ...form, driverPhone: e.target.value })} /></label>
            <label className="hr-field"><span>Invoice / challan no.</span><input className="input" value={form.invoiceNo} onChange={(e) => setForm({ ...form, invoiceNo: e.target.value })} /></label>
            <label className="hr-field"><span>Remarks</span><input className="input" value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} /></label>
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}><button className="btn" onClick={() => setForm(null)}>Cancel</button>
            <button className="btn btn--primary" disabled={busy || !form.vehicleNumber || (form.sourceType === "PURCHASE_ORDER" && !form.purchaseOrder)} onClick={() => act(() => api.post("/gate/inward", form), "Vehicle in — the store has been told")}>Record vehicle in</button></div>
        </div>
      )}
      <div className="hr-card">
        <div className="hr-toolbar">{[["ONSITE", "On site"], ["TODAY", "Today"], ["ALL", "History"]].map(([k, l]) => <button key={k} className={`chip${view === k ? " is-on" : ""}`} onClick={() => setView(k)}>{l}</button>)}</div>
        <div className="hr-table-wrap"><table className="hr-table">
          <thead><tr><th>Entry</th><th>Vehicle</th><th>From</th><th>PO / invoice</th><th>In</th><th>Out</th><th>Documents</th><th /></tr></thead>
          <tbody>{rows.map((g) => (
            <tr key={g._id}>
              <td className="mono-xs">{g.number}<div className="hr-muted hr-small">{String(g.status || "").toLowerCase().replace(/_/g, " ")}</div></td>
              <td><strong>{g.vehicleNumber}</strong><div className="hr-muted hr-small">{[g.driverName, g.driverPhone].filter(Boolean).join(" · ")}</div></td>
              <td>{g.party || "—"}</td><td className="hr-small">{[g.purchaseOrder, g.invoiceNo].filter(Boolean).join(" · ") || "—"}</td>
              <td className="hr-small">{when(g.at)}</td><td className="hr-small">{when(g.outAt)}</td>
              <td><Docs type="GateEntry" id={g._id} /></td>
              <td>{!g.outAt && can("gate.update") && <>
                <button className="btn btn--sm" disabled={busy} onClick={() => act(() => api.post(`/gate/inward/${g._id}/out`), `${g.vehicleNumber} out`)}>Vehicle out</button>
                {g.status === "OPEN" && <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => { const r = window.prompt("Why is the vehicle turned away?"); if (r && r.trim().length >= 5) act(() => api.post(`/gate/inward/${g._id}/turn-away`, { reason: r }), "Turned away"); }}>Turn away</button>}
              </>}</td>
            </tr>))}</tbody>
        </table></div>
        {!rows.length && <p className="hr-muted" style={{ padding: 14 }}>Nothing here.</p>}
      </div>
    </div>
  );
}

export function GateOutward() {
  const toast = useToast();
  const { can } = useAuth();
  const [view, setView] = useState("WAITING");
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const load = () => api.get("/gate/outward", { params: { view } }).then((r) => setRows(unwrap(r) || [])).catch((e) => toast.error(err(e)));
  useEffect(() => { load(); }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (fn, ok) => { setBusy(true); try { await fn(); toast.success(ok); load(); } catch (e) { toast.error(err(e)); } finally { setBusy(false); } };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Outward</h1><p className="hr-muted">Dispatches leaving on their delivery challan, approved gate passes leaving, and returnable material coming back.</p></div></header>
      <GateShipments />
      <div className="hr-card">
        <div className="hr-toolbar">{[["WAITING", "Waiting to leave"], ["RGP_OUT", "Returnable — out"], ["ALL", "History"]].map(([k, l]) => <button key={k} className={`chip${view === k ? " is-on" : ""}`} onClick={() => setView(k)}>{l}</button>)}</div>
        <div className="hr-table-wrap"><table className="hr-table">
          <thead><tr><th>Gate pass</th><th>To</th><th>Material</th><th>Left</th><th>Back</th><th>Documents</th><th /></tr></thead>
          <tbody>{rows.map((p) => {
            const overdue = p.type === "RGP" && p.exitedAt && !p.returnedInAt && p.expectedReturnDate && new Date(p.expectedReturnDate) < new Date();
            return (
              <tr key={p._id}>
                <td className="mono-xs">{p.number}<div className="hr-muted hr-small">{p.type}{p.purpose ? ` · ${String(p.purpose).toLowerCase().replace(/_/g, " ")}` : ""}</div></td>
                <td>{p.party || "—"}</td><td className="hr-small">{p.lines.map((l) => `${l.item} × ${l.qty}${l.uom ? ` ${l.uom}` : ""}`).join("; ")}</td>
                <td className="hr-small">{p.exitedAt ? `${when(p.exitedAt)} · ${p.vehicleNumber || ""}` : "—"}</td>
                <td className="hr-small" style={{ color: overdue ? "#b91c1c" : undefined }}>{p.returnedInAt ? when(p.returnedInAt) : p.type === "RGP" ? `due ${p.expectedReturnDate ? new Date(p.expectedReturnDate).toLocaleDateString("en-IN") : "—"}` : "—"}</td>
                <td><Docs type="GatePass" id={p._id} /></td>
                <td>{can("gate.update") && !p.exitedAt && <button className="btn btn--sm" disabled={busy} onClick={() => { const v = window.prompt("Vehicle number leaving with this pass:", p.vehicleNumber || ""); if (v) act(() => api.post(`/gate/outward/${p._id}/exit`, { vehicleNumber: v }), `${p.number} out`); }}>Out</button>}
                  {can("gate.update") && p.type === "RGP" && p.exitedAt && !p.returnedInAt && <button className="btn btn--sm" disabled={busy} onClick={() => act(() => api.post(`/gate/outward/${p._id}/return-in`, {}), `${p.number} back in`)}>Back in</button>}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
        {!rows.length && <p className="hr-muted" style={{ padding: 14 }}>Nothing here.</p>}
      </div>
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
  const load = () => api.get("/dispatch/gate/shipments").then((r) => setRows(unwrap(r) || [])).catch(() => setRows([]));
  useEffect(() => { load(); }, []);
  const out = async () => {
    setBusy(true);
    try {
      await api.post(`/dispatch/shipments/${form.id}/gate-out`, { vehicleNumber: form.vehicleNumber, ewayBillNumber: form.ewayBillNumber || undefined, ewayExemptReason: form.ewayExemptReason || undefined, remarks: form.remarks || undefined });
      toast.success(`${form.challan} out`); setForm(null); load();
    } catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  if (!rows.length) return null;
  return (
    <div className="hr-card" style={{ marginBottom: 14 }}>
      <div className="hr-toolbar"><strong>Dispatches on a delivery challan — waiting to leave</strong></div>
      <div className="hr-table-wrap"><table className="hr-table">
        <thead><tr><th>Challan / gate pass</th><th>To</th><th>Goods</th><th>Vehicle</th><th>Invoice · e-way bill</th><th /></tr></thead>
        <tbody>{rows.map((g) => (
          <tr key={g._id}>
            <td className="mono-xs">{g.challanNumber || g.number}<div className="hr-muted hr-small">{g.gatePassNumber || ""} · {g.number}</div></td>
            <td>{g.customer || "—"}<div className="hr-muted hr-small">{g.salesOrderNumber}</div></td>
            <td className="hr-small">{g.lines.map((l) => `${l.item} × ${l.quantity}`).join("; ")}{g.packages ? ` · ${g.packages} package(s)` : ""}</td>
            <td><strong>{g.vehicleNumber || "—"}</strong><div className="hr-muted hr-small">{[g.transporter, g.driverName, g.lrNumber ? `LR ${g.lrNumber}` : ""].filter(Boolean).join(" · ")}</div></td>
            <td className="hr-small">{g.invoiceNumber || "no invoice yet"}{g.ewayBillNumber ? ` · EWB ${g.ewayBillNumber}` : g.ewayExemptReason ? " · no EWB needed" : ""}
              {!g.canLeave && <div style={{ color: "#b45309" }}>{g.blockers.join(" ")}</div>}</td>
            <td>{can("gate.update", "dispatch.update") && <button className="btn btn--sm" disabled={busy} onClick={() => setForm({ id: g._id, challan: g.challanNumber || g.number, expected: g.vehicleNumber || "", vehicleNumber: g.vehicleNumber || "", ewayBillNumber: g.ewayBillNumber || "", ewayExemptReason: "", remarks: "" })}>Check out</button>}</td>
          </tr>
        ))}</tbody>
      </table></div>
      {form && (
        <div className="hr-form" style={{ padding: 12 }}>
          <div className="hr-grid">
            <label className="hr-field"><span>Vehicle at the gate</span><input className="input" value={form.vehicleNumber} onChange={(e) => setForm({ ...form, vehicleNumber: e.target.value.toUpperCase() })} /></label>
            <label className="hr-field"><span>E-way bill no. (12 digits)</span><input className="input" inputMode="numeric" value={form.ewayBillNumber} onChange={(e) => setForm({ ...form, ewayBillNumber: e.target.value })} /></label>
            {!form.ewayBillNumber && <label className="hr-field"><span>No e-way bill because…</span><input className="input" value={form.ewayExemptReason} onChange={(e) => setForm({ ...form, ewayExemptReason: e.target.value })} /></label>}
            <label className="hr-field"><span>{form.expected && form.vehicleNumber.replace(/\s+/g, "") !== form.expected ? `Why not ${form.expected}? (10+ characters)` : "Remarks (seal no., etc.)"}</span><input className="input" value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} /></label>
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}><button className="btn" onClick={() => setForm(null)}>Cancel</button>
            <button className="btn btn--primary" disabled={busy || !form.vehicleNumber} onClick={out}>Let {form.challan} out</button></div>
        </div>
      )}
    </div>
  );
}

export default GateShell;
