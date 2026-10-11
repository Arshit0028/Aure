import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { followUpsApi } from '../../api/salesApi.js';
import useList from '../../components/sales/useList.js';
import { Pager } from './LeadList.jsx';
import {
  StatusChip, useCan, day, ago, Skeleton, Empty, ErrorNote
} from '../../components/sales/primitives.jsx';

/**
 * The salesperson's working day: everything due, overdue or logged, across every lead.
 *
 * Completing happens in a dialog on this screen rather than by opening each lead, and the
 * dialog schedules the next follow-up in the same action — the moment a call ends is the
 * only moment anyone reliably remembers to book the next one.
 */

const OUTCOMES = [
  ['INTERESTED', 'Interested'],
  ['NEEDS_QUOTE', 'Wants a quotation'],
  ['CALL_BACK', 'Call back later'],
  ['NO_RESPONSE', 'No response'],
  ['NOT_INTERESTED', 'Not interested']
];

export default function FollowUpList() {
  const can = useCan();
  const [search] = useSearchParams();
  const { data, meta, loading, error, params, setFilter, setPage, reload } = useList(followUpsApi.list, {
    due: search.get('due') || undefined
  });
  const [completing, setCompleting] = useState(null);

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
                  const overdue = f.status === 'PLANNED' && new Date(f.scheduledAt) < new Date();
                  return (
                    <tr key={f._id}>
                      <td className={overdue ? 's-late' : ''}>
                        {day(f.scheduledAt)}
                        {overdue && <div className="s-muted">{ago(f.scheduledAt)}</div>}
                      </td>
                      <td>
                        <div>{f.subject}</div>
                        {f.notes && <div className="s-muted">{f.notes.slice(0, 80)}</div>}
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
                        {f.status === 'PLANNED' && can('sales.followup.edit') && (
                          <button className="btn btn--ghost btn--sm" onClick={() => setCompleting(f)}>
                            Complete
                          </button>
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
        <CompleteDialog
          followUp={completing}
          onClose={() => setCompleting(null)}
          onDone={async () => { setCompleting(null); await reload(); }}
        />
      )}
    </div>
  );
}

function CompleteDialog({ followUp, onClose, onDone }) {
  const [form, setForm] = useState({ outcome: 'INTERESTED', notes: '', nextFollowUpAt: '', nextSubject: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await followUpsApi.complete(followUp._id, form);
      await onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title">{followUp.subject}</h3>
        <ErrorNote error={error} />
        <form onSubmit={submit}>
          <label className="s-field">
            <span>How did it go?</span>
            <select value={form.outcome} onChange={set('outcome')} required>
              {OUTCOMES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="s-field">
            <span>What was said</span>
            <textarea rows={3} value={form.notes} onChange={set('notes')} autoFocus />
          </label>

          <div className="s-field__row">
            <label className="s-field">
              <span>Next follow-up</span>
              <input type="date" value={form.nextFollowUpAt} onChange={set('nextFollowUpAt')} />
            </label>
            <label className="s-field">
              <span>About what</span>
              <input value={form.nextSubject} onChange={set('nextSubject')} placeholder="Optional" />
            </label>
          </div>
          <p className="s-muted">
            Leaving the date blank closes this one without scheduling anything further.
          </p>

          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {busy ? 'Saving…' : 'Complete'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
