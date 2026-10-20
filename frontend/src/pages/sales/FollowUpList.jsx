import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { followUpsApi } from '../../api/salesApi.js';
import useList from '../../components/sales/useList.js';
import { Pager } from './LeadList.jsx';
import {
  StatusChip, useCan, dayTime, ago, Skeleton, Empty, ErrorNote
} from '../../components/sales/primitives.jsx';
import { CompleteFollowUpDialog, RescheduleDialog } from '../../components/sales/FollowUpDialogs.jsx';
import '../../styles/followups.css';

/**
 * The salesperson's working day: everything due, overdue or logged, across every lead.
 *
 * Completing happens in a dialog on this screen rather than by opening each lead, and the
 * dialog schedules the next follow-up in the same action — the moment a call ends is the
 * only moment anyone reliably remembers to book the next one.
 */

export default function FollowUpList() {
  const can = useCan();
  const [search] = useSearchParams();
  const { data, meta, loading, error, params, setFilter, setPage, reload } = useList(followUpsApi.list, {
    due: search.get('due') || undefined
  });
  const [completing, setCompleting] = useState(null);
  const [moving, setMoving] = useState(null);

  const filters = [
    ['', 'Everything'],
    ['today', 'Due today'],
    ['overdue', 'Overdue']
  ];

  return (
    <div className="page s-list">
      <header className="s-dash__head">
        <div>
          <h1>Follow-ups</h1>
          <p className="s-muted">{meta.total ?? 0} in view</p>
        </div>
        <div className="s-dash__range">
          <Link className="btn btn--ghost btn--sm" to="/sales/followups/calendar">Calendar</Link>
          {filters.map(([value, label]) => (
            <button
              key={value}
              className={`btn btn--sm ${(params.due || '') === value ? 'btn--primary' : 'btn--ghost'}`}
              onClick={() => setFilter('due', value)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      <div className="s-filters">
        <input
          className="s-input"
          placeholder="Search by subject or notes…"
          defaultValue={params.search || ''}
          onChange={(e) => setFilter('search', e.target.value)}
        />
        <select value={params.type || ''} onChange={(e) => setFilter('type', e.target.value)}>
          <option value="">Any type</option>
          <option value="CALL">Call</option>
          <option value="EMAIL">Email</option>
          <option value="MEETING">Meeting</option>
          <option value="SITE_VISIT">Site visit</option>
          <option value="WHATSAPP">WhatsApp</option>
        </select>
        <select value={params.status || ''} onChange={(e) => setFilter('status', e.target.value)}>
          <option value="">Any status</option>
          <option value="PLANNED">Planned</option>
          <option value="DONE">Done</option>
        </select>
      </div>

      <ErrorNote error={error} onRetry={reload} />
      {loading && !data.length ? <Skeleton rows={6} /> : null}

      {!loading && !data.length ? (
        <Empty
          title={params.due === 'overdue' ? 'Nothing overdue' : 'No follow-ups here'}
          hint={params.due === 'overdue'
            ? 'Everything scheduled is still within its date.'
            : 'Log one from any lead to start tracking a conversation.'}
        />
      ) : (
        <div className="card">
          <div className="card__body card__body--flush">
            <table className="s-table">
              <thead>
                <tr>
                  <th>Due</th><th>Subject</th><th>Lead</th>
                  <th>Type</th><th>Status</th><th>Owner</th><th />
                </tr>
              </thead>
              <tbody>
                {data.map((f) => {
                  const overdue = ['PLANNED', 'OVERDUE'].includes(f.status) && new Date(f.scheduledAt) < new Date();
                  return (
                    <tr key={f._id}>
                      <td className={overdue ? 's-late' : ''}>
                        {dayTime(f.scheduledAt)}
                        {overdue && <div className="s-muted">{ago(f.scheduledAt)}</div>}
                      </td>
                      <td>
                        <div>{f.subject}{['HIGH', 'URGENT'].includes(f.priority) && <span className="fu-prio">{f.priority.toLowerCase()}</span>}</div>
                        {(f.nextAction || f.notes) && <div className="s-muted">{(f.nextAction ? `Next: ${f.nextAction}` : f.notes).slice(0, 80)}</div>}
                      </td>
                      <td>
                        {f.lead && (
                          <Link className="mono" to={`/sales/leads/${f.lead._id || f.lead}`}>
                            {f.lead.number || 'lead'}
                          </Link>
                        )}
                        {f.lead?.companyName && <div className="s-muted">{f.lead.companyName}</div>}
                      </td>
                      <td className="s-muted">{f.type?.toLowerCase().replace(/_/g, ' ')}</td>
                      <td>
                        <StatusChip status={f.outcome && f.outcome !== 'PENDING' ? f.outcome : f.status} size="sm" />
                      </td>
                      <td>{f.owner?.name || '—'}</td>
                      <td>
                        {['PLANNED', 'OVERDUE'].includes(f.status) && can('sales.followup.edit') && (
                          <>
                            <button className="btn btn--ghost btn--sm" onClick={() => setCompleting(f)}>Mark done</button>
                            <button className="btn btn--ghost btn--sm" onClick={() => setMoving(f)}>Reschedule</button>
                          </>
                        )}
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

      {completing && (
        <CompleteFollowUpDialog
          followUp={completing}
          onClose={() => setCompleting(null)}
          onDone={async () => { setCompleting(null); await reload(); }}
        />
      )}
      {moving && (
        <RescheduleDialog
          followUp={moving}
          onClose={() => setMoving(null)}
          onDone={async () => { setMoving(null); await reload(); }}
        />
      )}
    </div>
  );
}
