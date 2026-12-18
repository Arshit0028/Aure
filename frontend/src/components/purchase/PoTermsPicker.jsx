import { useEffect } from "react";
import { Link } from "react-router-dom";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";

export default function PoTermsPicker({ service = false, value, onChange }) {
  const { can } = useAuth();
  const kind = service ? "SERVICE_PURCHASE_ORDER" : "PURCHASE_ORDER";
  const { data, loading, error, reload } = useResource(`/settings/terms?module=${kind}`);
  const templates = Array.isArray(data) ? data : [];
  const current = templates.find(t => t._id === value.termsTemplate);
  const preferred = templates.find(t => t.isDefault);

  // Pin the default shown to the buyer even if Setup later switches defaults.
  useEffect(() => {
    if (Array.isArray(data) && value.termsVersion === undefined) {
      onChange({ termsTemplate: preferred?._id, termsVersion: preferred?.version ?? 0 });
    }
  }, [data, preferred, value, onChange]);

  if (loading) return <p>Loading terms…</p>;
  if (error) return <p role="alert">Could not preview terms. The saved selection or default applies. <button type="button" onClick={() => reload()}>Retry</button></p>;
  const stale = value.termsVersion !== undefined && value.termsVersion !== (current?.version ?? 0);
  return <section style={{ minWidth:0, marginBlock:12 }}>
    <label style={{display:"grid", gap:6}}>
      <strong>Terms and conditions</strong>
      <select style={{padding:10,borderRadius:10,maxWidth:"100%",minWidth:0, font:"inherit"}}
        value={stale ? "" : value.termsTemplate || ""} onChange={e => {
          const t = templates.find(row => row._id === e.target.value);
          if (t) onChange({ termsTemplate:t._id, termsVersion:t.version });
        }}>
        <option value="" disabled>{stale ? "Terms changed. Choose again" : "No default template"}</option>
        {templates.map(t => <option key={t._id} value={t._id}>{t.title} · {t.code} v{t.version}{t.isDefault ? " (default)" : ""}</option>)}
      </select>
    </label>
    {current && !stale && <details open={service} style={{marginBlock:8}}>
      <summary style={{cursor:"pointer"}}>Review {current.clauses.length} clauses</summary>
      <p>Check the company name, payment schedule and delivery terms against this order.</p>
      <ol style={{maxHeight:260,overflow:"auto",whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>
        {current.clauses.map((c,i) => <li key={i}>{c.heading && <strong>{c.heading}{"\n"}</strong>}{c.text}</li>)}
      </ol>
    </details>}
    {can("admin.update") && <Link target="_blank" rel="noopener" to={`/admin/terms-templates?module=${kind}`}>Manage or import templates</Link>}
  </section>;
}
