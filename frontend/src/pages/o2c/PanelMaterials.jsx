import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { CircleAlert, Plus, Search, X } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtNum } from "../../components/primitives.jsx";
import ItemSearch from "../../components/ItemSearch.jsx";
import "../../styles/panel-orders.css";

/**
 * Materials of a panel order (round 114). A panel BOM names its components in words — "6A, 10kA 1P
 * MCB - Control", make SIEMENS/SCHNEIDER — and a BOM needs Store Master items. Each distinct
 * component of the order is shown once (an order of 87 panels and 3,500 component lines has about
 * 130), matched to an item — a suggestion, a search, or a new item created by the store — and the
 * match is remembered: the next order that writes it the same way is matched already.
 */
const HOW = { LINKED: "on the sheet", REMEMBERED: "remembered", CREATED: "created", CATALOGUE: "by cat. no.", NAME: "same name" };
const msg = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong.";

export default function PanelMaterials() {
  const { id } = useParams();
  const toast = useToast();
  const { data, loading, error, reload } = useResource(`/panel-orders/orders/${id}/materials`, null, { live: ["Item"] });
  const [suggested, setSuggested] = useState(null);
  const [tab, setTab] = useState("open");
  const [q, setQ] = useState("");
  const [draft, setDraft] = useState({});
  const [groups, setGroups] = useState([]);
  const [group, setGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState([]);

  useEffect(() => {
    if (!data?.mayCreate) return;
    api.get("/masters/material-groups", { params: { limit: 200, isActive: true } })
      .then((r) => { const list = r.data?.data ?? r.data ?? []; setGroups(Array.isArray(list) ? list : []); const panel = (Array.isArray(list) ? list : []).find((g) => /panel|switch|electric/i.test(`${g.name} ${g.code}`)); if (panel) setGroup((g) => g || panel._id); })
      .catch(() => setGroups([]));
  }, [data?.mayCreate]);

  const rows = useMemo(() => (data?.materials || []).map(m => !m.matched && suggested?.id === id && suggested.picks.has(m.key)
    ? { ...m, ...suggested.picks.get(m.key) } : m), [id, data, suggested]);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return rows.filter((m) => (tab === "all" || (tab === "open" ? !m.matched : m.matched))
      && (!t || `${m.description} ${m.make} ${m.catalogueNo} ${m.item?.sku || ""} ${m.item?.name || ""}`.toLowerCase().includes(t)));
  }, [rows, tab, q]);

  if (loading && !data) return <Skeleton height={420} />;
  if (error && !data) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "Could not load the materials."}</div>;
  if (!data) return null;
  const { order, summary, mayCreate, mayMatch } = data;
  const changes = Object.entries(draft).filter(([, v]) => v);
  const creating = changes.filter(([, v]) => v.create).length;
  const setFor = (key, v) => setDraft((d) => ({ ...d, [key]: v }));
  const createAll = () => setDraft((d) => { const n = { ...d }; shown.filter((m) => !m.matched && !m.suggestions?.length && !n[m.key]).forEach((m) => { n[m.key] = { create: true }; }); return n; });

  const suggest = async () => {
    setBusy(true);
    try {
      const res = await api.post(`/panel-orders/orders/${id}/materials/suggest`, {}, {timeout: 180000});
      const list = res.data.data;
      setSuggested({ id, picks: new Map(list.map(m => [m.key, { suggestions: m.suggestions, aiPick: m.aiPick }])) });
      const count = list.filter(m => m.aiPick).length;
      toast.success(count ? count + " AI suggestions. Check each before saving." : "No AI picks returned. Review available plant matches.");
    } catch (e) { toast.error(msg(e)); }
    finally { setBusy(false); }
  };

  const save = async () => {
    if (creating && !group) { toast.error("Choose the material group the new items go in."); return; }
    setBusy(true); setErrors([]);
    try {
      const entries = changes.map(([key, v]) => (v.create ? { key, create: true, uom: v.uom } : { key, item: v.item._id }));
      const res = await api.post(`/panel-orders/orders/${id}/materials`, { entries, materialGroup: creating ? group : undefined }, { timeout: 600000 });
      const out = res.data?.data ?? res.data;
      toast.success(`${out.matched} matched, ${out.created} item(s) created${out.reused ? `, ${out.reused} already on the master` : ""} — ${out.summary.unmatched} left`);
      setErrors(out.errors || []);
      setDraft({});
      reload();
    } catch (e) { toast.error(msg(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader
        eyebrow={<Link to={`/production/panel-orders/${id}`} className="pnl-back">{order.number} — panels</Link>}
        title="Panel materials"
        subtitle={`${order.customer?.name || ""} · ${summary.total} distinct material(s) in the order's panel BOMs · ${summary.matched} matched · ${summary.unmatched} to match`}
      />
      <div className="pnl-tiles">
        <div className="pnl-tile"><span>Distinct materials</span><b>{summary.total}</b></div>
        <div className="pnl-tile pnl-tile--ok"><span>On the Store Master</span><b>{summary.matched}</b><div className="pnl-bar"><i style={{ width: `${summary.total ? Math.round((summary.matched / summary.total) * 100) : 0}%` }} /></div></div>
        <div className={`pnl-tile${summary.unmatched ? " pnl-tile--warn" : " pnl-tile--ok"}`}><span>To match</span><b>{summary.unmatched}</b><small>matched once — remembered for every later order</small></div>
      </div>
      {!mayMatch && <div className="banner info pnl-note"><CircleAlert size={14} /> You can see the materials; production, design or the store match them.</div>}
      {mayMatch && !mayCreate && summary.unmatched > 0 && (
        <div className="banner info pnl-note"><CircleAlert size={14} /> Match each one to an existing Store Master item (pick a suggestion or search). Anything not on the master yet: ask the store to create it — they can open this same page.</div>
      )}
      {errors.length > 0 && <div className="banner warn pnl-note"><CircleAlert size={14} /><div><b>Not saved:</b><ul>{errors.slice(0, 10).map((e) => <li key={e.key}>{e.message}</li>)}</ul></div></div>}

      <Panel padded={false}>
        <div className="pnl-filters">
          <div className="pnl-chips" role="group" aria-label="Which materials">
            <button type="button" className="pnl-chip" aria-pressed={tab === "open"} onClick={() => setTab("open")}>To match<b>{summary.unmatched}</b></button>
            <button type="button" className="pnl-chip" aria-pressed={tab === "done"} onClick={() => setTab("done")}>Matched<b>{summary.matched}</b></button>
            <button type="button" className="pnl-chip" aria-pressed={tab === "all"} onClick={() => setTab("all")}>All<b>{summary.total}</b></button>
          </div>
          {mayMatch && summary.unmatched > 0 && <button type="button" className="btn btn-sm" disabled={busy} onClick={suggest}>Suggest with AI</button>}
          {mayCreate && tab !== "done" && summary.unmatched > 0 && <button type="button" className="btn btn-sm" onClick={createAll}><Plus size={13} /> Stage new items without suggestions</button>}
          <label className="pnl-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a material" aria-label="Find a material" /></label>
        </div>
        {!shown.length ? <EmptyState title={tab === "open" ? "Every material is matched" : "Nothing here"} body={tab === "open" ? "The panel BOMs can be made." : "Clear the search."} action={tab === "open" ? <Link className="btn btn-signal" to={`/production/panel-orders/${id}`}>Back to the panels</Link> : null} /> : (
          <div style={{ overflowX: "auto" }}>
            <table className="table pnl-mat">
              <thead><tr><th>Material (as the panel BOM writes it)</th><th>Unit</th><th className="right">Panel lines</th><th className="right">Qty in the order</th><th>Store Master item</th></tr></thead>
              <tbody>
                {shown.map((m) => <MaterialRow key={m.key} m={m} d={draft[m.key]} setFor={setFor} mayMatch={mayMatch} mayCreate={mayCreate} />)}
              </tbody>
            </table>
          </div>
        )}
        {changes.length > 0 && (
          <div className="pnl-bulk">
            <span className="pnl-bulk__count">{changes.length} change(s){creating ? ` · ${creating} new item(s)` : ""}</span>
            {creating > 0 && (
              <label className="pnl-inline"><span className="pnl-inline__label">New items go in</span>
                <select className="select" value={group} onChange={(e) => setGroup(e.target.value)} aria-label="Material group">
                  <option value="">Choose the material group…</option>
                  {groups.map((g) => <option key={g._id} value={g._id}>{g.code} — {g.name}</option>)}
                </select>
              </label>
            )}
            <button type="button" className="btn btn-signal btn-sm" disabled={busy} onClick={save}>{busy ? "Saving…" : `Save ${changes.length}`}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setDraft({})}>Discard</button>
          </div>
        )}
      </Panel>
    </>
  );
}

function MaterialRow({ m, d, setFor, mayMatch, mayCreate }) {
  const [change, setChange] = useState(false);
  const editing = mayMatch && (!m.matched || change);
  return (
    <tr>
      <td><span className="pnl-mat__desc"><b>{m.description}</b><small>{m.make || "no make"}{m.catalogueNo ? ` · cat. ${m.catalogueNo}` : ""}</small></span></td>
      <td>{m.unit || "—"}</td>
      <td className="right pnl-mini" title={`Lines ${m.lineNos.join(", ")}`}>{m.panels}</td>
      <td className="right pnl-mini">{fmtNum(m.totalQty, 2)}</td>
      <td>
        <div className="pnl-pick">
          {m.matched && !d && (
            <span className="pnl-picked"><span className="mono-xs">{m.item.sku}</span> {m.item.name} <span className="pnl-how">{HOW[m.how] || m.how}</span>
              {mayMatch && !change && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChange(true)}>Change</button>}</span>
          )}
          {d?.item && <span className="pnl-picked"><span className="mono-xs">{d.item.sku}</span> {d.item.name} <span className="pnl-how pnl-how--new">to save</span><button type="button" className="btn btn-ghost btn-sm" aria-label="Undo" onClick={() => setFor(m.key, null)}><X size={12} /></button></span>}
          {d?.create && <span className="pnl-picked"><Plus size={12} /> New item: “{m.description}{m.make ? ` (${m.make})` : ""}” <span className="pnl-how pnl-how--new">to create</span><button type="button" className="btn btn-ghost btn-sm" aria-label="Undo" onClick={() => setFor(m.key, null)}><X size={12} /></button></span>}
          {editing && !d && (
            <>
              {m.suggestions?.length > 0 && <div className="pnl-sugs" aria-label="Suggestions">{m.suggestions.map((s) => <button key={s._id} type="button" className="pnl-sug" onClick={() => setFor(m.key, { item: s })}>{s._id === m.aiPick && <strong>AI · review </strong>}<span className="mono-xs">{s.sku}</span> {s.name}</button>)}</div>}
              <ItemSearch placeholder="Search the Store Master…" onPick={(it) => setFor(m.key, { item: it })} />
              {mayCreate && !m.matched && <button type="button" className="btn btn-ghost btn-sm" style={{ justifySelf: "start" }} onClick={() => setFor(m.key, { create: true, uom: m.unitCode || undefined })}><Plus size={12} /> Create it as a new item</button>}
            </>
          )}
          {!m.matched && !d && !mayMatch && <span className="pnl-muted">Not matched yet</span>}
        </div>
      </td>
    </tr>
  );
}
