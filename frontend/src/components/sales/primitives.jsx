import { useSyncExternalStore } from 'react';
import { useAuth } from '../../context/AuthContext.jsx';
import { unwrap } from '../../api/salesApi.js';
import { api } from '../../api/client.js';

/**
 * Small shared pieces used across every sales screen. Kept in one file because each is a
 * dozen lines and splitting them would cost more in imports than it saves in clarity.
 */

/* ------------------------------- Formatting ------------------------------- */

export const money = (n, currency = 'INR') => new Intl.NumberFormat('en-IN', {
  style: 'currency', currency, maximumFractionDigits: 2
}).format(Number(n || 0));

export const compactMoney = (n, currency = 'INR') => new Intl.NumberFormat('en-IN', {
  style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1
}).format(Number(n || 0));

export const day = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');

export const dayTime = (d) => (d ? new Date(d).toLocaleString('en-IN', {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
}) : '—');

/** "3 days ago" — the timeline reads better in relative time than in dates. */
export function ago(date) {
  if (!date) return '';
  const seconds = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
  const units = [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [secs, label] of units) {
    const value = Math.floor(seconds / secs);
    if (value >= 1) return `${value} ${label}${value > 1 ? 's' : ''} ago`;
  }
  return 'just now';
}

/* ------------------------------- Permissions ------------------------------ */

/**
 * Permission checks, sourced from the server rather than guessed at from the user object.
 *
 * The shape of `user` differs between deployments — this repo stores `roles` (plural) with
 * the keys on each role, plus per-user extras and denials. Reimplementing that resolution in
 * the browser means two sets of rules that drift apart, and the symptom is buttons that are
 * hidden from people who can use them or shown to people the API will refuse.
 *
 * So the module asks `/api/sales/whoami` once per session and uses exactly what the server
 * says it will honour. The result is cached at module level and shared by every component.
 */

const access = {
  loaded: false,
  failed: false,
  keys: new Set(),
  scope: 'OWN',
  version: 0
};

const listeners = new Set();
const emit = () => { access.version += 1; listeners.forEach((l) => l()); };

let started = false;

function loadAccess() {
  if (started) return;
  started = true;

  api.get('/sales/whoami')
    .then((res) => {
      const { data } = unwrap(res);
      access.keys = new Set(data?.salesPermissions || []);
      access.scope = data?.scope || 'OWN';
      access.loaded = true;
      emit();
    })
    .catch(() => {
      // Older backend, or the endpoint is unreachable. Fall back to whatever the auth
      // context carries so the UI degrades to "show it and let the API decide" rather
      // than hiding every action.
      access.failed = true;
      access.loaded = true;
      emit();
    });
}

const subscribe = (listener) => {
  listeners.add(listener);
  loadAccess();
  return () => listeners.delete(listener);
};

/** Union of the keys reachable from the auth context, whatever shape it is in. */
function keysFromUser(user) {
  const keys = new Set();
  for (const p of user?.permissions || []) if (typeof p === 'string') keys.add(p);
  for (const p of user?.extraPermissions || []) if (typeof p === 'string') keys.add(p);
  for (const role of user?.roles || []) {
    for (const p of role?.permissions || []) if (typeof p === 'string') keys.add(p);
    if (String(role?.code || '').toUpperCase() === 'ADMIN') keys.add('sales.admin');
  }
  for (const p of user?.deniedPermissions || []) keys.delete(p);
  return keys;
}

export function useCan() {
  const { user } = useAuth();
  useSyncExternalStore(subscribe, () => access.version, () => 0);

  return (key) => {
    // Server answer first; the auth context only fills in when whoami is unavailable.
    const keys = access.loaded && !access.failed ? access.keys : keysFromUser(user);

    if (keys.has('sales.admin') || keys.has('*')) return true;
    if (keys.has(key)) return true;
    const [, resource] = key.split('.');
    return keys.has(`sales.${resource}.*`);
  };
}

/** Row-level reach, for screens that want to say "your pipeline" versus "the team's". */
export function useScope() {
  useSyncExternalStore(subscribe, () => access.version, () => 0);
  return access.scope;
}

