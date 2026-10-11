import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { jobsApi } from '../../api/salesApi.js';
import { StatusChip } from '../../components/sales/primitives.jsx';

const moneyDate = (v) => v ? new Date(v).toLocaleDateString('en-IN') : '—';

export default function JobWorkflow() {
  const [jobs, setJobs] = useState([]);
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(true);
  const load = async () => {
    setLoading(true);
    try { const { data } = await jobsApi.list(status ? { status } : {}); setJobs(data || []); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, [status]);
  return (
    <div className="page">
      <header className="page__head">
        <div><h1>Job workflow</h1><p className="s-muted">Sales confirmation → Engineering → Store/Purchase → Production → QC → Dispatch</p></div>
        <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {['ENGINEERING_PENDING','ENGINEERING_IN_PROGRESS','READY_TO_ISSUE','MATERIAL_SHORTFALL','MATERIAL_PARTIAL','MATERIAL_READY','PRODUCTION_READY','IN_PRODUCTION','QC_PENDING','QC_FAILED','READY_FOR_DISPATCH','DISPATCHED','INVOICED','COMPLETED'].map(x => <option key={x} value={x}>{x.replaceAll('_',' ')}</option>)}
        </select>
      </header>
      <section className="card">
        <div className="card__body card__body--flush">
          {loading ? <div className="empty">Loading jobs…</div> : jobs.length === 0 ? <div className="empty">No jobs found.</div> : (
            <table className="s-table"><thead><tr><th>Job</th><th>Sales Order</th><th>Customer</th><th>Status</th><th>Required by</th></tr></thead>
              <tbody>{jobs.map(j => <tr key={j._id}>
                <td><Link className="mono" to={`/sales/jobs/${j._id}`}>{j.number}</Link></td>
                <td>{j.salesOrder?.number || '—'}</td><td>{j.customer?.name || '—'}</td><td><StatusChip status={j.status} /></td><td>{moneyDate(j.requiredBy)}</td>
              </tr>)}</tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
