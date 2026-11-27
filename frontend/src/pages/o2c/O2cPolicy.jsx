import { useEffect, useState } from "react";
import { useResource } from "../../api/hooks.js";
import { put } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, Field, TextInput, TextArea, fmtDateTime } from "../../components/primitives.jsx";
import { useRunner } from "./common.jsx";
import { AutomationSettings } from "./OrderAutomation.jsx";
import "../../styles/dispatch.css";

/**
 * Order-to-cash policy — the gates of the plant flow, each on by default. Switching one off is a
 * company decision: it needs a reason, kept with the policy and in the audit log. Orders
 * confirmed before go-live are never gated, whatever is set here.
 */
export default function O2cPolicy() {
  const { can } = useAuth();
  const { data: p, loading, reload } = useResource("/o2c/policy");
  const { busy, run } = useRunner(reload);
  const [f, setF] = useState(null);
  const [note, setNote] = useState("");
  useEffect(() => { if (p) setF(Object.fromEntries([...Object.keys(p.switches || {}).map((k) => [k, Boolean(p[k])]), ["minMarginPct", p.minMarginPct]])); }, [p]);
  if (loading && !p) return <Skeleton height={260} />;
  if (!p || !f) return null;
  const editable = can("admin.update") && !p.overriddenByServer;
  const changed = Object.keys(f).some((k) => (k === "minMarginPct" ? Number(f[k]) !== Number(p[k]) : f[k] !== Boolean(p[k])));
  return (
    <>
      <PageHeader eyebrow="Setup" title="Order workflow policy" subtitle="The control points of the order-to-cash flow. Each applies to orders confirmed after go-live." />
      {p.overriddenByServer && <p className="o2c-note">The server is running with O2C_GATES=off — every gate is off until that setting is removed.</p>}
      <Panel title="Gates">
        <ul className="o2c-list">
          {Object.entries(p.switches || {}).map(([k, label]) => (
            <li key={k}>
              <label style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: editable ? "pointer" : "default" }}>
                <input type="checkbox" checked={Boolean(f[k])} disabled={!editable} onChange={(e) => setF({ ...f, [k]: e.target.checked })} style={{ marginTop: 3 }} />
                <span><b>{label}</b>{!f[k] && <span className="o2c-small" style={{ color: "var(--alert, #b91c1c)" }}> — off</span>}</span>
              </label>
            </li>
          ))}
        </ul>
        <div className="o2c-form-grid" style={{ marginTop: 10 }}>
          <Field label="Minimum margin %" hint="Shown to management with each costing; the approval stays a person's decision"><TextInput numeric inputMode="decimal" disabled={!editable} value={f.minMarginPct ?? ""} onChange={(e) => setF({ ...f, minMarginPct: e.target.value })} /></Field>
        </div>
        {editable && <Field label="Reason for the change *" hint="At least 5 characters — kept with the policy and in the audit log"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} aria-required="true" /></Field>}
        {editable && <button className="btn btn--primary" disabled={busy || !changed || note.trim().length < 5} onClick={() => run(() => put("/o2c/policy", { ...f, minMarginPct: Number(f.minMarginPct), note: note.trim() }, { notify: "Policy saved" }), { close: () => setNote("") })}>Save the policy</button>}
        {p.updatedAt && <p className="o2c-muted o2c-small">Last changed {fmtDateTime(p.updatedAt)} by {p.updatedBy || "—"}{p.note ? ` — “${p.note}”` : ""}</p>}
        {!can("admin.update") && <p className="o2c-muted o2c-small">Only an administrator changes the policy.</p>}
      </Panel>
      <AutomationSettings />
    </>
  );
}
