import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, X, MessageSquare, ShieldAlert, ChevronDown } from 'lucide-react';
import { StatusPill, fmtDateTime } from './primitives.jsx';
import { useResource } from '../api/hooks.js';
import { post } from '../api/client.js';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';

/**
 * Shows the live approval chain for a document and lets an approver act.
 * Decisions are always sent to the module's own /decision endpoint so the
 * owning document's status moves in the same request.
 */
export function ApprovalPanel({ requestId, decisionUrl, onDecided, readOnly = false }) {
  const { data: request, loading, reload } = useResource(requestId ? `/approvals/${requestId}` : null, null, { skip: !requestId });
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const toast = useToast();
  const { can } = useAuth();

  if (!requestId) {
    return <div className="banner info">No approval was required for this document under the current policy.</div>;
  }
  if (loading || !request) return <div className="skeleton" style={{ height: 120 }} />;

  const act = async (action) => {
    setBusy(true);
    try {
      await post(decisionUrl || `/approvals/${requestId}/action`, { action, comment, ...(decisionUrl?.startsWith('/purchase/orders/') ? {requestId} : {}) });
      toast.success(`Recorded: ${action.toLowerCase().replace(/_/g, ' ')}`);
      setComment('');
      await reload();
      onDecided?.(action);
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const currentStep = request.steps?.find((s) => s.order === request.currentStep);
  const open = request.status === 'PENDING';
  const canDecide = !readOnly && open && can('approvals.approve', 'admin.approve', 'sales.approve', 'purchase.approve', 'production.approve', 'accounts.approve', 'design.approve');

  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="spread">
        <div className="row">
          <StatusPill value={request.status} />
          <span className="mono-xs muted">
            Step {request.currentStep} of {request.steps?.length} · raised {fmtDateTime(request.createdAt)}
          </span>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => setExpanded((e) => !e)}>
          <motion.span animate={{ rotate: expanded ? 180 : 0 }}><ChevronDown size={14} /></motion.span>
        </button>
      </div>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: 'easeOut' }}
            style={{ overflow: 'hidden' }}
          >
            <div className="timeline">
              {request.steps?.map((step) => {
                const state = step.status === 'APPROVED' ? 'ok'
                  : ['REJECTED', 'CHANGES_REQUESTED'].includes(step.status) ? 'alert'
                    : step.order === request.currentStep && open ? 'current' : '';
                return (
                  <div className="timeline-node" key={step.order}>
                    <span className={`timeline-dot ${state}`} />
                    <div className="spread">
                      <strong style={{ fontSize: 13 }}>{step.name}</strong>
                      <StatusPill value={step.status} />
                    </div>
                    <div className="mono-xs muted">
                      {step.approverType === 'ROLE' && `Role: ${step.role?.name || step.role?.code || 'unassigned'}`}
                      {step.approverType === 'USER' && `User: ${step.user?.name || 'unassigned'}`}
                      {step.approverType === 'DEPARTMENT_HEAD' && 'Department head'}
                      {step.dueAt && ` · due ${fmtDateTime(step.dueAt)}`}
                    </div>
                    {step.comment && <div style={{ fontSize: 12, marginTop: 4 }}>“{step.comment}”</div>}
                    {step.actedAt && <div className="mono-xs muted">Acted {fmtDateTime(step.actedAt)}</div>}
                  </div>
                );
              })}
            </div>

            {request.history?.length > 0 && (
              <details style={{ marginTop: 4 }}>
                <summary className="mono-xs muted" style={{ cursor: 'pointer' }}>
                  Full history ({request.history.length})
                </summary>
                <ul style={{ margin: '8px 0 0', paddingLeft: 16, fontSize: 12 }}>
                  {request.history.map((h, i) => (
                    <li key={i} style={{ marginBottom: 4 }}>
                      <strong>{h.action}</strong> by {h.by?.name || h.byName || 'system'} · {fmtDateTime(h.at)}
                      {h.comment && <> — {h.comment}</>}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {canDecide && (
        <div className="stack" style={{ gap: 8 }}>
          <textarea
            className="textarea"
            style={{ minHeight: 60 }}
            placeholder={`Comment for ${currentStep?.name || 'this step'} (required when rejecting)`}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          <div className="row">
            <button className="btn btn-signal btn-sm" disabled={busy} onClick={() => act('APPROVE')}>
              <Check size={14} /> Approve
            </button>
            <button className="btn btn-sm" disabled={busy || !comment} onClick={() => act('REQUEST_CHANGES')}>
              <MessageSquare size={14} /> Request changes
            </button>
            <button className="btn btn-danger btn-sm" disabled={busy || !comment} onClick={() => act('REJECT')}>
              <X size={14} /> Reject
            </button>
            {!readOnly && can('admin.approve') && (
              <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => act('ADMIN_OVERRIDE')}>
                <ShieldAlert size={14} /> Admin override
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
