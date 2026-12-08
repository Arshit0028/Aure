import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { leadsApi } from '../../api/salesApi.js';
import { useAuth } from '../../context/AuthContext.jsx';
import useList from '../../components/sales/useList.js';
import {
  StatusChip, Can, compactMoney, day, ago, Skeleton, Empty, ErrorNote
} from '../../components/sales/primitives.jsx';

const STAGES = ['NEW', 'CONTACTED', 'QUALIFIED', 'NEGOTIATION', 'WON', 'LOST'];

export default function LeadList() {
  const navigate = useNavigate();
  const { data, meta, loading, error, params, setFilter, setPage, reload } = useList(leadsApi.list, { sort: '-lastActivityAt' });
  /* Employee filter: administrators and management only (admin.read); the server enforces it too. */
  const { can } = useAuth();
  const mayFilterEmployee = can('admin.read');
  const [owners, setOwners] = useState([]);
  useEffect(() => {
    if (!mayFilterEmployee) return;
    leadsApi.owners().then((r) => setOwners(r.data || [])).catch(() => setOwners([]));
  }, [mayFilterEmployee]);

  return (
    <div className="page s-list">
      <header className="s-dash__head">
        <div>
          <h1>Leads</h1>
          <p className="s-muted">{meta.total ?? 0} in view</p>
        </div>
        <Link className="btn" to="/sales/inquiries">Track Design inquiries</Link>
        <Can any="sales.lead.create">
          <button className="btn btn--primary" onClick={() => navigate('/sales/leads/new')}>New lead</button>
        </Can>
      </header>

      <div className="s-filters">
        <input
          className="s-input"
          placeholder="Search by number, company or contact…"
          defaultValue={params.search || ''}
          onChange={(e) => setFilter('search', e.target.value)}
        />
        <select value={params.stage || ''} onChange={(e) => setFilter('stage', e.target.value)}>
          <option value="">All stages</option>
          {STAGES.map((s) => <option key={s} value={s}>{s.toLowerCase()}</option>)}
        </select>
        {mayFilterEmployee && (
          <select aria-label="Employee" value={params.owner || ''} onChange={(e) => setFilter('owner', e.target.value)}>
            <option value="">All employees</option>
            {owners.map((o) => <option key={o._id} value={o._id}>{o.name}{o.active ? '' : ' (inactive)'} · {o.leads}</option>)}
          </select>
        )}
        <label className="s-check">
          <input type="checkbox" checked={params.overdue === 'true'} onChange={(e) => setFilter('overdue', e.target.checked ? 'true' : '')} />
          Overdue follow-up only
        </label>
      </div>

      <ErrorNote error={error} onRetry={reload} />

      {loading && !data.length ? <Skeleton rows={6} /> : null}

      {!loading && !data.length ? (
        <Empty title="No leads match" hint="Try clearing the filters, or create the first one." />
      ) : (
        <div className="card">
          <div className="card__body card__body--flush">
            <table className="s-table">
              <thead>
                <tr>
                  <th>Number</th><th>Company</th><th>Stage</th>
                  <th className="right">Value</th><th>Owner</th>
                  <th>Next follow-up</th><th>Last activity</th>
                </tr>
              </thead>
              <tbody>
                {data.map((lead) => {
                  const overdue = lead.nextFollowUpAt && new Date(lead.nextFollowUpAt) < new Date();
                  return (
                    <tr key={lead._id} className="s-table__link" onClick={() => navigate(`/sales/leads/${lead._id}`)}>
                      <td><Link className="mono" to={`/sales/leads/${lead._id}`}>{lead.number}</Link></td>
                      <td>
                        <div>{lead.companyName || lead.title}</div>
                        {lead.contactName && <div className="s-muted">{lead.contactName}</div>}
                      </td>
                      <td><StatusChip status={lead.stage} size="sm" /></td>
                      <td className="right num">{compactMoney(lead.estimatedValue, lead.currency)}</td>
                      <td>{lead.owner?.name || '—'}</td>
                      <td className={overdue ? 's-late' : ''}>
                        {lead.nextFollowUpAt ? day(lead.nextFollowUpAt) : '—'}
                        {overdue && <span className="s-chip s-chip--bad s-chip--sm">overdue</span>}
                      </td>
                      <td className="s-muted">{lead.lastActivityAt ? ago(lead.lastActivityAt) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Pager meta={meta} onPage={setPage} />
    </div>
  );
}

export function Pager({ meta, onPage }) {
  if (!meta?.pages || meta.pages <= 1) return null;
  return (
    <div className="s-pager">
      <button className="btn btn--ghost btn--sm" disabled={meta.page <= 1} onClick={() => onPage(meta.page - 1)}>Previous</button>
      <span className="s-muted">Page {meta.page} of {meta.pages}</span>
      <button className="btn btn--ghost btn--sm" disabled={meta.page >= meta.pages} onClick={() => onPage(meta.page + 1)}>Next</button>
    </div>
  );
}
