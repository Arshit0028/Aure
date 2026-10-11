import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { proformaApi } from '../../api/salesApi.js';
import useList from '../../components/sales/useList.js';
import { Pager } from './LeadList.jsx';
import {
  StatusChip, money, day, Skeleton, Empty, ErrorNote
} from '../../components/sales/primitives.jsx';

const STATUSES = ['DRAFT', 'SENT', 'PARTIALLY_PAID', 'PAID', 'CONVERTED', 'CANCELLED'];

export default function ProformaList() {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const { data, meta, loading, error, params, setFilter, setPage, reload } = useList(proformaApi.list, {
    unpaid: search.get('unpaid') || undefined
  });

  return (
    <div className="page s-list">
      <header className="s-dash__head">
        <div>
          <h1>Proforma invoices</h1>
          <p className="s-muted">
            {meta.total ?? 0} in view · raised automatically when a quotation is accepted
          </p>
        </div>
      </header>

      <div className="s-filters">
        <input
          className="s-input"
          placeholder="Search by number…"
          defaultValue={params.search || ''}
          onChange={(e) => setFilter('search', e.target.value)}
        />
        <select value={params.status || ''} onChange={(e) => setFilter('status', e.target.value)}>
          <option value="">All states</option>
          {STATUSES.map((s) => <option key={s} value={s}>{s.toLowerCase().replace(/_/g, ' ')}</option>)}
        </select>
        <label className="s-check">
          <input type="checkbox" checked={params.unpaid === 'true'}
            onChange={(e) => setFilter('unpaid', e.target.checked ? 'true' : '')} />
          Awaiting payment only
        </label>
      </div>

      <ErrorNote error={error} onRetry={reload} />
      {loading && !data.length ? <Skeleton rows={6} /> : null}

      {!loading && !data.length ? (
        <Empty title="No proforma invoices" hint="One is raised the moment a customer accepts a quotation." />
      ) : (
        <div className="card">
          <div className="card__body card__body--flush">
            <table className="s-table">
              <thead>
                <tr>
                  <th>Number</th><th>Customer</th><th>From</th><th>State</th>
                  <th className="right">Value</th><th className="right">Advance</th><th>Date</th>
                </tr>
              </thead>
              <tbody>
                {data.map((p) => {
                  const due = Number(p.advanceAmount || 0) - Number(p.advanceReceived || 0);
                  return (
                    <tr key={p._id} className="s-table__link" onClick={() => navigate(`/sales/proforma/${p._id}`)}>
                      <td><Link className="mono" to={`/sales/proforma/${p._id}`}>{p.number}</Link></td>
                      <td>{p.customer?.name || '—'}</td>
                      <td>
                        {p.quotation
                          ? <Link className="mono s-muted" to={`/sales/quotations/${p.quotation._id || p.quotation}`}>{p.quotation.number}</Link>
                          : <span className="s-muted">manual</span>}
                      </td>
                      <td><StatusChip status={p.status} size="sm" /></td>
                      <td className="right num">{money(p.grandTotal, p.currency)}</td>
                      <td className="right num">
                        {p.advanceAmount > 0 ? (
                          <>
                            {money(p.advanceReceived || 0, p.currency)}
                            {due > 0 && <div className="s-muted">{money(due, p.currency)} due</div>}
                          </>
                        ) : '—'}
                      </td>
                      <td>{day(p.date)}</td>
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
