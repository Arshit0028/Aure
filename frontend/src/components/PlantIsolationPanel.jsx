import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ShieldCheck, ShieldOff, Building2 } from "lucide-react";
import { api } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";

/**
 * Plant setup › Plants: each plant's people and records, records with no plant,
 * and strict isolation (a person with no plant sees no plant's data).
 * Assigning people to plants stays on Setup › Access.
 */
const unwrap = (r) => r?.data?.data ?? r?.data;
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";

export default function PlantIsolationPanel() {
  const { can, user } = useAuth();
  const toast = useToast();
  const [o, setO] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.get("/access/plants").then((r) => setO(unwrap(r))).catch(() => setO(false));
  useEffect(() => { load(); }, []);
  if (o === false || (!can("admin.read") && !can("admin.update"))) return null;
  if (!o) return null;
  const roles = (user?.roles || []).map((r) => (typeof r === "string" ? r : r.code)).concat(user?.roleCodes || []);
  const mayChange = can("admin.update") || roles.includes("MANAGEMENT");
  const missing = o.documentsWithoutPlant.reduce((a, d) => a + d.withoutPlant, 0);
  const toggle = async () => {
    const reason = window.prompt(`${o.strict ? "Switch strict plant isolation OFF" : "Switch strict plant isolation ON"}?\n\nReason (kept in the audit log):`);
    if (!reason || reason.trim().length < 5) return;
    setBusy(true);
    try { setO(unwrap(await api.post("/access/plants/strict", { on: !o.strict, reason }))); toast.success(`Strict plant isolation is ${!o.strict ? "on" : "off"}`); }
    catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  return (
    <div className="card" style={{ padding: 16, margin: "12px 0", display: "grid", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
        <div>
          <strong style={{ display: "flex", gap: 6, alignItems: "center" }}>{o.strict ? <ShieldCheck size={16} /> : <ShieldOff size={16} />} Plant data isolation: {o.strict ? "strict" : "open for unassigned people"}</strong>
          <div className="muted" style={{ fontSize: 13 }}>
            Every plant's orders, stock, production, purchases and invoices are visible only to the people assigned to that plant (Setup › Access).
            {o.strict ? " A person with no plant sees nothing." : " Until strict is on, a person with no plant assignment still sees every plant."}
            {o.strictFromEnv ? " (Set on the server by PLANT_SCOPE_STRICT.)" : ""}
          </div>
        </div>
        {mayChange && !o.strictFromEnv && (
          <button className={`btn ${o.strict ? "" : "btn--primary"}`} disabled={busy || (!o.strict && !o.ready)} title={!o.strict && !o.ready ? "Give every active person a plant and every record a plant first" : ""} onClick={toggle}>
            {o.strict ? "Switch strict off" : "Switch strict on"}
          </button>
        )}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 10 }}>
        {o.plants.map((p) => (
          <div key={p._id} style={{ border: "1px solid var(--line, #e5e7eb)", borderRadius: 10, padding: 10, fontSize: 13 }}>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}><Building2 size={14} /> <strong className="mono-xs">{p.code}</strong> {p.name}</div>
            <div className="muted">{p.people.length} people · {p.warehouses} store(s)</div>
            <div className="muted">{Object.entries(p.records).map(([k, n]) => `${n} ${k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}`).join(" · ") || "no records yet"}</div>
          </div>
        ))}
      </div>
      {(o.unassigned.length > 0 || missing > 0) && (
        <div className="muted" style={{ fontSize: 13 }}>
          {o.unassigned.length > 0 && <div>⚠ {o.unassigned.length} active people have no plant: {o.unassigned.slice(0, 6).map((u) => u.name).join(", ")}{o.unassigned.length > 6 ? " …" : ""} — <Link to="/admin/access">assign them on Setup › Access</Link>.</div>}
          {missing > 0 && <div>⚠ {missing} record(s) have no plant ({o.documentsWithoutPlant.slice(0, 4).map((d) => `${d.model} ${d.withoutPlant}`).join(", ")}) — run <code>node src/seed/setupPlants.js --backfill</code>.</div>}
        </div>
      )}
    </div>
  );
}
