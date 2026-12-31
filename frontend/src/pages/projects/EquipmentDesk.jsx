import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Factory, Plus, ShoppingCart, FileText, Search, ArrowUpRight,
  CheckCircle2, AlertTriangle, X, Layers, ShieldCheck, Truck, Receipt
} from 'lucide-react';
import { get, post } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { Stagger, Item } from '../../components/motion.jsx';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const err = e => e?.response?.data?.error?.message || e?.message || 'Request failed.';

const PRESETS = [
  { label: 'Dynamic Pass Box', division: 'CLEAN_ROOM', hsnSac: '84213920', uom: 'NOS', materialGrade: 'SS 304 Satin Finish (16 SWG)', cleanClass: 'ISO Class 5 (Class 100)', dimensions: '600 x 600 x 600 mm', sellingPrice: '145000' },
  { label: 'Horizontal Laminar Air Flow (LAF)', division: 'CLEAN_ROOM', hsnSac: '84213920', uom: 'NOS', materialGrade: 'SS 304 + HEPA H14 (99.995%)', cleanClass: 'ISO Class 5', dimensions: '1200 x 600 x 600 mm', sellingPrice: '185000' },
  { label: 'Cleanroom Air Shower', division: 'CLEAN_ROOM', hsnSac: '84213990', uom: 'NOS', materialGrade: 'SS 304 Double Wall', cleanClass: 'ISO Class 5', dimensions: '1500 x 1200 x 2100 mm', sellingPrice: '285000' },
  { label: 'Biosafety Cabinet Class II A2', division: 'CLEAN_ROOM', hsnSac: '84213920', uom: 'NOS', materialGrade: 'SS 316L Pharma Interior', cleanClass: 'ISO Class 5 (GMP A)', dimensions: '1200 x 750 x 1350 mm', sellingPrice: '240000' },
  { label: 'Modular Cleanroom Wall Panel (PUF)', division: 'CLEAN_ROOM', hsnSac: '73089090', uom: 'SQM', materialGrade: 'PCGI / SS 304 · 50mm PUF', cleanClass: 'ISO Class 7 / 8', dimensions: '1200 x 3000 x 50 mm', sellingPrice: '3800' },
  { label: 'SS 304 Cleanroom Work Table', division: 'SS', hsnSac: '94032090', uom: 'NOS', materialGrade: 'SS 304 · 16 SWG Matt (Ra <= 0.8um)', cleanClass: 'GMP Grade', dimensions: '1800 x 750 x 850 mm', sellingPrice: '32000' },
  { label: 'SS 304 Material Transfer Trolley', division: 'SS', hsnSac: '87168010', uom: 'NOS', materialGrade: 'SS 304 TIG Argon Tubular Frame', cleanClass: 'GMP Grade', dimensions: '900 x 600 x 900 mm', sellingPrice: '24500' },
  { label: 'SS 304 Garment Storage Cabinet', division: 'SS', hsnSac: '94032090', uom: 'NOS', materialGrade: 'SS 304 · HEPA H14 Optional', cleanClass: 'GMP Grade', dimensions: '1200 x 500 x 1950 mm', sellingPrice: '68000' },
];

const BLANK_FORM = {
  name: '',
  division: 'CLEAN_ROOM',
  sku: '',
  hsnSac: '84213920',
  uom: 'NOS',
  gstRate: '18',
  sellingPrice: '',
  materialGrade: 'SS 304',
  dimensions: '',
  cleanClass: '',
  specifications: '',
};

function StageBadge({ stage }) {
  if (!stage) return <span>—</span>;
  const cls = 'np-stage-pill is-' + String(stage.state || 'PENDING').toLowerCase();
  return (
    <Link to={stage.link || '#'} className={cls} title={stage.label}>
      {stage.label}
    </Link>
  );
}

