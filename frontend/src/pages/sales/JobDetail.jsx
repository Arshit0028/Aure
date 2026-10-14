import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { jobsApi } from '../../api/salesApi.js';
import { FileUpload } from '../../components/FileUpload.jsx';
import { StatusChip } from '../../components/sales/primitives.jsx';
import { useAuth } from '../../context/AuthContext.jsx';
import ItemCell from '../../components/ItemCell.jsx';

export default function JobDetail() {
  const { id } = useParams();
  const [job, setJob] = useState(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(null);
  /* The engineering gate carries the BOM, and only production attaches a BOM. */
  const { can } = useAuth();
  const mayAttachBom = can('production.update', 'production.create');
  const load = async () => { const { data } = await jobsApi.get(id); setJob(data); };
  useEffect(() => { load(); }, [id]);
  if (!job) return <div className="page"><div className="empty">Loading job…</div></div>;
  const run = async (fn) => { setBusy(true); try { await fn(); await load(); } finally { setBusy(false); } };
  return (
    <div className="page">
      <header className="page__head">
        <div><div className="s-muted mono">{job.number}</div><h1>{job.salesOrder?.number || 'Job'}</h1><p className="s-muted">{job.customer?.name || '—'}</p></div>
        <StatusChip status={job.status} />
      </header>
      <section className="card"><div className="card__head"><h2>Execution gates</h2></div><div className="card__body row" style={{gap:8, flexWrap:'wrap'}}>
        {job.status === 'READY_TO_ISSUE' && <button className="btn btn--primary" disabled={busy} onClick={() => run(() => jobsApi.planMaterials(id))}>Plan materials</button>}
        {['MATERIAL_SHORTFALL','MATERIAL_PARTIAL'].includes(job.status) && job.materialRequirements?.map(r => <button key={r._id} className="btn" disabled={busy} onClick={() => run(() => jobsApi.createPR(id, { requirementId: r._id }))}>Create PR</button>)}
        {job.status === 'MATERIAL_AVAILABLE' && job.materialRequirements?.map(r => <button key={r._id} className="btn btn--primary" disabled={busy} onClick={() => run(() => jobsApi.issueMaterial(id, { requirementId:r._id, lines:r.lines.filter(l => l.issueQty < l.requiredQty).map(l => ({ lineId:l._id, quantity:Math.min(l.requiredQty-l.issueQty, l.availableQty) })) }))}>Issue available</button>)}
        {job.status === 'MATERIAL_READY' && <button className="btn btn--primary" disabled={busy} onClick={() => run(() => jobsApi.releaseProduction(id))}>Release production</button>}
        {['PRODUCTION_READY','IN_PRODUCTION'].includes(job.status) && <button className="btn" disabled={busy} onClick={() => run(() => jobsApi.syncProduction(id))}>Refresh production</button>}
      </div></section>
      <section className="card"><div className="card__head"><h2>Engineering — job-specific controlled documents</h2></div><div className="card__body stack">
        {(job.lines || []).map(line => <div key={line._id} className="card" style={{boxShadow:'none', border:'1px solid var(--line)'}}>
          <div className="card__head"><div><ItemCell name={line.item?.name || line.description} sku={line.item?.sku} /><div className="s-muted">Qty {line.quantity}</div></div><StatusChip status={line.engineeringStatus} size="sm" /></div>
          <div className="card__body">
            <div className="grid grid--2" style={{gap:16}}>
              <div><label className="label">Approved BOM ID</label><input className="input" value={selected?.lineId===line._id ? selected.bomId : ''} placeholder="Paste approved BOM ID" onChange={e => setSelected({ lineId: line._id, bomId:e.target.value })}/></div>
              <div><label className="label">Approved Design Package ID</label><input className="input" value={selected?.lineId===line._id ? selected.designPackageId : ''} placeholder="Paste design package ID" onChange={e => setSelected({ ...(selected||{}), lineId:line._id, designPackageId:e.target.value })}/></div>
            </div>
            <div className="grid grid--2" style={{marginTop:12,gap:16}}>
              <div><label className="label">BOM / engineering files</label><FileUpload category="engineering-bom" entityType="Job" entityId={id} existing={[]} canDelete={false} onUploaded={(files) => setSelected({ ...(selected||{}), lineId:line._id, bomAttachments:files.map(f=>f._id) })}/></div>
              <div><label className="label">Approved design files</label><FileUpload category="engineering-design" entityType="Job" entityId={id} existing={[]} canDelete={false} onUploaded={(files) => setSelected({ ...(selected||{}), lineId:line._id, designAttachments:files.map(f=>f._id) })}/></div>
            </div>
            {!mayAttachBom ? <p className="s-muted" style={{marginTop:12}}>Production attaches the BOM and saves this gate.</p> : <button className="btn btn--primary" style={{marginTop:12}} disabled={busy || selected?.lineId!==line._id || !selected?.bomId || !selected?.designPackageId} onClick={() => run(() => jobsApi.engineering(id, { lineId:line._id, bomId:selected.bomId, designPackageId:selected.designPackageId, designRevisionId: line.designRevision?._id || undefined, bomAttachments:selected.bomAttachments, designAttachments:selected.designAttachments }))}>Save engineering gate</button>}
          </div>
        </div>)}
      </div></section>
      <section className="card"><div className="card__head"><h2>Material requirements</h2></div><div className="card__body">{(job.materialRequirements||[]).map(r => <div key={r._id} style={{marginBottom:16}}><div className="row"><strong>{r.number}</strong><StatusChip status={r.status} size="sm"/></div><table className="s-table"><thead><tr><th>Material</th><th>Required</th><th>Available</th><th>Issued</th><th>Shortfall</th></tr></thead><tbody>{r.lines.map(l=><tr key={l._id}><td><ItemCell item={l.item} /></td><td>{l.requiredQty}</td><td>{l.availableQty}</td><td>{l.issueQty}</td><td>{l.shortfallQty}</td></tr>)}</tbody></table></div>)}</div></section>
      <div className="s-muted"><Link to={`/sales/orders/${job.salesOrder?._id}`}>← Open sales order</Link></div>
    </div>
  );
}