/** Renders children only when the user holds one of the permissions. */
export function Can({ any, children, fallback = null }) {
  const can = useCan();
  const keys = Array.isArray(any) ? any : [any];
  return keys.some(can) ? children : fallback;
}

/* --------------------------------- Chips ---------------------------------- */

const TONE = {
  DRAFT: 'neutral', PLANNED: 'neutral', NOT_INVOICED: 'neutral', PENDING: 'neutral',
  NEW: 'info', QUALIFIED: 'info', SENT: 'info', OPENED: 'info', ACKNOWLEDGED: 'info',
  IN_PROGRESS: 'info', PARTIALLY_INVOICED: 'info', PARTIAL: 'info', NEGOTIATION: 'info',
  PENDING_APPROVAL: 'warn', CHANGES_REQUESTED: 'warn', REVISION_REQUESTED: 'warn',
  PARTIALLY_PAID: 'warn', PARTIALLY_ORDERED: 'info', OVERDUE: 'warn', URGENT: 'warn', HIGH: 'warn',
  APPROVED: 'good', ACCEPTED: 'good', CONFIRMED: 'good', COMPLETED: 'good', WON: 'good',
  PAID: 'good', DONE: 'good', INVOICED: 'good', CONVERTED: 'good', INTERESTED: 'good',
  REJECTED: 'bad', CANCELLED: 'bad', LOST: 'bad', FAILED: 'bad', NOT_INTERESTED: 'bad', BOUNCED: 'bad',
  /* Money against a quotation / order. */
  NOT_RECEIVED: 'neutral', PARTLY_RECEIVED: 'warn', FULLY_RECEIVED: 'good', POSTED: 'good',
  /* An order's approval, beside its status. */
  APPROVAL_PENDING: 'warn', APPROVAL_APPROVED: 'good', APPROVAL_REJECTED: 'bad', APPROVAL_CHANGES_REQUESTED: 'warn'
};

export function StatusChip({ status, size = 'md' }) {
  if (!status) return null;
  const tone = TONE[status] || 'neutral';
  return (
    <span className={`s-chip s-chip--${tone} ${size === 'sm' ? 's-chip--sm' : ''}`}>
      {String(status).replace(/_/g, ' ').toLowerCase()}
    </span>
  );
}

/** A locked revision is visually distinct everywhere — it is the module's core invariant. */
export function LockBadge({ quotation }) {
  if (!quotation?.isLocked) return null;
  return (
    <span className="s-lock" title={`Frozen when ${String(quotation.lockReason || '').toLowerCase()} on ${dayTime(quotation.lockedAt)}`}>
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
        <rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
      locked
    </span>
  );
}

/* --------------------------------- States --------------------------------- */

export function Empty({ title, hint, action }) {
  return (
    <div className="s-empty">
      <div className="s-empty__title">{title}</div>
      {hint && <p className="s-empty__hint">{hint}</p>}
      {action}
    </div>
  );
}

export function ErrorNote({ error, onRetry }) {
  if (!error) return null;
  return (
    <div className="s-error">
      <strong>{error.message || String(error)}</strong>
      {onRetry && <button className="btn btn--ghost btn--sm" onClick={onRetry}>Try again</button>}
    </div>
  );
}

export function Skeleton({ rows = 3 }) {
  return (
    <div className="s-skeleton">
      {Array.from({ length: rows }).map((_, i) => <div key={i} className="s-skeleton__row" />)}
    </div>
  );
}

/** Modal used by every confirm-with-a-reason action in the module. */
export function ReasonDialog({ open, title, label, placeholder, confirmLabel = 'Confirm', tone = 'primary', onConfirm, onClose, busy, required = true, children }) {
  if (!open) return null;
  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title">{title}</h3>
        <form onSubmit={(e) => { e.preventDefault(); onConfirm(new FormData(e.currentTarget).get('reason')); }}>
          {children}
          <label className="s-field">
            <span>{label}</span>
            <textarea name="reason" rows={3} placeholder={placeholder} required={required} autoFocus />
          </label>
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className={`btn btn--${tone}`} disabled={busy}>
              {busy ? 'Working…' : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
