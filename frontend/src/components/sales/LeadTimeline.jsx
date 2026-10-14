import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { leadsApi } from '../../api/salesApi.js';
import { StatusChip, money, dayTime, ago, Skeleton, Empty, ErrorNote } from './primitives.jsx';

/**
 * The Lead 360 timeline.
 *
 * One vertical feed of every act in the lead's life — calls, quotations, each revision,
 * approvals, emails and their opens, the customer's decision, the proforma, the order, the
 * handoff and the invoice. Filtering is client-driven but paging is server-driven with a
 * cursor, so a two-year-old lead with 800 events scrolls without loading all of them.
 */

const CATEGORIES = [
  { key: 'FOLLOW_UP', label: 'Follow-ups', dot: '#0284C7' },
  { key: 'QUOTATION', label: 'Quotations', dot: '#B45309' },
  { key: 'REVISION', label: 'Revisions', dot: '#A16207' },
  { key: 'EMAIL', label: 'Emails', dot: '#0891B2' },
  { key: 'RESPONSE', label: 'Customer', dot: '#15803D' },
  { key: 'PROFORMA', label: 'Proforma', dot: '#B45309' },
  { key: 'ORDER', label: 'Orders', dot: '#15803D' },
  { key: 'HANDOFF', label: 'Handoff', dot: '#475569' },
  { key: 'INVOICE', label: 'Invoices', dot: '#166534' },
  { key: 'PAYMENT', label: 'Payments', dot: '#166534' },
  { key: 'ATTACHMENT', label: 'Files', dot: '#64748B' },
  { key: 'LEAD', label: 'Lead', dot: '#334155' },
  { key: 'SYSTEM', label: 'System', dot: '#94A3B8' }
];

const LINK_FOR = {
  Quotation: (e) => `/sales/quotations/${e.entityId}`,
  ProformaInvoice: (e) => `/sales/proforma/${e.entityId}`,
  SalesOrder: (e) => `/sales/orders/${e.entityId}`,
  SalesInvoice: (e) => `/accounts/sales-invoices?invoice=${e.entityId}`,
  Handoff: (e) => `/sales/handoffs/${e.entityId}`
};

export default function LeadTimeline({ leadId }) {
  const [events, setEvents] = useState([]);
  const [counts, setCounts] = useState({});
  const [active, setActive] = useState([]);
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const fetchPage = useCallback(async ({ append = false, before } = {}) => {
    try {
      setLoading(true);
      const res = await leadsApi.timeline(leadId, {
        categories: active.length ? active.join(',') : undefined,
        search: search || undefined,
        before,
        limit: 40
      });
      setEvents((prev) => (append ? [...prev, ...res.data] : res.data));
      setCursor(res.meta?.nextCursor);
      setHasMore(res.meta?.hasMore);
      if (res.meta?.counts) setCounts(res.meta.counts);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [leadId, active, search]);

  useEffect(() => {
    const timer = setTimeout(() => fetchPage(), search ? 300 : 0);
    return () => clearTimeout(timer);
  }, [fetchPage, search]);

  const toggle = (key) => setActive((prev) => (
    prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
  ));

  const visible = CATEGORIES.filter((c) => counts[c.key]?.count || active.includes(c.key));

  return (
    <div className="s-timeline">
      <div className="s-timeline__controls">
        <input
          className="s-input"
          placeholder="Search the timeline…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="s-timeline__filters">
          {visible.map((c) => (
            <button
              key={c.key}
              className={`s-filter ${active.includes(c.key) ? 's-filter--on' : ''}`}
              onClick={() => toggle(c.key)}
            >
              <span className="s-filter__dot" style={{ background: c.dot }} />
              {c.label}
              {counts[c.key] && <span className="s-filter__count">{counts[c.key].count}</span>}
            </button>
          ))}
          {active.length > 0 && (
            <button className="s-filter s-filter--clear" onClick={() => setActive([])}>Clear</button>
          )}
        </div>
      </div>

      <ErrorNote error={error} onRetry={() => fetchPage()} />

      {loading && !events.length ? <Skeleton rows={5} /> : null}

      {!loading && !events.length ? (
        <Empty
          title="Nothing on this timeline yet"
          hint={active.length ? 'No events match the filters you have on.' : 'Activity appears here as soon as someone logs a call or raises a quotation.'}
        />
      ) : null}

      <ol className="s-feed">
        {events.map((event) => {
          const meta = CATEGORIES.find((c) => c.key === event.category);
          const link = LINK_FOR[event.entityType]?.(event);
          return (
            <li key={event._id} className="s-feed__item">
              <span className="s-feed__dot" style={{ background: meta?.dot || '#94A3B8' }} />
              <div className="s-feed__card">
                <div className="s-feed__head">
                  <span className="s-feed__title">
                    {link ? <Link to={link}>{event.title}</Link> : event.title}
                  </span>
                  {event.badge && <StatusChip status={event.badge} size="sm" />}
                </div>

                {event.body && <p className="s-feed__body">{event.body}</p>}

                <div className="s-feed__foot">
                  <span title={dayTime(event.occurredAt)}>{ago(event.occurredAt)}</span>
                  {event.actorName && <span>· {event.actorName}</span>}
                  {event.isSystem && !event.actorName && <span>· automatic</span>}
                  {event.entityNumber && <span className="mono">· {event.entityNumber}</span>}
                  {event.amount ? <span className="s-feed__amount">{money(event.amount, event.currency)}</span> : null}
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      {hasMore && (
        <button
          className="btn btn--ghost s-feed__more"
          disabled={loading}
          onClick={() => fetchPage({ append: true, before: cursor })}
        >
          {loading ? 'Loading…' : 'Load older activity'}
        </button>
      )}
    </div>
  );
}
