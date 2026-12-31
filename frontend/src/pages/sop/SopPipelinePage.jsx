import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  RefreshCw,
  ShoppingCart,
  UserCheck,
} from 'lucide-react';
import { get } from '../../api/client.js';
import { Stagger, Item } from '../../components/motion.jsx';
import {
  INR,
  STAGE_DEFS,
  TRACK_LABELS,
  computeStageTrail,
  errMsg,
  fmtDate,
  stageLink,
} from './sopContext.js';
import './sop.css';

/**
 * National Enterprises — Order-to-Dispatch Stage Pipeline (/sop).
 * Places every active Sales Order in its exact current stage gate and launches
 * operators directly into that stage's dedicated page.
 */
export default function SopPipelinePage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();

  // Preserve compatibility with legacy ?tab= links from earlier notifications/bookmarks
  useEffect(() => {
    const legacyTab = params.get('tab');
    const order = params.get('order');
    if (legacyTab === 'prod') {
      navigate(stageLink('/sop/fabrication', order), { replace: true });
    } else if (legacyTab === 'supervisor') {
      navigate(stageLink('/sop/supervisor', order), { replace: true });
    }
  }, [params, navigate]);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [stageFilter, setStageFilter] = useState('ALL');
  const [trackFilter, setTrackFilter] = useState('ALL');
  const [query, setQuery] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await get('/projects/sops', {}, { silent: true });
      setData(res.data);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const enriched = useMemo(() => {
    const rows = data?.rows || [];
    return rows.map(row => {
      const pseudoSop = {
        materialAvailability: row.materialAvailability,
        dispatchGate: {
          advancePaymentVerified: row.metrics?.dispatchReady,
          againstPiPaymentVerified: row.metrics?.dispatchReady,
        },
      };
      const trail = computeStageTrail(pseudoSop, row.metrics || {});
      return { ...row, trail };
    });
  }, [data]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return enriched.filter(row => {
      if (stageFilter === 'DISPATCH_READY' && !row.metrics?.dispatchReady) return false;
      if (stageFilter !== 'ALL' && stageFilter !== 'DISPATCH_READY' && row.trail.activeKey !== stageFilter) return false;
      if (trackFilter !== 'ALL' && row.productTrack !== trackFilter) return false;
      if (q) {
        const hay = `${row.number} ${row.customerName} ${row.customerPoNumber || ''} ${row.supervisorName || ''} ${row.lineSummary || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [enriched, stageFilter, trackFilter, query]);

  const kpis = data?.kpis || {};

  return (
    <>
      <header className="np-head">
        <div>
          <div className="np-kicker">National Enterprises · SS &amp; Clean Room SOP</div>
          <h1>Order-to-Dispatch Pipeline</h1>
          <p>
            Track every SS 304/316L Furniture, ISO Clean Room, MS Furniture, and Panel order step by step — from commercial release and BOM through Store 3-day SLA, TIG fabrication, ISO/4-way QC, and Dispatch.
          </p>
        </div>
        <div className="np-row" style={{ gap: 8 }}>
          <Link to="/sop/supervisor" className="np-btn np-btn-secondary">
            <UserCheck size={15} /> Supervisor DPR &amp; PPE
          </Link>
          <Link to="/sales/orders/new" className="np-btn np-btn-primary">
            <ShoppingCart size={15} /> Punch Sales Order
          </Link>
          <button type="button" className="np-btn np-btn-secondary" onClick={load} disabled={loading}>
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

      <Stagger className="np-kpi-grid" gap={0.035} delay={0.02}>
        <Item className="np-kpi-card">
          <div className="np-kpi-label">Active Orders</div>
          <div className="np-kpi-value">{kpis.totalOrders ?? 0}</div>
          <div className="np-kpi-sub">In National stage trail</div>
        </Item>
        <Item className="np-kpi-card">
          <div className="np-kpi-label">Release &amp; Material Pending</div>
          <div className="np-kpi-value">{kpis.preProductionPending ?? 0}</div>
          <div className="np-kpi-sub">Stages 1–2 before floor</div>
        </Item>
        <Item className="np-kpi-card">
          <div className="np-kpi-label">3-Day Purchase SLA Overdue</div>
          <div className="np-kpi-value" style={{ color: (kpis.overduePurchaseFollowUp || 0) > 0 ? 'var(--np-red)' : undefined }}>
            {kpis.overduePurchaseFollowUp ?? 0}
          </div>
          <div className="np-kpi-sub">Shortage follow-ups past due</div>
        </Item>
        <Item className="np-kpi-card">
          <div className="np-kpi-label">On Shopfloor</div>
          <div className="np-kpi-value">{kpis.inFabrication ?? 0}</div>
          <div className="np-kpi-sub">Cutting to passivation</div>
        </Item>
        <Item className="np-kpi-card">
          <div className="np-kpi-label">ISO / 4-Way QC Pending</div>
          <div className="np-kpi-value">{kpis.qcSignoffPending ?? 0}</div>
          <div className="np-kpi-sub">PAO · Design · Client · Sup</div>
        </Item>
        <Item className="np-kpi-card">
          <div className="np-kpi-label">Dispatch Ready</div>
          <div className="np-kpi-value" style={{ color: 'var(--np-green)' }}>
            {kpis.dispatchReady ?? 0}
          </div>
          <div className="np-kpi-sub">QC + Advance + Against-PI clear</div>
        </Item>
      </Stagger>

      <section className="np-panel">
        <div className="np-head-small" style={{ gap: 12 }}>
          <div className="np-row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {[
              ['ALL', `All (${enriched.length})`],
              ...STAGE_DEFS.map(s => [
                s.key,
                `${s.shortLabel} (${enriched.filter(r => r.trail.activeKey === s.key && !r.metrics?.dispatchReady).length})`,
              ]),
              ['DISPATCH_READY', `Dispatch Ready (${enriched.filter(r => r.metrics?.dispatchReady).length})`],
            ].map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={stageFilter === key ? 'np-btn np-btn-primary np-btn-sm' : 'np-btn np-btn-secondary np-btn-sm'}
                onClick={() => setStageFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="np-row" style={{ gap: 8 }}>
            <select
              aria-label="Filter by product track"
              value={trackFilter}
              onChange={e => setTrackFilter(e.target.value)}
              style={{ padding: '7px 10px', borderRadius: 10, border: '1px solid var(--np-border-strong)', background: 'var(--np-surface)', color: 'var(--np-ink)', fontSize: 13 }}
            >
              <option value="ALL">All tracks</option>
              {Object.entries(TRACK_LABELS).map(([k, l]) => (
                <option key={k} value={k}>{l}</option>
              ))}
            </select>
            <input
              aria-label="Search order or customer"
              placeholder="Search order, client, supervisor…"
              value={query}
              onChange={e => setQuery(e.target.value)}
              style={{ padding: '7px 11px', borderRadius: 10, border: '1px solid var(--np-border-strong)', background: 'var(--np-surface)', color: 'var(--np-ink)', fontSize: 13, minWidth: 210 }}
            />
          </div>
        </div>

        {loading && !data ? (
          <p role="status">Loading National manufacturing pipeline…</p>
        ) : !filtered.length ? (
          <div style={{ textAlign: 'center', padding: '36px 16px' }}>
            <ClipboardCheck size={34} style={{ color: 'var(--np-muted)', marginBottom: 8 }} />
            <h3 style={{ margin: '0 0 4px' }}>
              {enriched.length ? 'No orders match the current filter' : 'No active National sales orders yet'}
            </h3>
            <p style={{ margin: '0 auto 14px', maxWidth: 440 }}>
              {enriched.length
                ? 'Clear the search or stage filter to view all active orders.'
                : 'Punch a National equipment sales order to begin its guided 4-stage manufacturing trail.'}
            </p>
            {enriched.length ? (
              <button type="button" className="np-btn np-btn-secondary" onClick={() => { setStageFilter('ALL'); setTrackFilter('ALL'); setQuery(''); }}>
                Show all orders
              </button>
            ) : (
              <Link to="/sales/orders/new" className="np-btn np-btn-primary">
                <ShoppingCart size={15} /> Punch Sales Order
              </Link>
            )}
          </div>
        ) : (
          <div className="nsop-pipeline-grid">
            {filtered.map(row => {
              const { trail } = row;
              return (
                <article key={row.salesOrderId} className="nsop-order-card">
                  <div className="nsop-order-card-head">
                    <div>
                      <h3>{row.number}</h3>
                      <p>{row.customerName}{row.customerPoNumber ? ` · PO ${row.customerPoNumber}` : ''}</p>
                    </div>
                    <span className={row.metrics?.dispatchReady ? 'np-status np-completed' : row.metrics?.followUpOverdue ? 'np-status np-error' : 'np-status np-in_progress'}>
                      {row.metrics?.dispatchReady
                        ? 'Dispatch Ready'
                        : row.metrics?.followUpOverdue
                          ? '3-Day SLA Overdue'
                          : `Stage ${trail.activeStage.num}`}
                    </span>
                  </div>

                  <div className="nsop-order-meta">
                    <span><strong>{INR.format(row.grandTotal || 0)}</strong></span>
                    <span>· {TRACK_LABELS[row.productTrack] || row.productTrack}</span>
                    {row.supervisorName && <span>· Sup: {row.supervisorName}</span>}
                    {row.promisedDate && <span>· Due {fmtDate(row.promisedDate)}</span>}
                  </div>
                  {row.lineSummary && (
                    <div style={{ fontSize: 12.5, color: 'var(--np-muted)' }}>{row.lineSummary}</div>
                  )}

                  <div className="nsop-trail-dots" aria-label="Order stage progress">
                    {trail.stages.map(s => (
                      <Link
                        key={s.key}
                        to={stageLink(s.path, row.salesOrderId)}
                        className={[
                          'nsop-trail-pill',
                          s.overdue ? 'is-overdue' : s.done ? 'is-done' : s.isActiveStage ? 'is-active' : '',
                        ].filter(Boolean).join(' ')}
                      >
                        <span>Stage {s.num}</span>
                        <strong>{s.done ? 'Done ✓' : `${s.pct}%`}</strong>
                      </Link>
                    ))}
                  </div>

                  {row.metrics?.followUpOpen && (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: row.metrics.followUpOverdue ? 'var(--np-red)' : 'var(--np-amber)', fontWeight: 600 }}>
                      <Clock size={14} />
                      {row.metrics.followUpOverdue
                        ? '3-Day Purchase follow-up is overdue'
                        : `3-Day Purchase follow-up: ${row.metrics.followUpDaysLeft} day(s) remaining`}
                    </div>
                  )}

                  <div className="np-row" style={{ paddingTop: 4, borderTop: '1px solid var(--np-border)' }}>
                    <Link
                      to={stageLink(trail.ctaPath, row.salesOrderId)}
                      className={row.metrics?.dispatchReady ? 'np-btn np-btn-secondary np-btn-sm' : 'np-btn np-btn-primary np-btn-sm'}
                    >
                      {row.metrics?.dispatchReady ? <CheckCircle2 size={14} /> : null}
                      {trail.ctaLabel} <ArrowRight size={14} />
                    </Link>
                    <Link
                      to={stageLink('/sop/supervisor', row.salesOrderId)}
                      className="np-btn np-btn-secondary np-btn-sm"
                    >
                      DPR ({row.metrics?.dprCount || 0})
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
