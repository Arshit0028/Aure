import { AnimatePresence, motion } from 'framer-motion';
import { X } from 'lucide-react';
import { Children, cloneElement, isValidElement, useEffect, useId } from 'react';
import { numberFormat, toNumber, toDate, toDateTime } from '../lib/intl.js';

/* -------------------------------- Status pill ------------------------------ */

const TONES = {
  DRAFT: 'neutral', PENDING_APPROVAL: 'signal', PENDING: 'signal', IN_REVIEW: 'signal',
  APPROVED: 'ok', RELEASED: 'info', POSTED: 'ok', COMPLETED: 'ok', CLOSED: 'neutral',
  PARTIAL: 'warn', REJECTED: 'alert', CANCELLED: 'neutral', CHANGES_REQUESTED: 'warn',
  SUPERSEDED: 'neutral', FROZEN: 'info', NOT_REQUIRED: 'neutral',
  PASS: 'ok', FAIL: 'alert', RUNNING: 'ok', IDLE: 'neutral', BREAKDOWN: 'alert',
  MAINTENANCE: 'warn', OFFLINE: 'neutral', OPEN: 'signal', ASSIGNED: 'info',
  IN_PROGRESS: 'info', RESOLVED: 'ok', URGENT: 'alert', HIGH: 'warn', NORMAL: 'neutral', LOW: 'neutral'
};

export function StatusPill({ value, tone }) {
  if (!value) return <span className="muted">—</span>;
  const cls = tone || TONES[value] || 'neutral';
  return (
    <span className={`pill ${cls}`}>
      <span className="pill-dot" />
      {String(value).replace(/_/g, ' ')}
    </span>
  );
}

/* ---------------------------------- Drawer -------------------------------- */

export function Drawer({ open, onClose, title, subtitle, children, footer, width }) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="scrim" onClick={onClose}
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
          <motion.aside
            className="drawer"
            style={width ? { width } : undefined}
            role="dialog"
            aria-label={title}
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', stiffness: 320, damping: 34 }}
          >
            <header className="drawer-head">
              <div>
                <h2>{title}</h2>
                {subtitle && <div className="mono-xs muted">{subtitle}</div>}
              </div>
              <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={onClose} aria-label="Close">
                <X size={16} />
              </button>
            </header>
            <div className="drawer-body">{children}</div>
            {footer && <div className="drawer-foot">{footer}</div>}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

/* ---------------------------------- Modal --------------------------------- */

export function Modal({ open, onClose, title, children, footer, width }) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="scrim" onClick={onClose}
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
          <div className="modal-wrap">
            <motion.div
              className="modal"
              style={width ? { width: `min(${width}px, calc(100vw - 24px))`, maxWidth: 'none' } : undefined}
              role="dialog"
              aria-label={title}
              initial={{ opacity: 0, y: 16, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            >
              <header className="modal-head">
                <h2>{title}</h2>
                <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={onClose} aria-label="Close">
                  <X size={16} />
                </button>
              </header>
              <div className="modal-body">{children}</div>
              {footer && <div className="modal-foot">{footer}</div>}
            </motion.div>
          </div>
        </>
      )}
    </AnimatePresence>
  );
}

/* ---------------------------------- Fields -------------------------------- */

/**
 * A labelled form field. The label is tied to its control (htmlFor / id) and
 * the hint or error is announced with it (aria-describedby, aria-invalid), so
 * a screen reader reads "Vehicle no., required" and a click on the label
 * focuses the input. A child that already has an id keeps it.
 */
export function Field({ label, hint, children, error }) {
  const auto = useId();
  const only = Children.count(children) === 1 && isValidElement(children) ? children : null;
  const id = only?.props?.id || `f${auto.replace(/:/g, '')}`;
  const noteId = hint || error ? `${id}-note` : undefined;
  const control = only && typeof only.type !== 'symbol'
    ? cloneElement(only, {
      id,
      ...(noteId ? { 'aria-describedby': [only.props['aria-describedby'], noteId].filter(Boolean).join(' ') } : {}),
      ...(error ? { 'aria-invalid': true } : {}),
    })
    : children;
  return (
    <div className="field">
      {label && <label htmlFor={only ? id : undefined}>{label}</label>}
      {control}
      {hint && !error && <span className="hint" id={noteId}>{hint}</span>}
      {error && <span className="hint" id={noteId} role="alert" style={{ color: 'var(--alert)' }}>{error}</span>}
    </div>
  );
}

export function TextInput({ numeric, ...props }) {
  return <input className={`input ${numeric ? 'num-input' : ''}`} {...props} />;
}

export function Select({ options = [], placeholder = 'Select…', ...props }) {
  return (
    <select className="select" {...props}>
      <option value="">{placeholder}</option>
      {options.map((o) => (
        <option key={o.value ?? o} value={o.value ?? o}>{o.label ?? o}</option>
      ))}
    </select>
  );
}

export function TextArea(props) { return <textarea className="textarea" {...props} />; }

/* ------------------------------ State displays ---------------------------- */

export function EmptyState({ title, body, action }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {body && <p>{body}</p>}
      {action}
    </div>
  );
}

export function Skeleton({ height = 16, width = '100%', style }) {
  return <div className="skeleton" style={{ height, width, ...style }} />;
}

export function TableSkeleton({ rows = 6, cols = 5 }) {
  return (
    <div style={{ padding: 12, display: 'grid', gap: 8 }}>
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="row" style={{ gap: 12 }}>
          {Array.from({ length: cols }).map((__, c) => (
            <Skeleton key={c} height={13} width={c === 0 ? 120 : `${Math.max(60, 140 - c * 14)}px`} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function Panel({ title, actions, children, footer, padded = true }) {
  return (
    <section className="panel">
      {(title || actions) && (
        <header className="panel-head">
          {title && <h2>{title}</h2>}
          {actions && <div style={{ marginLeft: 'auto' }} className="row">{actions}</div>}
        </header>
      )}
      {padded ? <div className="panel-body">{children}</div> : children}
      {footer && <div className="panel-foot">{footer}</div>}
    </section>
  );
}

export function PageHeader({ eyebrow, title, subtitle, actions }) {
  return (
    <div className="page-head">
      <div>
        {eyebrow && <div className="eyebrow" style={{ marginBottom: 4 }}>{eyebrow}</div>}
        <h1>{title}</h1>
        {subtitle && <div className="muted" style={{ marginTop: 2 }}>{subtitle}</div>}
      </div>
      {actions && <div className="page-head-actions">{actions}</div>}
    </div>
  );
}

/* Formatters are built once and reused (lib/intl.js): rebuilding one per call cost the dashboards ~100 ms per load at phone speed. */
export const fmtMoney = (n, currency = 'INR') =>
  numberFormat({ style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(n || 0));

export const fmtNum = (n, d = 2) =>
  toNumber(n || 0, { minimumFractionDigits: 0, maximumFractionDigits: d });

export const fmtDate = (d) => (d ? toDate(d, { day: '2-digit', month: 'short', year: 'numeric' }) : '—');

export const fmtDateTime = (d) => (d ? toDateTime(d, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
