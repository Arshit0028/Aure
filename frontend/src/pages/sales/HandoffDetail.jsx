import { useState, useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { handoffsApi } from '../../api/salesApi.js';
import {
  StatusChip, useCan, day, dayTime, Skeleton, ErrorNote, ReasonDialog
} from '../../components/sales/primitives.jsx';

/**
 * One handoff, for the production planner or store keeper working it.
 *
 * The fulfilment column is the point of the screen: it says which lines the warehouse can
 * serve now and which have to be made, with the shortfall spelled out, so nobody has to
 * open the stock module to find out what they have been asked for.
 */

const FULFILMENT_NOTE = {
  STOCK: 'Coverable from existing stock',
  MAKE: 'Nothing on hand — has to be manufactured',
  PARTIAL: 'Part from stock, remainder to be made',
  UNRESOLVED: 'Availability was not checked when this was raised'
};

export default function HandoffDetail() {
  const { id } = useParams();
  const can = useCan();
  const [handoff, setHandoff] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const res = await handoffsApi.get(id);
      setHandoff(res.data);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [id]);

  if (loading) return <div className="page"><Skeleton rows={6} /></div>;
  if (error) return <div className="page"><ErrorNote error={error} onRetry={load} /></div>;
  if (!handoff) return null;

  const h = handoff;
  const late = h.requiredBy && new Date(h.requiredBy) < new Date() && h.status !== 'COMPLETED';

  const act = async (fn) => {
    setBusy(true);
    try {
      await fn();
      setDialog(null);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page s-quote">
      <header className="s-quote__head">
        <div>
          <div className="s-lead360__crumb">
            <Link to="/sales/handoffs">Handoffs</Link>
          </div>
          <h1><span className="mono">{h.number}</span></h1>
          <div className="s-lead360__sub">
            <StatusChip status={h.status} />
            <span className="s-chip s-chip--info s-chip--sm">
              {h.target === 'PRODUCTION' ? 'production' : 'store'}
            </span>
            {h.priority && h.priority !== 'NORMAL' && <StatusChip status={h.priority} size="sm" />}
            <span>{h.customer?.name}</span>
            {h.salesOrder && (
              <Link className="mono" to={`/sales/orders/${h.salesOrder._id || h.salesOrder}`}>
                {h.salesOrderNumber}
              </Link>
            )}
          </div>
        </div>
        {h.requiredBy && (
          <div className="s-quote__total">
            <div className={`s-quote__amount ${late ? 's-late' : ''}`} style={{ fontSize: 20 }}>
              {day(h.requiredBy)}
            </div>
            <div className="s-muted">{late ? 'overdue' : 'needed by'}</div>
          </div>
        )}
      </header>

      {h.trigger === 'MANUAL' && (
        <div className="s-nudge s-nudge--info">
          <div>
            <strong>Raised by hand</strong>
            <p>The automatic handoff did not run for this order, so availability was not resolved.</p>
          </div>
        </div>
      )}

      <div className="s-actionbar">
        {h.status === 'PENDING' && can('sales.handoff.edit') && (
          <button className="btn btn--primary" disabled={busy}
            onClick={() => act(() => handoffsApi.acknowledge(id))}>
            Acknowledge
          </button>
        )}
        {h.status === 'ACKNOWLEDGED' && can('sales.handoff.edit') && (
          <button className="btn btn--primary" disabled={busy}
            onClick={() => act(() => handoffsApi.progress(id, { status: 'IN_PROGRESS' }))}>
            Start work
          </button>
        )}
        {h.status === 'IN_PROGRESS' && can('sales.handoff.edit') && (
          <button className="btn btn--success" disabled={busy}
            onClick={() => act(() => handoffsApi.progress(id, { status: 'COMPLETED' }))}>
            Mark complete
          </button>
        )}
        {!['COMPLETED', 'CANCELLED'].includes(h.status) && can('sales.handoff.edit') && (
          <button className="btn btn--ghost s-actionbar__end" onClick={() => setDialog({ type: 'cancel' })}>
            Cancel handoff
          </button>
        )}
      </div>

      <div className="s-quote__grid">
        <section className="card">
          <div className="card__head"><h2>What was handed over</h2></div>
          <div className="card__body card__body--flush">
            <table className="s-table">
              <thead>
                <tr>
                  <th>#</th><th>Item</th>
                  <th className="right">Required</th><th className="right">Available</th>
                  <th className="right">Shortfall</th><th>Fulfilment</th>
                </tr>
              </thead>
              <tbody>
                {(h.lines || []).map((l, i) => (
                  <tr key={l._id || i}>
                    <td className="s-muted">{i + 1}</td>
                    <td>
                      <div>{l.item?.name || l.description}</div>
                      {l.item?.sku && <div className="mono s-muted">{l.item.sku}</div>}
                      {l.workOrder && <div className="s-muted">Work order raised</div>}
                    </td>
                    <td className="right num">{l.quantity}</td>
                    <td className="right num">{l.availableQty ?? '—'}</td>
                    <td className="right num">{l.shortfallQty > 0 ? l.shortfallQty : '—'}</td>
                    <td>
                      <StatusChip status={l.fulfilment} size="sm" />
                      <div className="s-muted">{FULFILMENT_NOTE[l.fulfilment]}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <div className="s-quote__rail">
          <section className="card">
            <div className="card__head"><h2>Progress</h2></div>
            <div className="card__body">
              <ol className="s-steps">
                {(h.statusHistory || []).map((s, i) => (
                  <li key={i} className="s-step s-step--approved">
                    <span className="s-step__marker">{i + 1}</span>
                    <div className="s-step__body">
                      <div className="s-step__head">
                        <strong>{String(s.to).toLowerCase().replace(/_/g, ' ')}</strong>
                      </div>
                      <div className="s-step__meta">
                        <span>{dayTime(s.at)}</span>
                        {s.byName && <span>· {s.byName}</span>}
                      </div>
                      {s.reason && <p className="s-step__comment">{s.reason}</p>}
                    </div>
                  </li>
                ))}
              </ol>
              {!(h.statusHistory || []).length && <p className="s-muted">Nothing recorded yet.</p>}
            </div>
          </section>

          {h.notes && (
            <section className="card">
              <div className="card__head"><h2>Notes</h2></div>
              <div className="card__body"><p>{h.notes}</p></div>
            </section>
          )}

          {h.lead && (
            <section className="card">
              <div className="card__head"><h2>Origin</h2></div>
              <div className="card__body">
                <p>
                  Traces back to lead{' '}
                  <Link className="mono" to={`/sales/leads/${h.lead._id || h.lead}`}>
                    {h.lead.number || 'view'}
                  </Link>.
                </p>
              </div>
            </section>
          )}
        </div>
      </div>

      <ReasonDialog
        open={dialog?.type === 'cancel'}
        title={`Cancel ${h.number}`}
        label="Why?"
        confirmLabel="Cancel handoff"
        tone="danger"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(notes) => act(() => handoffsApi.progress(id, { status: 'CANCELLED', notes }))}
      />
    </div>
  );
}
