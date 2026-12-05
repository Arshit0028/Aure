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
import { unwrap } from "../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";

export default function PlantIsolationPanel() {
  const { can, user } = useAuth();
  const toast = useToast();
  const [o, setO] = useState(null);
  const [busy, setBusy] = useState(false);
  const [fill, setFill] = useState(null); // preview of "give these records a plant"
  const [fillPlant, setFillPlant] = useState("");
  const [fillReason, setFillReason] = useState("");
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
  /* Records with no plant are invisible to everyone assigned to a plant: preview, then fill. */
  const previewFill = async (plant = fillPlant) => {
    setBusy(true);
    try { setFill(unwrap(await api.post("/access/plants/backfill", { apply: false, defaultPlant: plant || null }))); }
    catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  const applyFill = async () => {
    setBusy(true);
    try {
      const out = unwrap(await api.post("/access/plants/backfill", { apply: true, defaultPlant: fillPlant || null, reason: fillReason }));
      toast.success(`${out.set} record(s) now have a plant${out.left ? ` · ${out.left} still need one` : ""}`);
      setFill(null); setFillReason(""); load();
    } catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  const label = (m) => m.replace(/([a-z])([A-Z])/g, "$1 $2");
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
          {missing > 0 && (
            <div>
              ⚠ {missing} record(s) have no plant ({o.documentsWithoutPlant.slice(0, 4).map((d) => `${label(d.model)} ${d.withoutPlant}`).join(", ")}{o.documentsWithoutPlant.length > 4 ? " …" : ""}).
              {o.strict ? " People assigned to a plant cannot see them — this is why purchase orders, requisitions and other lists look empty for everyone except Admin and Management." : " Once strict is on, people assigned to a plant would not see them."}
              {mayChange && !fill && <div style={{ marginTop: 6 }}><button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => previewFill()}>Give these records a plant…</button></div>}
            </div>
          )}
        </div>
      )}
      {fill && (
        <div className="access-bulk" style={{ margin: 0 }} aria-label="Give records a plant">
          <div className="access-bulk__head">
            <strong>{fill.set} of {fill.total} record(s) can be given a plant{fill.fallback ? ` — ${fill.onePlant ? "the company's only plant, " : "else "}${fill.fallback.code} ${fill.fallback.name || ""}` : ""}</strong>
            <span className="muted">
              {fill.onePlant
                ? "With one plant, every record belongs to it."
                : "Each record takes the plant of its work order, purchase order, requisition or store; records with nothing to go by take the plant chosen below. Stores are not changed here."}
              {" "}Only records with no plant are touched; nothing that already has a plant moves.
            </span>
          </div>
          <div className="muted" style={{ fontSize: 12.5 }}>
            {fill.results.slice(0, 12).map((r) => `${label(r.model)} ${r.set}${r.unresolvedCount ? ` (+${r.unresolvedCount} with nothing to go by)` : ""}`).join(" · ")}{fill.results.length > 12 ? ` · and ${fill.results.length - 12} more` : ""}
          </div>
          <div className="access-bulk__row">
            {!fill.onePlant && (
              <label className="row" style={{ gap: 6 }}>
                <span className="muted">Otherwise</span>
                <select className="input" value={fillPlant} onChange={(e) => { setFillPlant(e.target.value); previewFill(e.target.value); }} style={{ height: 30 }}>
                  <option value="">leave without a plant</option>
                  {o.plants.map((p) => <option key={p._id} value={p._id}>{p.code} {p.name}</option>)}
                </select>
              </label>
            )}
            <input className="input" style={{ flex: "1 1 220px", height: 30 }} placeholder="Reason (kept in the audit log)" value={fillReason} onChange={(e) => setFillReason(e.target.value)} />
            <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setFill(null)}>Cancel</button>
            <button type="button" className="btn btn--primary btn--sm" disabled={busy || !fill.set || fillReason.trim().length < 5} onClick={applyFill}>
              {busy ? "Working…" : `Give ${fill.set} record(s) a plant`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
