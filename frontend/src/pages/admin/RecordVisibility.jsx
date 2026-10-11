import { useEffect, useMemo, useState } from "react";
import { Eye, Lock, Users, ArrowRightLeft } from "lucide-react";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel } from "../../components/primitives.jsx";

/**
 * Setup › Record visibility — who sees whose working documents.
 *   Own   records they own (created, assigned or transferred to them)
 *   Team  their own and everyone who reports to them (set "Reports to" in HR › Users & access)
 *   All   everything in their plants
 * Enforced at the database layer: lists, detail pages, reports, exports, counts.
 */
const unwrap = (r) => r?.data?.data ?? r?.data;
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const LABEL = { OWN: "Own records", TEAM: "Own + team", ALL: "All records" };

export default function RecordVisibility() {
  const { can } = useAuth();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState({});
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [users, setUsers] = useState([]);
  const [tr, setTr] = useState({ from: "", to: "", modules: ["sales", "purchase", "costing"], reason: "" });
  const [preview, setPreview] = useState(null);
  const mayEdit = can("admin.update");

  const load = () => api.get("/visibility/rules").then((r) => { setData(unwrap(r)); setDraft({}); }).catch((e) => toast.error(err(e)));
  useEffect(() => { load(); api.get("/hr/access/users", { params: { status: "ALL" } }).then((r) => setUsers(unwrap(r) || [])).catch(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const changes = useMemo(() => Object.entries(draft).map(([k, level]) => { const [role, module] = k.split("|"); return { role, module, level }; })
    .filter((c) => data?.roles.find((r) => r.code === c.role)?.levels[c.module] !== c.level), [draft, data]);
  const save = async () => {
    setBusy(true);
    try { const out = unwrap(await api.put("/visibility/rules", { changes, reason })); setData(out); setDraft({}); setReason(""); toast.success(`${out.applied.length} rule(s) saved — they apply on everyone's next action`); }
    catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  const runTransfer = async (apply) => {
    setBusy(true);
    try {
      const out = unwrap(await api.post("/visibility/transfer", { ...tr, apply }));
      setPreview(out);
      if (apply) { toast.success(`Records moved from ${out.from} to ${out.to}`); setTr({ ...tr, reason: "" }); }
    } catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader eyebrow="Setup" title="Record visibility" subtitle="Who sees whose leads, quotations, orders and purchase documents. Applied on every list, page, report and export." />
      <Panel title={<><Eye size={15} /> By role</>}>
        <p className="muted" style={{ marginTop: 0 }}>
          <strong>Own records</strong>: what they created or was assigned / transferred to them. <strong>Own + team</strong>: also everyone who reports to them
          (set in HR › Users &amp; access). <strong>All records</strong>: everything in their plants. A person with several roles gets the widest.
          Anyone who can approve in a module also sees what is waiting for approval there. Administrators and management always see all.
        </p>
        {!data ? <p className="muted">Loading…</p> : (
          <div className="table-wrap"><table className="grid-table">
            <thead><tr><th>Role</th>{data.modules.map((m) => <th key={m.key} title={m.label}>{m.label.split(" — ")[0]}</th>)}</tr></thead>
            <tbody>{data.roles.map((r) => (
              <tr key={r.code}>
                <td><strong className="mono-xs">{r.code}</strong><div className="muted" style={{ fontSize: 12 }}>{r.name}</div></td>
                {data.modules.map((m) => {
                  const k = `${r.code}|${m.key}`; const v = draft[k] ?? r.levels[m.key];
                  return (
                    <td key={m.key}>{r.locked ? <span className="muted"><Lock size={11} /> All records</span> : (
                      <select className="input" disabled={!mayEdit} value={v} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}>
                        {data.levels.map((l) => <option key={l} value={l}>{LABEL[l]}</option>)}
                      </select>
                    )}</td>
                  );
                })}
              </tr>
            ))}</tbody>
          </table></div>
        )}
        {mayEdit && changes.length > 0 && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12, flexWrap: "wrap" }}>
            <span className="muted">{changes.map((c) => `${c.role} · ${c.module} → ${LABEL[c.level]}`).join("; ")}</span>
            <input className="input" style={{ minWidth: 260 }} placeholder="Reason (kept in the audit log)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <button className="btn btn--primary" disabled={busy || reason.trim().length < 5} onClick={save}>Save</button>
          </div>
        )}
      </Panel>

      {(mayEdit || can("hr.approve")) && (
        <Panel title={<><ArrowRightLeft size={15} /> Transfer records</>}>
          <p className="muted" style={{ marginTop: 0 }}>When someone leaves or a territory moves: their records become the other person's. Nothing else about the records changes.</p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <select className="input" value={tr.from} onChange={(e) => { setTr({ ...tr, from: e.target.value }); setPreview(null); }}><option value="">From…</option>{users.map((u) => <option key={u._id} value={u._id}>{u.name}{u.active ? "" : " (inactive)"}</option>)}</select>
            <select className="input" value={tr.to} onChange={(e) => { setTr({ ...tr, to: e.target.value }); setPreview(null); }}><option value="">To…</option>{users.filter((u) => u.active).map((u) => <option key={u._id} value={u._id}>{u.name}</option>)}</select>
            {["sales", "purchase", "costing"].map((m) => <label key={m} style={{ fontSize: 13 }}><input type="checkbox" checked={tr.modules.includes(m)} onChange={(e) => setTr({ ...tr, modules: e.target.checked ? [...tr.modules, m] : tr.modules.filter((x) => x !== m) })} /> {m}</label>)}
            <input className="input" style={{ minWidth: 220 }} placeholder="Reason" value={tr.reason} onChange={(e) => setTr({ ...tr, reason: e.target.value })} />
            <button className="btn" disabled={busy || !tr.from || !tr.to || tr.reason.trim().length < 5} onClick={() => runTransfer(false)}><Users size={14} /> Preview</button>
            {preview && !preview.applied && <button className="btn btn--primary" disabled={busy} onClick={() => runTransfer(true)}>Transfer</button>}
          </div>
          {preview && <p className="muted" style={{ marginBottom: 0 }}>{preview.applied ? "Moved" : "Would move"} from {preview.from} to {preview.to}: {Object.entries(preview.counts).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing"}.</p>}
        </Panel>
      )}
    </>
  );
}
