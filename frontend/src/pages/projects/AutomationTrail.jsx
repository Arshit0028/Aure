import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Mail, BellRing, RefreshCw, Send, CheckCircle2, AlertTriangle, ArrowUpRight } from 'lucide-react';
import { get, post } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import NationalNav from './NationalNav.jsx';

const err = e => e?.response?.data?.error?.message || e?.message || 'Unable to load activity trail.';
const CHANNELS = [
  ['ALL', 'All events'],
  ['EMAIL', 'Emails'],
  ['HANDOVER', 'Handovers'],
  ['PROJECT_EVENT', 'Project actions'],
  ['NOTIFICATION', 'Notifications'],
  ['AUDIT', 'Audit log'],
];

function fmtTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export default function AutomationTrail({ projectId = null, project = null, closed = false, embedded = false, onSent = null }) {
  const { can } = useAuth();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [channel, setChannel] = useState('ALL');
  const [tick, setTick] = useState(0);

  // Composer state when embedded on a ProjectDetail page
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState(project ? `[${project.number}] ${project.name} — Handover & Status Update` : '');
  const [message, setMessage] = useState('');
  const [nextStep, setNextStep] = useState('');
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState(null);
  const [sendError, setSendError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    const endpoint = projectId ? `/projects/${projectId}/trail` : '/projects/trail';
    get(endpoint, { limit: 80 }, { silent: true })
      .then(res => {
        if (alive) setData(res.data);
      })
      .catch(e => {
        if (alive) setError(err(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [projectId, tick]);

  async function handleSendEmail(e) {
    e.preventDefault();
    if (!projectId || sending) return;
    setSending(true);
    setSendError('');
    setSendResult(null);
    try {
      const res = await post(`/projects/${projectId}/notify-email`, {
        to,
        cc: cc || undefined,
        subject,
        message,
        nextStep: nextStep || undefined,
      }, { silent: true });
      setSendResult(res.data);
      setMessage('');
      setNextStep('');
      setTick(t => t + 1);
      if (onSent) onSent();
    } catch (e2) {
      setSendError(err(e2));
    } finally {
      setSending(false);
    }
  }

  const timeline = (data?.timeline || []).filter(item => channel === 'ALL' || item.channel === channel);
  const mailStatus = data?.mailStatus;

  return (
    <>
      {!embedded && (
        <>
          <NationalNav active="trail" />
          <div className="np-head">
            <div>
              <div className="np-kicker">National Enterprises · Automation</div>
              <h1>Handovers & Notification Trail</h1>
              <p>Every department handover, approval alert, and automated National email in one chronological ledger.</p>
            </div>
            <div className="np-row">
              <Link to="/profile" className="np-btn np-btn-secondary">
                <Mail size={15} /> Mail & Gmail setup
              </Link>
              <button type="button" className="np-btn np-btn-secondary" onClick={() => setTick(t => t + 1)}>
                <RefreshCw size={15} /> Refresh
              </button>
            </div>
          </div>
        </>
      )}

      {mailStatus && (
        <div className={'np-notice ' + (mailStatus.ready ? 'np-notice-success' : 'np-notice-info')}>
          {mailStatus.ready ? <CheckCircle2 size={17} /> : <BellRing size={17} />}
          <div>
            <strong>{mailStatus.ready ? 'Automated National email active' : 'In-app handovers & audit trail active'}</strong>
            {' · '}
            <span>{mailStatus.label}</span>
            {!mailStatus.ready && (
              <>
                {' — '}
                <Link to="/profile" style={{ fontWeight: 650, color: 'inherit' }}>Connect @nationalgroupinc.com Gmail</Link>
                {' or set '}
                <code>NATIONAL_SMTP_*</code>
                {' on Render for zero-touch automated handover emails.'}
              </>
            )}
          </div>
        </div>
      )}

      {projectId && !closed && can('projects.update') && (
        <div className="np-panel">
          <div className="np-head-small">
            <div>
              <h2><Send size={18} /> Send project handover / status email</h2>
              <p>Dispatches a branded National Enterprises brief with live BOQ, execution, cost, and profit KPIs, logged automatically below.</p>
            </div>
          </div>
          {sendError && <div className="np-notice np-error"><AlertTriangle size={16} /><span>{sendError}</span></div>}
          {sendResult && (
            <div className="np-notice np-notice-success">
              <CheckCircle2 size={16} />
              <span>Email delivered via {sendResult.mode} ({sendResult.logNumber}) to {sendResult.recipients} recipient(s).</span>
            </div>
          )}
          <form onSubmit={handleSendEmail}>
            <div className="np-fields">
              <label className="np-field">
                <span>To (comma-separated emails) *</span>
                <input value={to} onChange={e => setTo(e.target.value)} placeholder="purchase@nationalgroupinc.com, site@nationalgroupinc.com" required />
              </label>
              <label className="np-field">
                <span>Cc (optional)</span>
                <input value={cc} onChange={e => setCc(e.target.value)} placeholder="director@nationalgroupinc.com" />
              </label>
            </div>
            <label className="np-field">
              <span>Subject *</span>
              <input value={subject} onChange={e => setSubject(e.target.value)} required />
            </label>
            <label className="np-field">
              <span>Handover / status note *</span>
              <textarea rows={3} value={message} onChange={e => setMessage(e.target.value)} placeholder="Summarize site progress, vendor PO scope, raw material requirement, or billing milestone…" required />
            </label>
            <label className="np-field">
              <span>Highlighted next action (optional)</span>
              <input value={nextStep} onChange={e => setNextStep(e.target.value)} placeholder="e.g. Raise Service PO for Point 4.2 or release Store issue slip" />
            </label>
            <button type="submit" className="np-btn np-btn-primary" disabled={sending || !to.trim() || !message.trim()}>
              <Send size={15} /> {sending ? 'Sending brief…' : 'Send National brief & log'}
            </button>
          </form>
        </div>
      )}

      <div className="np-panel">
        <div className="np-head-small">
          <div>
            <h2><BellRing size={18} /> Chronological trail</h2>
            <p>
              {data?.counts
                ? `${data.counts.emailsSent}/${data.counts.emails} emails sent · ${data.counts.handoffs} floor handovers · ${data.counts.projectEvents} project events · ${data.counts.notifications} notifications`
                : 'Loading live National records…'}
            </p>
          </div>
          <div className="np-chip-row">
            {CHANNELS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="np-chip"
                style={channel === key ? { background: 'var(--np-accent)', color: '#fff', borderColor: 'var(--np-accent)' } : undefined}
                onClick={() => setChannel(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {error && <div className="np-notice np-error"><AlertTriangle size={16} /><span>{error}</span></div>}
        {loading && <p role="status">Loading trail…</p>}

        {!loading && !timeline.length && (
          <div className="np-empty">
            <BellRing size={30} />
            <h3>No events in this filter yet</h3>
            <p>Creating projects, approving BOQ/material plans, updating execution modes, or sending handover briefs logs entries here automatically.</p>
          </div>
        )}

        <div className="np-trail-list">
          {timeline.map(item => (
            <div className="np-trail-item" key={item.id}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div className="np-trail-meta">
                  <span className={'np-channel-badge np-channel-' + String(item.channel || '').toLowerCase()}>
                    {String(item.channel || '').replaceAll('_', ' ')}
                  </span>
                  <span className={'np-status np-' + String(item.status || '').toLowerCase()}>
                    {String(item.status || '').replaceAll('_', ' ')}
                  </span>
                  {item.emailSent && <span className="np-status np-sent">Auto-emailed</span>}
                  {item.entityNumber && <small style={{ fontWeight: 600 }}>{item.entityNumber}</small>}
                </div>
                <strong style={{ display: 'block', fontSize: 14 }}>{item.title}</strong>
                {item.detail && <p style={{ margin: '3px 0 0' }}>{item.detail}</p>}
                <small style={{ color: 'var(--np-muted)' }}>
                  {item.actor} · {fmtTime(item.at)}
                </small>
              </div>
              {item.link && !embedded && (
                <Link to={item.link} className="np-btn np-btn-secondary np-btn-sm">
                  Open <ArrowUpRight size={13} />
                </Link>
              )}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
