import { useState } from 'react';
import { Link } from 'react-router-dom';
import { handoffsApi } from '../../api/salesApi.js';
import useList from '../../components/sales/useList.js';
import {
  StatusChip, useCan, day, ago, Skeleton, Empty, ErrorNote
} from '../../components/sales/primitives.jsx';

/**
 * The production and store desks' working view: a column per state, cards ordered by when
 * they are needed. Acknowledging and progressing happen from the card so nobody has to open
 * a sales order to say "yes, we have it".
 */

const COLUMNS = [
  { key: 'PENDING', label: 'Waiting to be picked up' },
  { key: 'ACKNOWLEDGED', label: 'Acknowledged' },
  { key: 'IN_PROGRESS', label: 'In progress' },
  { key: 'COMPLETED', label: 'Completed' }
];

export default function HandoffBoard() {
  const can = useCan();
  const [target, setTarget] = useState('');
  const { data, loading, error, reload } = useList(handoffsApi.list, { limit: 200, sort: 'requiredBy' });
  const [busy, setBusy] = useState(null);

  const rows = target ? data.filter((h) => h.target === target) : data;

  const move = async (handoff, status) => {
    setBusy(handoff._id);
    try {
      if (status === 'ACKNOWLEDGED') await handoffsApi.acknowledge(handoff._id);
      else await handoffsApi.progress(handoff._id, { status });
      await reload();
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="page s-board">
      <header className="s-dash__head">
        <div>
          <h1>Handoffs</h1>
          <p className="s-muted">What sales has released to production and store</p>
        </div>
        <div className="s-dash__range">
          {[['', 'All'], ['PRODUCTION', 'Production'], ['STORE', 'Store']].map(([value, label]) => (
            <button key={value} className={`btn btn--sm ${target === value ? 'btn--primary' : 'btn--ghost'}`} onClick={() => setTarget(value)}>
              {label}
            </button>
          ))}
        </div>
      </header>

      <ErrorNote error={error} onRetry={reload} />
      {loading && !data.length ? <Skeleton rows={5} /> : null}

      {!loading && !rows.length ? (
        <Empty title="Nothing handed off" hint="Cards appear here as soon as a sales order is confirmed." />
      ) : (
        <div className="s-board__cols">
          {COLUMNS.map((col) => {
            const items = rows.filter((h) => h.status === col.key);
            return (
              <section key={col.key} className="s-board__col">
                <header className="s-board__colhead">
                  <span>{col.label}</span>
                  <span className="s-section__count">{items.length}</span>
                </header>

                {items.map((h) => {
                  const late = h.requiredBy && new Date(h.requiredBy) < new Date() && h.status !== 'COMPLETED';
                  return (
                    <article key={h._id} className={`s-board__card ${late ? 's-board__card--late' : ''}`}>
                      <div className="s-board__cardhead">
                        <Link className="mono" to={`/sales/handoffs/${h._id}`}>{h.number}</Link>
                        <span className="s-chip s-chip--info s-chip--sm">{h.target === 'PRODUCTION' ? 'make' : 'stock'}</span>
                      </div>

                      <div className="s-board__customer">{h.customer?.name}</div>
                      <div className="s-muted">
                        {h.salesOrder?.number && <Link className="mono" to={`/sales/orders/${h.salesOrder._id || h.salesOrder}`}>{h.salesOrderNumber}</Link>}
                        {' · '}{h.lines?.length || 0} line(s)
                      </div>

                      <ul className="s-board__lines">
                        {(h.lines || []).slice(0, 3).map((l, i) => (
                          <li key={i}>
                            <span>{l.description || l.item?.name}</span>
                            <span className="num">{l.quantity}</span>
                          </li>
                        ))}
                        {(h.lines?.length || 0) > 3 && <li className="s-muted">+{h.lines.length - 3} more</li>}
                      </ul>

                      <div className="s-board__foot">
                        {h.requiredBy && (
                          <span className={late ? 's-late' : 's-muted'}>
                            {late ? 'overdue — ' : 'needed '}{day(h.requiredBy)}
                          </span>
                        )}
                        {h.priority && h.priority !== 'NORMAL' && <StatusChip status={h.priority} size="sm" />}
                      </div>

                      {can('sales.handoff.edit') && (
                        <div className="s-board__actions">
                          {h.status === 'PENDING' && (
                            <button className="btn btn--sm btn--primary" disabled={busy === h._id} onClick={() => move(h, 'ACKNOWLEDGED')}>
                              Acknowledge
                            </button>
                          )}
                          {h.status === 'ACKNOWLEDGED' && (
                            <button className="btn btn--sm btn--ghost" disabled={busy === h._id} onClick={() => move(h, 'IN_PROGRESS')}>
                              Start
                            </button>
                          )}
                          {h.status === 'IN_PROGRESS' && (
                            <button className="btn btn--sm btn--success" disabled={busy === h._id} onClick={() => move(h, 'COMPLETED')}>
                              Complete
                            </button>
                          )}
                          {h.status === 'COMPLETED' && h.completedAt && (
                            <span className="s-muted">done {ago(h.completedAt)}</span>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}

                {items.length === 0 && <p className="s-muted s-board__none">Nothing here.</p>}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
