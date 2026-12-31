import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  FolderKanban, Factory, Plus, Sparkles, ArrowUpRight,
  ShoppingCart, CheckCircle2, AlertTriangle, BellRing, FileText, Truck, Receipt
} from 'lucide-react';
import { get } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { Stagger, Item, Reveal } from '../../components/motion.jsx';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const moneyPaise = v => inr.format(Number(v || 0) / 100);
const moneyInr = v => inr.format(Number(v || 0));
const err = e => e?.response?.data?.error?.message || e?.message || 'Unable to load National hub.';

export default function NationalHub() {
  const { can } = useAuth();
  const [summary, setSummary] = useState(null);
  const [trail, setTrail] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    Promise.all([
      get('/projects/portal-summary', {}, { silent: true }),
      get('/projects/trail', { limit: 8 }, { silent: true }).catch(() => ({ data: null })),
    ])
      .then(([sumRes, trailRes]) => {
        if (!alive) return;
        setSummary(sumRes.data);
        setTrail(trailRes?.data || null);
      })
      .catch(e => {
        if (alive) setError(err(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, []);

  if (loading) {
    return (
      <div className="np-skel-wrap" role="status" aria-label="Loading National Industries command center">
        <span className="sr-only">Loading National Industries command center…</span>
        <div className="np-skel np-skel-head" />
        <div className="np-metrics">
          {[0, 1, 2, 3].map(i => <div key={i} className="np-skel np-skel-metric" />)}
        </div>
        <div className="np-two-col">
          <div className="np-skel np-skel-panel" />
          <div className="np-skel np-skel-panel" />
        </div>
      </div>
    );
  }
  if (error) return <div className="np-notice np-error"><AlertTriangle size={17} /><span>{error}</span></div>;

  const proj = summary?.projects || {};
  const equip = summary?.equipment || {};
  const stages = equip.stageCounts || {};
  const deptPipeline = Array.isArray(equip.departmentPipeline) && equip.departmentPipeline.length
    ? equip.departmentPipeline
    : [
        { step: 1, key: 'sales', dept: 'Sales', label: 'SS & Clean Room SOs', count: stages.orders || 0, meta: `${stages.quotations || 0} open quotes`, route: '/sales/orders' },
        { step: 2, key: 'design', dept: 'Design', label: 'GA & 3D Packages', count: stages.docsPending || 0, meta: 'drawings & DQ/IQ/OQ', route: '/design/home' },
        { step: 3, key: 'bom', dept: 'BOM', label: 'SS / CR BOMs', count: stages.bomPending || 0, meta: 'awaiting BOM', route: '/production/boms' },
        { step: 4, key: 'store', dept: 'Store', label: 'Stock & MIS Issue', count: 0, meta: 'MIS & sheet scrap', route: '/inventory/balances' },
        { step: 5, key: 'purchase', dept: 'Purchase', label: '3-Day Purchase SLA', count: proj.poCount || 0, meta: 'shortage POs', route: '/purchase/desk' },
        { step: 6, key: 'production', dept: 'Production', label: 'SS & CR Shopfloor', count: stages.inProduction || 0, meta: 'on shop floor', route: '/production/work-orders' },
        { step: 7, key: 'quality', dept: 'Quality', label: 'ISO / 4-Way QC', count: stages.qcPending || 0, meta: 'PAO · velocity · 4-way', route: '/sop/qc-dispatch' },
        { step: 8, key: 'dispatch', dept: 'Dispatch', label: 'Ready & Dispatched', count: stages.dispatched || 0, meta: `${stages.readyForDispatch || 0} ready`, route: '/dispatch/desk' },
      ];

  return (
    <>
      <div className="np-head">
        <div>
          <div className="np-kicker">National Enterprises · NILS Command Center</div>
          <h1>Executive Hub</h1>
          <p>Turnkey Govt &amp; Private EPC Projects alongside Stainless Steel &amp; ISO Clean Room Equipment Manufacturing.</p>
        </div>
        <div className="np-row">
          {(can('projects.create') || can('projects.import')) && (
            <Link to="/projects/new" className="np-btn np-btn-primary">
              <Plus size={16} /> New tender project
            </Link>
          )}
          {can('sales.create') && (
            <Link to="/sales/orders/new" className="np-btn np-btn-secondary">
              <ShoppingCart size={15} /> Punch SS / Clean Room SO
            </Link>
          )}
          <Link to="/sop" className="np-btn np-btn-secondary">
            <CheckCircle2 size={15} /> Order-to-Dispatch Trail
          </Link>
          {can('purchase.create') && (
            <Link to="/purchase/service-orders/new" className="np-btn np-btn-secondary">
              <FileText size={15} /> Subcontract / Service PO
            </Link>
          )}
        </div>
      </div>

      {/* Live AI & Automation status bar */}
      <div className="np-row" style={{ gap: 10 }}>
        <span className={'np-status ' + (summary?.groqConfigured ? 'np-approved' : 'np-pending')}>
          <Sparkles size={12} /> {summary?.groqConfigured ? 'Groq AI Reader & Raw Material Engine Active' : 'Groq AI key not configured'}
        </span>
        <span className={'np-status ' + (summary?.mailStatus?.ready ? 'np-approved' : 'np-in_house')}>
          <BellRing size={12} /> {summary?.mailStatus?.ready ? summary.mailStatus.label : 'In-app handovers & audit trail active'}
        </span>
        {proj.pendingApprovals > 0 && (
          <Link to="/projects" className="np-status np-pending" style={{ textDecoration: 'none' }}>
            {proj.pendingApprovals} pending project approval{proj.pendingApprovals === 1 ? '' : 's'}
          </Link>
        )}
      </div>

      {/* Top Executive Metrics with Apple-grade Framer Motion Stagger */}
      <Stagger className="np-metrics" gap={0.04} delay={0.02}>
        <Item className="np-metric">
          <span>Active turnkey contracts</span>
          <strong>{moneyPaise(proj.totalAwardValue)}</strong>
          <small>{proj.activeCount || 0} active of {proj.totalCount || 0} projects · BOQ {moneyPaise(proj.totalBoqBasic)}</small>
        </Item>
        <Item className="np-metric">
          <span>Projects net billed &amp; profit</span>
          <strong>{moneyPaise(proj.totalBilled)}</strong>
          <small>
            Cost {moneyPaise(proj.totalActualCost)} · Profit{' '}
            <b className={(proj.grossProfit || 0) >= 0 ? 'np-good' : 'np-danger'}>
              {moneyPaise(proj.grossProfit)}
              {proj.grossMarginPct !== null && proj.grossMarginPct !== undefined ? ` (${proj.grossMarginPct}%)` : ''}
            </b>
          </small>
        </Item>
        <Item className="np-metric">
          <span>Vendor PO commitments</span>
          <strong>{moneyPaise(proj.poCommittedTotal)}</strong>
          <small>{proj.poCount || 0} POs · Service {moneyPaise(proj.poServiceTotal)} · Material {moneyPaise(proj.poMaterialTotal)}</small>
        </Item>
        <Item className="np-metric">
          <span>SS &amp; Clean Room order book</span>
          <strong>{moneyInr(equip.totalOrderValueInr)}</strong>
          <small>{stages.orders || 0} orders · Invoiced {moneyInr(equip.totalInvoicedInr)} · {stages.quotations || 0} open quotes</small>
        </Item>
      </Stagger>

      {/* Dual Pillar Cards */}
      <Reveal amount="some" className="np-two-col">
        {/* Pillar 1: Turnkey Tender Projects */}
        <section className="np-pillar-card">
          <div className="np-head-small">
            <div>
              <div className="np-kicker">Pillar 1 · EPC &amp; Turnkey Tenders</div>
              <h2>Projects, BOQ &amp; Profitability</h2>
            </div>
            <Link to="/projects" className="np-btn np-btn-secondary np-btn-sm">
              All projects <ArrowUpRight size={14} />
            </Link>
          </div>
          <p>
            Upload Award letters, POs &amp; Annexures with Groq AI, break BOQ lines into raw materials or vendor subcontract POs, and monitor real-time P&amp;L.
          </p>
          <div className="np-row" style={{ gap: 8 }}>
            <span className="np-status np-in_house">{proj.inHousePointsTotal || 0} In-House BOQ lines</span>
            <span className="np-status np-subcontract">{proj.subcontractPointsTotal || 0} Subcontract / Mixed lines</span>
            <span className="np-status np-in_progress">{proj.statusCounts?.IN_PROGRESS || 0} In execution</span>
          </div>

          {(proj.recent || []).length > 0 ? (
            <div className="np-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Stage</th>
                    <th>Contract</th>
                    <th>Cost / Profit</th>
                  </tr>
                </thead>
                <tbody>
                  {(proj.recent || []).slice(0, 5).map(p => (
                    <tr key={p._id}>
                      <td>
                        <Link to={`/projects/${p._id}`} style={{ fontWeight: 650, color: 'var(--np-accent)', textDecoration: 'none' }}>
                          {p.name}
                        </Link>
                        <small className="tp-row-no">{p.clientName} · {p.pointsCount} lines</small>
                      </td>
                      <td><span className={'np-status np-' + String(p.status).toLowerCase()}>{String(p.status).replaceAll('_', ' ')}</span></td>
                      <td>{moneyPaise(p.awardValue ?? p.boqBasic)}</td>
                      <td>
                        <div>{moneyPaise(p.actualCost)}</div>
                        {p.marginPct !== null && p.marginPct !== undefined && (
                          <small className={p.profit >= 0 ? 'np-good' : 'np-danger'}>
                            Margin {p.marginPct}%
                          </small>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="np-empty" style={{ padding: 24 }}>
              <FolderKanban size={28} />
              <p>No turnkey projects yet. Upload your first tender package to lock a BOQ.</p>
            </div>
          )}
        </section>

        {/* Pillar 2: SS & Clean Room 8-Department End-to-End Manufacturing Flow */}
        <section className="np-pillar-card">
          <div className="np-head-small">
            <div>
              <div className="np-kicker">Pillar 2 · SS 304/316L &amp; ISO Clean Room</div>
              <h2>Sales-to-Dispatch Manufacturing Flow</h2>
            </div>
            <Link to="/equipment" className="np-btn np-btn-secondary np-btn-sm">
              Open desk <ArrowUpRight size={14} />
            </Link>
          </div>
          <p>
            Every SS &amp; Clean Room order flows sequentially from Sales &amp; Design GA through AI BOM, Store MIS, 3-Day Purchase SLA, TIG Fabrication, ISO/4-Way QC, and Dispatch.
          </p>

          <Stagger className="np-pipeline np-pipeline-8" gap={0.03} delay={0.03}>
            {deptPipeline.map(d => (
              <Item key={d.key}>
                <Link to={d.route} className="np-stage-card">
                  <span>{d.step}. {d.dept}</span>
                  <strong>{d.count ?? 0}</strong>
                  <small>{d.meta || d.label}</small>
                </Link>
              </Item>
            ))}
          </Stagger>

          <div className="np-row" style={{ gap: 8 }}>
            <span className="np-status np-in_house"><Factory size={12} /> {equip.ssCatalogueCount || 0} SS products</span>
            <span className="np-status np-approved"><CheckCircle2 size={12} /> {equip.cleanRoomCatalogueCount || 0} Clean Room products</span>
            <Link to="/dispatch/desk" className="np-btn np-btn-secondary np-btn-sm"><Truck size={13} /> Dispatch</Link>
            <Link to="/accounts/sales-invoices" className="np-btn np-btn-secondary np-btn-sm"><Receipt size={13} /> Invoices</Link>
          </div>
        </section>
      </Reveal>

      {/* Live Handovers & Email Trail Snapshot */}
      <section className="np-panel">
        <div className="np-head-small">
          <div>
            <h2><BellRing size={18} /> Recent handovers & email trail</h2>
            <p>Real-time cross-department alerts across Projects, Store, Purchase, Production, and Accounts.</p>
          </div>
          <Link to="/national/trail" className="np-btn np-btn-secondary np-btn-sm">
            Full trail <ArrowUpRight size={14} />
          </Link>
        </div>

        {(trail?.timeline || []).length > 0 ? (
          <div className="np-trail-list">
            {(trail.timeline || []).slice(0, 6).map(item => (
              <div className="np-trail-item" key={item.id}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div className="np-trail-meta">
                    <span className={'np-channel-badge np-channel-' + String(item.channel || '').toLowerCase()}>
                      {String(item.channel || '').replaceAll('_', ' ')}
                    </span>
                    <span className={'np-status np-' + String(item.status || '').toLowerCase()}>
                      {String(item.status || '').replaceAll('_', ' ')}
                    </span>
                    {item.entityNumber && <small style={{ fontWeight: 600 }}>{item.entityNumber}</small>}
                  </div>
                  <strong style={{ fontSize: 13.5 }}>{item.title}</strong>
                  {item.detail && <p style={{ margin: '2px 0 0' }}>{item.detail}</p>}
                </div>
                {item.link && (
                  <Link to={item.link} className="np-btn np-btn-secondary np-btn-sm">
                    View <ArrowUpRight size={13} />
                  </Link>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p>No handover records logged yet. Actions across Projects and Sales orders appear here automatically.</p>
        )}
      </section>
    </>
  );
}
