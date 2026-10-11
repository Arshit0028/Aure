import { StatusChip, dayTime } from './primitives.jsx';

/**
 * Renders a multi-level approval chain: who is at each level, who has decided, what they
 * said, and how long the current level has left against its SLA.
 */
export default function ApprovalTrail({ request, compact = false }) {
  if (!request) {
    return <p className="s-muted">No approval was required for this document.</p>;
  }

  const now = Date.now();

  return (
    <div className={`s-approval ${compact ? 's-approval--compact' : ''}`}>
      <div className="s-approval__head">
        <StatusChip status={request.status} />
        <span className="s-muted">
          {request.policyName} · level {request.currentStep} of {request.totalSteps}
        </span>
      </div>

      <ol className="s-steps">
        {(request.steps || []).map((step) => {
          const overdue = step.status === 'PENDING' && step.dueAt && new Date(step.dueAt).getTime() < now;
          return (
            <li key={step.order} className={`s-step s-step--${String(step.status || 'waiting').toLowerCase()}`}>
              <span className="s-step__marker">{step.order}</span>
              <div className="s-step__body">
                <div className="s-step__head">
                  <strong>{step.name}</strong>
                  <StatusChip status={step.status} size="sm" />
                  {overdue && <span className="s-chip s-chip--bad s-chip--sm">overdue</span>}
                </div>

                <div className="s-step__meta">
                  {step.decidedAt ? (
                    <span>{dayTime(step.decidedAt)}</span>
                  ) : step.dueAt ? (
                    <span>due {dayTime(step.dueAt)}</span>
                  ) : (
                    <span>waiting</span>
                  )}
                  {step.approvers?.length > 0 && step.status !== 'APPROVED' && (
                    <span>· {step.approvers.length} approver{step.approvers.length > 1 ? 's' : ''} can act</span>
                  )}
                </div>

                {step.comment && <p className="s-step__comment">“{step.comment}”</p>}
              </div>
            </li>
          );
        })}
      </ol>

      {!compact && request.history?.length > 0 && (
        <details className="s-approval__history">
          <summary>Full decision log ({request.history.length})</summary>
          <ul>
            {request.history.map((h, i) => (
              <li key={i}>
                <span className="mono">{h.action}</span>
                {h.stepName && <span> at {h.stepName}</span>}
                <span> · {h.byName || h.by?.name || 'system'}</span>
                <span className="s-muted"> · {dayTime(h.at)}</span>
                {h.viaOverride && <span className="s-chip s-chip--warn s-chip--sm">override</span>}
                {h.comment && <div className="s-muted">{h.comment}</div>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
