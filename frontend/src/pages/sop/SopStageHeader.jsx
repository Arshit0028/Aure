import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  RefreshCw,
  ShoppingCart,
} from 'lucide-react';
import { INR, TRACK_LABELS, fmtDate, stageLink } from './sopContext.js';
import './sop.css';

/**
 * Shared connected Order Selector + 4-Stage Sequential Trail header used on every
 * separate National SOP stage page so operators always see where the order stands
 * and move cleanly from one completed stage to the next.
 */
export default function SopStageHeader({
  currentStageKey,
  title,
  subtitle,
  ctx,
}) {
  const {
    rows,
    selectedId,
    selectOrder,
    order,
    sop,
    trail,
    supervisors,
    catalogs,
    busy,
    error,
    toast,
    mutateSop,
    refreshAll,
  } = ctx;

  const productTracks = catalogs?.productTracks || [];

  return (
    <>
      <header className="np-head">
        <div>
          <div className="np-kicker">National Manufacturing Trail</div>
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </div>
        <div className="np-row" style={{ gap: 8 }}>
          <Link to="/sop" className="np-btn np-btn-secondary">
            <ClipboardList size={15} /> All Orders Pipeline
          </Link>
          <button
            type="button"
            className="np-btn np-btn-secondary"
            disabled={busy}
            onClick={refreshAll}
          >
            <RefreshCw size={15} /> Refresh
          </button>
        </div>
      </header>

      {error && (
        <div className="np-notice np-error" role="alert">
          <AlertTriangle size={16} />
          <span>{error}</span>
        </div>
      )}
      {toast && (
        <div className="np-notice" role="status" style={{ background: 'var(--np-green-bg)', color: 'var(--np-green)', borderColor: 'rgba(20,122,71,0.28)' }}>
          <CheckCircle2 size={16} />
          <span>{toast}</span>
        </div>
      )}

      {!rows.length ? (
        <section className="np-panel" style={{ textAlign: 'center', padding: '40px 24px' }}>
          <h2 style={{ margin: '0 0 6px' }}>No active National sales orders yet</h2>
          <p style={{ maxWidth: 480, margin: '0 auto 16px' }}>
            Punch an SS Furniture, Clean Room, MS Furniture, or Panel Sales Order to start its connected 4-stage release, store, fabrication, and 4-way QC trail.
          </p>
          <Link to="/sales/orders/new" className="np-btn np-btn-primary">
            <ShoppingCart size={15} /> Punch Sales Order
          </Link>
        </section>
      ) : (
        <section className="nsop-trail-card" aria-label="Order stage trail">
          <div className="nsop-order-bar">
            <div className="nsop-order-bar-left">
              <label className="np-field" style={{ flex: '1.4 1 260px' }}>
                <span>Active Sales Order</span>
                <select
                  aria-label="Active Sales Order"
                  value={selectedId}
                  onChange={e => selectOrder(e.target.value)}
                >
                  {rows.map(r => (
                    <option key={r.salesOrderId} value={r.salesOrderId}>
                      {r.number} · {r.customerName} ({TRACK_LABELS[r.productTrack] || r.productTrack})
                    </option>
                  ))}
                </select>
              </label>

              {sop && (
                <>
                  <label className="np-field">
                    <span>Product Track</span>
                    <select
                      aria-label="Product Track"
                      value={sop.productTrack || 'SS_FURNITURE'}
                      disabled={busy}
                      onChange={e => mutateSop({ productTrack: e.target.value }, 'Product track updated.')}
                    >
                      {(productTracks.length ? productTracks : Object.entries(TRACK_LABELS).map(([key, label]) => ({ key, label }))).map(t => (
                        <option key={t.key} value={t.key}>{t.label}</option>
                      ))}
                    </select>
                  </label>

                  <label className="np-field">
                    <span>Assigned Supervisor</span>
                    <select
                      aria-label="Assigned Supervisor"
                      value={sop.supervisor ? String(sop.supervisor) : ''}
                      disabled={busy}
                      onChange={e => {
                        const val = e.target.value;
                        const found = supervisors.find(u => String(u._id) === val);
                        mutateSop(
                          { supervisor: val || '', supervisorName: found?.name || '' },
                          val ? `Assigned ${found?.name || 'supervisor'}.` : 'Supervisor cleared.'
                        );
                      }}
                    >
                      <option value="">Assign supervisor…</option>
                      {supervisors.map(u => (
                        <option key={u._id} value={u._id}>{u.name}</option>
                      ))}
                    </select>
                  </label>
                </>
              )}
            </div>

            {order && (
              <div className="nsop-order-meta">
                <span><strong>{INR.format(Number(order.grandTotal || 0))}</strong></span>
                {order.customerPoNumber && <span>· PO {order.customerPoNumber}</span>}
                {order.promisedDate && <span>· Due {fmtDate(order.promisedDate)}</span>}
              </div>
            )}
          </div>

          {trail && (
            <nav className="nsop-stepper" aria-label="4-Stage Manufacturing Trail">
              {trail.stages.map(stage => {
                const isViewing = currentStageKey === stage.key;
                const cls = [
                  'nsop-step-node',
                  stage.overdue ? 'is-overdue' : stage.done ? 'is-done' : '',
                  isViewing ? 'is-current' : '',
                ].filter(Boolean).join(' ');
                return (
                  <Link
                    key={stage.key}
                    to={stageLink(stage.path, selectedId)}
                    className={cls}
                    aria-current={isViewing ? 'step' : undefined}
                  >
                    <div className="nsop-step-top">
                      <span className="nsop-step-num">
                        {stage.done ? <CheckCircle2 size={14} /> : stage.num}
                      </span>
                      <span style={{ fontSize: 11, fontWeight: 650, color: stage.overdue ? 'var(--np-red)' : stage.done ? 'var(--np-green)' : isViewing ? 'var(--np-accent)' : 'var(--np-muted)' }}>
                        {stage.overdue ? 'SLA OVERDUE' : stage.done ? 'DONE' : stage.isActiveStage ? 'NEXT UP' : `${stage.pct}%`}
                      </span>
                    </div>
                    <div className="nsop-step-title">{stage.label}</div>
                    <div className="nsop-step-sub">
                      <span>{stage.summary}</span>
                      <span>{stage.pct}%</span>
                    </div>
                    <div className="nsop-mini-bar">
                      <span style={{ width: `${stage.pct}%` }} />
                    </div>
                  </Link>
                );
              })}
            </nav>
          )}
        </section>
      )}
    </>
  );
}
