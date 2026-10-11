import { motion } from 'framer-motion';
import { fmt } from './ui.jsx';

const dotTone = (status) =>
  status === 'APPROVED' ? 'ok' : status === 'REJECTED' ? 'alert' : status === 'PENDING' ? 'pending' : '';

/** Renders the approval chain plus its action history as one auditable trail. */
export default function ApprovalTimeline({ request }) {
  if (!request) return <p style={{ color: 'var(--text-2)', fontSize: 13 }}>No approval has been requested for this document.</p>;

  const stepName = (s) =>
    s.name || (s.approverType === 'ROLE' ? s.role?.name || 'Role approver' : s.approverType === 'USER' ? s.user?.name : 'Department head');

  return (
    <div>
      <div className="timeline">
        {request.steps.map((step, i) => (
          <motion.div className="timeline__node" key={step.order}
            initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.06 }}>
            <span className={`timeline__dot timeline__dot--${dotTone(step.status)}`} />
            <div className="timeline__title">
              Level {step.order} · {stepName(step)}
              {request.currentStep === step.order && request.status === 'PENDING' && (
                <span className="pill pill--pending" style={{ marginLeft: 8 }}>current</span>
              )}
            </div>
            <div className="timeline__meta">
              {step.status}
              {step.actedAt ? ` · ${fmt.dateTime(step.actedAt)}` : step.dueAt ? ` · due ${fmt.dateTime(step.dueAt)}` : ''}
              {step.slaHours ? ` · SLA ${step.slaHours}h` : ''}
            </div>
            {step.comment && <div className="timeline__comment">{step.comment}</div>}
          </motion.div>
        ))}
      </div>

      {request.history?.length > 0 && (
        <>
          <p className="section-title" style={{ marginTop: 18 }}>Action history</p>
          <div className="timeline">
            {request.history.map((h, i) => (
              <div className="timeline__node" key={i}>
                <span className="timeline__dot" />
                <div className="timeline__title">{h.action.replace(/_/g, ' ')} · {h.byName || h.by?.name || 'system'}</div>
                <div className="timeline__meta">{fmt.dateTime(h.at)}</div>
                {h.comment && <div className="timeline__comment">{h.comment}</div>}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