export default function EquipmentDesk() {
  const { can } = useAuth();
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [division, setDivision] = useState('ALL');
  const [q, setQ] = useState('');
  const [tick, setTick] = useState(0);

  // Quick-add equipment modal
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState(BLANK_FORM);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [createdBanner, setCreatedBanner] = useState(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    get('/projects/portal-summary', {}, { silent: true })
      .then(res => { if (alive) setSummary(res.data); })
      .catch(e => { if (alive) setError(err(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tick]);

  function applyPreset(preset) {
    setForm({
      ...BLANK_FORM,
      name: preset.label,
      division: preset.division,
      hsnSac: preset.hsnSac,
      uom: preset.uom,
      sellingPrice: preset.sellingPrice,
      materialGrade: preset.materialGrade,
      dimensions: preset.dimensions,
      cleanClass: preset.cleanClass,
      specifications: `${preset.label} · ${preset.materialGrade} · ${preset.dimensions} · ${preset.cleanClass}`,
    });
  }

  async function handleCreateProduct(e) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setSaveError('');
    try {
      const res = await post('/projects/equipment-products', form, { silent: true });
      setCreatedBanner(res.data);
      setModalOpen(false);
      setForm(BLANK_FORM);
      setTick(t => t + 1);
    } catch (e2) {
      setSaveError(err(e2));
    } finally {
      setSaving(false);
    }
  }

  const equip = summary?.equipment || {};
  const stages = equip.stageCounts || {};
  const deptPipeline = Array.isArray(equip.departmentPipeline) && equip.departmentPipeline.length
    ? equip.departmentPipeline
    : [
        { step: 1, key: 'sales', dept: 'Sales', label: 'SS & Clean Room SOs', count: stages.orders || 0, meta: inr.format(equip.totalOrderValueInr || 0), route: '/sales/orders' },
        { step: 2, key: 'design', dept: 'Design', label: 'GA & 3D Drawings', count: stages.docsPending || 0, meta: 'GA / DQ-IQ-OQ pack', route: '/design/home' },
        { step: 3, key: 'bom', dept: 'BOM', label: 'AI BOM & Nesting', count: stages.bomPending || 0, meta: 'orders pending BOM', route: '/production/boms' },
        { step: 4, key: 'store', dept: 'Store', label: 'MIS & Scrap Return', count: 0, meta: 'SS sheet heat lots', route: '/inventory/balances' },
        { step: 5, key: 'purchase', dept: 'Purchase', label: '3-Day Purchase SLA', count: 0, meta: 'HEPA & SS sheets', route: '/purchase/desk' },
        { step: 6, key: 'production', dept: 'Production', label: 'SS / CR Fabrication', count: stages.inProduction || 0, meta: 'Cut · TIG · Buff', route: '/sop/fabrication' },
        { step: 7, key: 'quality', dept: 'Quality', label: 'ISO & 4-Way QC', count: stages.qcPending || 0, meta: 'PAO · 0.45 m/s · 4-Way', route: '/sop/qc-dispatch' },
        { step: 8, key: 'dispatch', dept: 'Dispatch', label: 'Packing & Shipment', count: stages.dispatched || 0, meta: `${stages.readyForDispatch || 0} ready · ${inr.format(equip.totalInvoicedInr || 0)}`, route: '/dispatch/desk' },
      ];
  const query = q.trim().toLowerCase();

  const orders = (equip.orders || []).filter(o => {
    if (division !== 'ALL' && o.division !== division && o.division !== 'BOTH') return false;
    if (!query) return true;
    return [o.number, o.customerName, o.customerPoNumber, o.lineSummary].some(v => String(v || '').toLowerCase().includes(query));
  });

  const catalogue = (equip.catalogue || []).filter(item => {
    if (division !== 'ALL' && item.division !== division) return false;
    if (!query) return true;
    return [item.sku, item.name, item.hsnSac, item.category].some(v => String(v || '').toLowerCase().includes(query));
  });

  return (
    <>
      <div className="np-head">
        <div>
          <div className="np-kicker">National Enterprises · SS 304/316L &amp; ISO Clean Room</div>
          <h1>SS &amp; Clean Room Equipment</h1>
          <p>End-to-end manufacturing desk from Sales Order &amp; Design GA through AI BOM, Store MIS, 3-Day Purchase SLA, TIG Fabrication, ISO/GMP QC, and Dispatch.</p>
        </div>
        <div className="np-row">
          {can('sales.create') && (
            <>
              <button type="button" className="np-btn np-btn-secondary" onClick={() => { setSaveError(''); setModalOpen(true); }}>
                <Plus size={15} /> Add SS / Clean Room equipment
              </button>
              <Link to="/sales/quotations/new" className="np-btn np-btn-secondary">
                <FileText size={15} /> New quotation
              </Link>
              <Link to="/sales/orders/new" className="np-btn np-btn-primary">
                <ShoppingCart size={15} /> Punch sales order
              </Link>
            </>
          )}
        </div>
      </div>

      {createdBanner && (
        <div className="np-notice np-notice-success">
          <CheckCircle2 size={17} />
          <span>
            Activated <strong>{createdBanner.sku} — {createdBanner.name}</strong> ({createdBanner.category} shopfloor · HSN {createdBanner.hsnSac}). Ready to punch on Quotations, Sales Orders &amp; BOMs.
            {' '}<Link to="/sales/orders/new" style={{ fontWeight: 650, color: 'inherit' }}>Punch Sales Order now →</Link>
          </span>
        </div>
      )}

      {/* 8-Department End-to-End SS & Clean Room Manufacturing Lifecycle */}
      <section className="np-panel">
        <div className="np-head-small">
          <h2>8-Stage SS &amp; Clean Room manufacturing process</h2>
          <small style={{ color: 'var(--np-muted)' }}>Sales → Design → BOM → Store → Purchase → Production → ISO QC → Dispatch</small>
        </div>
        <Stagger className="np-pipeline np-pipeline-8" gap={0.03} delay={0.02}>
          {deptPipeline.map(d => (
            <Item key={d.key}>
              <Link to={d.route} className="np-stage-card">
                <span>{d.step} · {d.dept}</span>
                <strong>{d.count ?? 0}</strong>
                <small>{d.meta || d.label}</small>
              </Link>
            </Item>
          ))}
        </Stagger>
      </section>

      {/* Filter & Search Bar */}
      <div className="np-row">
        <div className="np-chip-row">
          {[['ALL', 'All divisions'], ['SS', 'Stainless Steel (SS)'], ['CLEAN_ROOM', 'Clean Room Equipment']].map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="np-chip"
              style={division === key ? { background: 'var(--np-accent)', color: '#fff', borderColor: 'var(--np-accent)' } : undefined}
              onClick={() => setDivision(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="np-search" style={{ minWidth: 280 }}>
          <Search size={16} />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search order, customer, SKU or equipment…" />
        </div>
      </div>

      {error && <div className="np-notice np-error"><AlertTriangle size={17} /><span>{error}</span></div>}
      {loading && (
        <div className="np-skel-wrap" role="status" aria-label="Loading SS and Clean Room pipeline">
          <span className="sr-only">Loading SS & Clean Room pipeline…</span>
          <div className="np-skel np-skel-panel" />
          <div className="np-skel np-skel-panel" />
        </div>
      )}

      {/* Active Sales Order Tracker across all 7 Departments */}
      {!loading && (
        <section className="np-panel">
          <div className="np-head-small">
            <div>
              <h2>Sales orders · 7-department tracker</h2>
              <p>{orders.length} active order{orders.length === 1 ? '' : 's'} tracked across Sales, BOM, Production, Quality, Documents, Dispatch, and Accounts.</p>
            </div>
            <div className="np-row" style={{ gap: 8 }}>
              <Link to="/sop" className="np-btn np-btn-primary np-btn-sm">SOP &amp; Supervisor Tracker <ArrowUpRight size={13} /></Link>
              <Link to="/o2c" className="np-btn np-btn-secondary np-btn-sm">SO Control Tower <ArrowUpRight size={13} /></Link>
              <Link to="/workflow" className="np-btn np-btn-secondary np-btn-sm">Plant Flow Queue <ArrowUpRight size={13} /></Link>
            </div>
          </div>

          {orders.length > 0 ? (
            <div className="np-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Sales Order / Customer</th>
                    <th>Division</th>
                    <th>Order Value</th>
                    <th>Sales</th>
                    <th>BOM</th>
                    <th>Production</th>
                    <th>Quality</th>
                    <th>Documents</th>
                    <th>Dispatch</th>
                    <th>Accounts</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map(o => (
                    <tr key={o._id}>
                      <td>
                        <div className="np-row" style={{ gap: 8, alignItems: 'center' }}>
                          <Link to={`/sales/orders/${o._id}`} style={{ fontWeight: 650, color: 'var(--np-accent)', textDecoration: 'none' }}>
                            {o.number}
                          </Link>
                          <Link to={`/sop/release?order=${o._id}`} className="np-chip" style={{ textDecoration: 'none', padding: '2px 8px', fontSize: 11 }}>
                            Stage Trail
                          </Link>
                        </div>
                        <p style={{ margin: '2px 0' }}>{o.customerName}{o.customerPoNumber ? ` · PO ${o.customerPoNumber}` : ''}</p>
                        <small>{o.lineSummary || `${o.lineCount} line(s)`}</small>
                      </td>
                      <td>
                        <span className={'np-status ' + (o.division === 'CLEAN_ROOM' ? 'np-approved' : o.division === 'SS' ? 'np-in_house' : 'np-pending')}>
                          {o.division === 'CLEAN_ROOM' ? 'Clean Room' : o.division === 'SS' ? 'SS' : o.division === 'BOTH' ? 'SS + Clean Room' : 'Equipment'}
                        </span>
                      </td>
                      <td><strong>{inr.format(o.grandTotal || 0)}</strong></td>
                      <td><StageBadge stage={o.stages?.sales} /></td>
                      <td><StageBadge stage={o.stages?.bom} /></td>
                      <td><StageBadge stage={o.stages?.production} /></td>
                      <td><StageBadge stage={o.stages?.quality} /></td>
                      <td><StageBadge stage={o.stages?.documents} /></td>
                      <td><StageBadge stage={o.stages?.dispatch} /></td>
                      <td><StageBadge stage={o.stages?.accounts} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="np-empty">
              <Factory size={32} />
              <h3>No SS or Clean Room sales orders yet</h3>
              <p>Add your SS / Clean Room equipment to the National catalogue, then punch a Sales Order to automatically drive BOM, Production, QC, Dispatch, and Accounts.</p>
            </div>
          )}
        </section>
      )}

      {/* Ready-to-Quote SS & Clean Room Catalogue */}
      {!loading && (
        <section className="np-panel">
          <div className="np-head-small">
            <div>
              <h2>SS & Clean Room product catalogue</h2>
              <p>Active National manufactured items routed automatically to the SS and Clean Room shopfloors.</p>
            </div>
            <div className="np-row" style={{ gap: 8 }}>
              <Link to="/sales/products" className="np-btn np-btn-secondary np-btn-sm">Full product master <ArrowUpRight size={13} /></Link>
              <Link to="/production/boms" className="np-btn np-btn-secondary np-btn-sm"><Layers size={13} /> BOM register</Link>
              <Link to="/quality" className="np-btn np-btn-secondary np-btn-sm"><ShieldCheck size={13} /> QC desk</Link>
              <Link to="/dispatch" className="np-btn np-btn-secondary np-btn-sm"><Truck size={13} /> Dispatch</Link>
              <Link to="/accounts/profitability" className="np-btn np-btn-secondary np-btn-sm"><Receipt size={13} /> Profitability</Link>
            </div>
          </div>

          {catalogue.length > 0 ? (
            <div className="np-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Equipment / SKU</th>
                    <th>Division</th>
                    <th>HSN / SAC</th>
                    <th>Unit</th>
                    <th>Standard Price</th>
                    <th>BOM Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {catalogue.map(item => (
                    <tr key={item._id}>
                      <td>
                        <strong>{item.name}</strong>
                        <small className="tp-row-no">{item.sku}</small>
                      </td>
                      <td>
                        <span className={'np-status ' + (item.division === 'CLEAN_ROOM' ? 'np-approved' : 'np-in_house')}>
                          {item.division === 'CLEAN_ROOM' ? 'Clean Room' : 'SS'}
                        </span>
                      </td>
                      <td>{item.hsnSac || '—'}</td>
                      <td>{item.uom}</td>
                      <td>{item.sellingPrice ? inr.format(item.sellingPrice) : 'Quote on order'}</td>
                      <td>
                        <span className={'np-status ' + (item.hasBom ? 'np-approved' : 'np-pending')}>
                          {item.hasBom ? 'BOM Active' : 'Create BOM'}
                        </span>
                      </td>
                      <td>
                        <div className="np-row" style={{ gap: 6, justifyContent: 'flex-start' }}>
                          <Link to={`/masters/products/${item._id}`} className="np-btn np-btn-secondary np-btn-sm">Specs</Link>
                          <Link to="/production/boms" className="np-btn np-btn-secondary np-btn-sm">BOM</Link>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="np-empty" style={{ padding: 24 }}>
              <p>No SS or Clean Room products registered yet. Click <strong>Add SS / Clean Room equipment</strong> above to create one in seconds using industry templates.</p>
            </div>
          )}
        </section>
      )}

      {/* Quick-Add SS / Clean Room Equipment Modal */}
      {modalOpen && (
        <div className="np-modal-backdrop" role="dialog" aria-modal="true" aria-label="Add SS or Clean Room equipment">
          <div className="np-modal">
            <div className="np-head-small">
              <div>
                <div className="np-kicker">National Product Catalogue</div>
                <h2>Add SS / Clean Room equipment</h2>
              </div>
              <button type="button" className="np-btn np-btn-secondary np-btn-sm" onClick={() => setModalOpen(false)} aria-label="Close">
                <X size={15} />
              </button>
            </div>

            <div>
              <small style={{ color: 'var(--np-muted)', display: 'block', marginBottom: 8 }}>Quick-fill industry templates:</small>
              <div className="np-chip-row">
                {PRESETS.map(p => (
                  <button key={p.label} type="button" className="np-chip" onClick={() => applyPreset(p)}>
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {saveError && <div className="np-notice np-error"><AlertTriangle size={16} /><span>{saveError}</span></div>}

            <form onSubmit={handleCreateProduct}>
              <div className="np-fields">
                <label className="np-field">
                  <span>Division / Shopfloor *</span>
                  <select value={form.division} onChange={e => setForm(f => ({ ...f, division: e.target.value, hsnSac: e.target.value === 'CLEAN_ROOM' ? '84213920' : '73269099' }))}>
                    <option value="CLEAN_ROOM">Clean Room Equipment</option>
                    <option value="SS">Stainless Steel (SS) Equipment</option>
                  </select>
                </label>
                <label className="np-field">
                  <span>Equipment Name *</span>
                  <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Dynamic Pass Box SS 304" required />
                </label>
              </div>
              <div className="np-fields">
                <label className="np-field">
                  <span>SKU (blank = auto-generate NILS SKU)</span>
                  <input value={form.sku} onChange={e => setForm(f => ({ ...f, sku: e.target.value }))} placeholder="Optional custom SKU" />
                </label>
                <label className="np-field">
                  <span>HSN / SAC</span>
                  <input value={form.hsnSac} onChange={e => setForm(f => ({ ...f, hsnSac: e.target.value }))} />
                </label>
                <label className="np-field">
                  <span>Unit (UOM)</span>
                  <input value={form.uom} onChange={e => setForm(f => ({ ...f, uom: e.target.value }))} />
                </label>
              </div>
              <div className="np-fields">
                <label className="np-field">
                  <span>Standard Selling Price (INR)</span>
                  <input type="number" min="0" step="0.01" value={form.sellingPrice} onChange={e => setForm(f => ({ ...f, sellingPrice: e.target.value }))} placeholder="0.00" />
                </label>
                <label className="np-field">
                  <span>GST %</span>
                  <input type="number" min="0" max="28" step="0.5" value={form.gstRate} onChange={e => setForm(f => ({ ...f, gstRate: e.target.value }))} />
                </label>
                <label className="np-field">
                  <span>MOC / Grade</span>
                  <input value={form.materialGrade} onChange={e => setForm(f => ({ ...f, materialGrade: e.target.value }))} placeholder="SS 304 / SS 316L" />
                </label>
              </div>
              <div className="np-fields">
                <label className="np-field">
                  <span>Dimensions</span>
                  <input value={form.dimensions} onChange={e => setForm(f => ({ ...f, dimensions: e.target.value }))} placeholder="e.g. 1200 x 600 x 600 mm" />
                </label>
                <label className="np-field">
                  <span>Cleanroom Class / Standard</span>
                  <input value={form.cleanClass} onChange={e => setForm(f => ({ ...f, cleanClass: e.target.value }))} placeholder="e.g. ISO Class 5 / GMP" />
                </label>
              </div>
              <label className="np-field">
                <span>Technical specifications (printed on quotations & orders)</span>
                <textarea rows={3} value={form.specifications} onChange={e => setForm(f => ({ ...f, specifications: e.target.value }))} placeholder="Blower rating, HEPA H14 filter, UV light, magnehelic gauge, interlock details…" />
              </label>
              <div className="np-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="np-btn np-btn-secondary" onClick={() => setModalOpen(false)}>Cancel</button>
                <button type="submit" className="np-btn np-btn-primary" disabled={saving || !form.name.trim()}>
                  <CheckCircle2 size={15} /> {saving ? 'Creating…' : 'Activate equipment in catalogue'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
