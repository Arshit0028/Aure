import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { quotationsApi } from '../../api/salesApi.js';
import useList from '../../components/sales/useList.js';
import { Pager } from './LeadList.jsx';
import {
  StatusChip, LockBadge, Can, money, day, Skeleton, Empty, ErrorNote
} from '../../components/sales/primitives.jsx';

const STATUSES = ['DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'REVISION_REQUESTED', 'PARTIALLY_ORDERED', 'CONVERTED', 'CANCELLED'];

export default function QuotationList() {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const { data, meta, loading, error, params, setFilter, setPage, reload } = useList(quotationsApi.list, {
    expiringInDays: search.get('expiringInDays') || undefined
  });

  return (
    <div className="page s-list">
      <header className="s-dash__head">
        <div>
          <h1>Quotations</h1>
          <p className="s-muted">
            {meta.total ?? 0} in view
            {params.allRevisions !== 'true' && ' · showing the current revision of each negotiation'}
          </p>
        </div>
        <Can any="sales.quotation.create">
          <button className="btn btn--primary" onClick={() => navigate('/sales/quotations/new')}>New quotation</button>
        </Can>
      </header>

      <div className="s-filters">
        <input
          className="s-input"
          placeholder="Search by number or customer PO…"
          defaultValue={params.search || ''}
          onChange={(e) => setFilter('search', e.target.value)}
        />
        <select value={params.status || ''} onChange={(e) => setFilter('status', e.target.value)}>
          <option value="">All states</option>
          {STATUSES.map((s) => <option key={s} value={s}>{s.toLowerCase().replace(/_/g, ' ')}</option>)}
        </select>
        <select value={params.customerDecision || ''} onChange={(e) => setFilter('customerDecision', e.target.value)}>
          <option value="">Any customer decision</option>
          <option value="PENDING">Awaiting response</option>
          <option value="ACCEPTED">Accepted</option>
          <option value="REJECTED">Declined</option>
          <option value="REVISION_REQUESTED">Changes requested</option>
        </select>
        <label className="s-check">
          <input type="checkbox" checked={params.allRevisions === 'true'}
            onChange={(e) => setFilter('allRevisions', e.target.checked ? 'true' : '')} />
          Show every revision
        </label>
      </div>

      <ErrorNote error={error} onRetry={reload} />
      {loading && !data.length ? <Skeleton rows={6} /> : null}

      {!loading && !data.length ? (
        <Empty title="No quotations match" hint="Clear the filters, or raise one from a lead." />
      ) : (
        <div className="card">
          <div className="card__body card__body--flush">
            <table className="s-table">
              <thead>
                <tr>
                  <th>Number</th><th>Customer</th><th>State</th><th>Customer</th>
                  <th className="right">Value</th><th>Valid until</th><th>Owner</th>
                </tr>
              </thead>
              <tbody>
                {data.map((q) => {
                  const expired = q.validUntil && new Date(q.validUntil) < new Date() && q.customerDecision === 'PENDING';
                  return (
                    <tr key={q._id} className="s-table__link" onClick={() => navigate(`/sales/quotations/${q._id}`)}>
                      <td>
                        <Link className="mono" to={`/sales/quotations/${q._id}`}>{q.number}</Link>
                        {q.revisionNo > 0 && <span className="s-chip s-chip--neutral s-chip--sm">R{q.revisionNo}</span>}
                        <LockBadge quotation={q} />
                      </td>
                      <td>{q.customer?.name || '—'}</td>
                      <td><StatusChip status={q.status} size="sm" /></td>
                      <td>
                        {q.customerDecision === 'PENDING'
                          ? <span className="s-muted">{q.sentAt ? 'awaiting' : 'not sent'}</span>
                          : <StatusChip status={q.customerDecision} size="sm" />}
                      </td>
                      <td className="right num">{money(q.grandTotal, q.currency)}</td>
                      <td className={expired ? 's-late' : ''}>
                        {day(q.validUntil)}
                        {expired && <span className="s-chip s-chip--bad s-chip--sm">expired</span>}
                      </td>
                      <td>{q.owner?.name || '—'}</td>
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
