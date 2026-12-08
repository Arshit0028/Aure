import { useNavigate, useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import {useAuth} from '../../context/AuthContext.jsx';
import OrderPolicyCard from '../../components/sales/OrderPolicyCard.jsx';
import { ordersApi } from '../../api/salesApi.js';
import useList from '../../components/sales/useList.js';
import { Pager } from './LeadList.jsx';
import {
  StatusChip, Can, money, day, Skeleton, Empty, ErrorNote
} from '../../components/sales/primitives.jsx';

/* The states an order is actually written with (DISPATCHED / COMPLETED never are — dispatch is the separate dispatch-state filter). */
const STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'CONFIRMED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED', 'CLOSED', 'CANCELLED'];

export default function SalesOrderList() {
  const navigate = useNavigate();
  const {user}=useAuth();
  const [search] = useSearchParams();
  const { data, meta, loading, error, params, setFilter, setPage, reload } = useList(ordersApi.list, {
    awaitingHandoff: search.get('awaitingHandoff') || undefined,
    documents: search.get('documents') || undefined
  });

  return (
    <div className="page s-list">
      <header className="s-dash__head">
        <div>
          <h1>Sales orders</h1>
          <p className="s-muted">{meta.total ?? 0} in view</p>
        </div>
        <Can any="sales.order.create">
          <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {/* HT / LT panels (round 114): an order from the customer's BOQ, a line and a BOM per panel. */}
            <button className="btn" onClick={() => navigate('/sales/orders/from-boq')}>
              From a panel BOQ
            </button>
            <button className="btn btn--primary" onClick={() => navigate('/sales/orders/new')}>
              Punch an order
            </button>
          </span>
        </Can>
      </header>

      {(user?.roleCodes||[]).some(r=>["ADMIN","MANAGEMENT"].includes(r))&&<Link className="btn" to="/sales/orders/warranty">Warranty register</Link>}
      <OrderPolicyCard />

      <div className="s-filters">
        <input
          className="s-input"
          placeholder="Search by order number or customer PO…"
          defaultValue={params.search || ''}
          onChange={(e) => setFilter('search', e.target.value)}
        />
        <select value={params.status || ''} onChange={(e) => setFilter('status', e.target.value)}>
          <option value="">All states</option>
          {STATUSES.map((s) => <option key={s} value={s}>{s.toLowerCase().replace(/_/g, ' ')}</option>)}
        </select>
        <select value={params.handoffStatus || ''} onChange={(e) => setFilter('handoffStatus', e.target.value)}>
          <option value="">Any handoff state</option>
          <option value="PENDING">Handoff pending</option>
          <option value="PARTIAL">Handoff partial</option>
          <option value="DONE">Handoff done</option>
          <option value="FAILED">Handoff failed</option>
        </select>
        <select value={params.dispatchStatus || ''} onChange={(e) => setFilter('dispatchStatus', e.target.value)}>
          <option value="">Any dispatch state</option>
          <option value="NOT_DISPATCHED">Not dispatched</option>
          <option value="PARTIALLY_DISPATCHED">Partly dispatched</option>
          <option value="DISPATCHED">Dispatched</option>
        </select>
        <label className="s-check">
          <input type="checkbox" checked={params.documents === 'pending'} onChange={(e) => setFilter('documents', e.target.checked ? 'pending' : '')} />
          Pending documents
        </label>
        <select value={params.invoiceStatus || ''} onChange={(e) => setFilter('invoiceStatus', e.target.value)}>
          <option value="">Any invoice state</option>
          <option value="NOT_INVOICED">Not invoiced</option>
          <option value="PARTIALLY_INVOICED">Partly invoiced</option>
          <option value="INVOICED">Invoiced</option>
        </select>
      </div>

      <ErrorNote error={error} onRetry={reload} />
      {loading && !data.length ? <Skeleton rows={6} /> : null}

      {!loading && !data.length ? (
        <Empty title="No orders match" hint={params.documents === 'pending' ? 'Every unconfirmed order has its customer PO or LOI on file.' : 'Orders arrive here when a quotation is accepted, or punch one directly.'} />
      ) : (
        <div className="card">
          <div className="card__body card__body--flush">
            <table className="s-table">
              <thead>
                <tr>
                  <th>Number</th><th>Customer</th><th>State</th>
                  <th>Handoff</th><th>Dispatch</th><th>Invoicing</th>
                  <th className="right">Value</th><th>Delivery</th>
                </tr>
              </thead>
              <tbody>
                {data.map((o) => {
                  const late = o.deliveryDate
                    && new Date(o.deliveryDate) < new Date()
                    && !['COMPLETED', 'DISPATCHED', 'CANCELLED'].includes(o.status);
                  return (
                    <tr key={o._id} className="s-table__link" onClick={() => navigate(`/sales/orders/${o._id}`)}>
                      <td data-label="Number">
                        <Link className="mono" to={`/sales/orders/${o._id}`}>{o.number}</Link>
                        {o.customerPoNumber && <div className="mono s-muted">PO {o.customerPoNumber}</div>}
                      </td>
                      <td data-label="Customer">{o.customer?.name || '—'}</td>
                      <td data-label="State">
                        <StatusChip status={o.status} size="sm" />
                        {o.pendingDocuments && <div><span className="s-chip s-chip--warn s-chip--sm" title="No customer PO or LOI on file yet — attach it on the order">pending documents</span></div>}
                      </td>
                      <td data-label="Handoff">
                        {o.handoffStatus === 'FAILED'
                          ? <span className="s-chip s-chip--bad s-chip--sm">failed</span>
                          : <StatusChip status={o.handoffStatus} size="sm" />}
                      </td>
                      <td data-label="Dispatch"><StatusChip status={o.dispatchStatus} size="sm" /></td>
                      <td data-label="Invoicing"><StatusChip status={o.invoiceStatus} size="sm" /></td>
                      <td className="right num" data-label="Value">{money(o.grandTotal, o.currency)}</td>
                      <td className={late ? 's-late' : ''} data-label="Delivery">
                        {o.deliveryDate ? day(o.deliveryDate) : '—'}
                        {late && <span className="s-chip s-chip--bad s-chip--sm">overdue</span>}
                      </td>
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
