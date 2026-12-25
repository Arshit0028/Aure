import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ClipboardCheck, CheckCircle2, AlertTriangle, Clock, ShieldCheck,
  Truck, FileText, ShoppingCart, Factory, Users, Search, ArrowUpRight,
  Recycle, HardHat, Wrench, Check, RotateCcw, Plus, Sparkles,
} from 'lucide-react';
import { get, post, put } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const errMsg = e => e?.response?.data?.error?.message || e?.message || 'Unable to update National SOP.';
const fmtDate = v => (v ? String(v).slice(0, 10) : '—');
const fmtDateTime = v => {
  if (!v) return '';
  try {
    return new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return String(v).slice(0, 16);
  }
};

const QC_STAKEHOLDERS = [
  { key: 'marketing', label: 'Marketing Team', hint: 'Commercial specs & customer commitment' },
  { key: 'designer', label: 'Designer', hint: 'Drawing & BOM dimensional compliance' },
  { key: 'customer', label: 'Customer', hint: 'Client / TPI inspection acceptance' },
  { key: 'supervisor', label: 'Supervisor', hint: 'Shopfloor fabrication & finishing sign-off' },
];

const TRACK_LABELS = {
  SS_FURNITURE: 'SS Furniture',
  CLEAN_ROOM: 'Clean Room Equipment',
  MS_FURNITURE: 'MS Furniture',
  MS_PANEL: 'MS Panel',
};

const todayIso = () => new Date().toISOString().slice(0, 10);

export default function NationalSopDesk() {
  const { user, can } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedId = searchParams.get('order') || '';
  const rawTab = searchParams.get('tab');
  const tab = rawTab === 'prod' || rawTab === 'supervisor' ? rawTab : 'pre';

  const setTab = useCallback(
    nextTab => {
      setSearchParams(prev => {
        const next = new URLSearchParams(prev);
        if (nextTab === 'pre') next.delete('tab');
        else next.set('tab', nextTab);
        return next;
      }, { replace: true });
    },
    [setSearchParams],
  );

  const selectOrder = useCallback(
    orderId => {
      setSearchParams(prev => {
        const next = new URLSearchParams(prev);
        next.set('order', orderId);
        return next;
      });
    },
    [setSearchParams],
  );

  const canEdit = useMemo(
    () =>
      [
        'projects.update', 'projects.approve', 'production.update', 'production.create',
        'sales.update', 'accounts.update', 'inventory.update', 'quality.update', 'dispatch.update',
      ].some(k => can(k)),
    [can],
  );

  const [overview, setOverview] = useState(null);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState('');
  const [q, setQ] = useState('');
  const [filterMode, setFilterMode] = useState('ALL');

  const [detail, setDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [savingKey, setSavingKey] = useState('');
  const [toastMsg, setToastMsg] = useState('');

  // Local editable drafts for the selected order
  const [refDrafts, setRefDrafts] = useState({});
  const [followUpNote, setFollowUpNote] = useState('');
  const [qcDrafts, setQcDrafts] = useState({});
  const [packingNo, setPackingNo] = useState('');
  const [packageCount, setPackageCount] = useState('');
  const [wastageForm, setWastageForm] = useState({
    material: '',
    sheetGrade: 'SS 304',
    wasteQty: '',
    uom: 'KG',
    storeReceiptNo: '',
    remarks: '',
  });
  const [dprForm, setDprForm] = useState({
    date: todayIso(),
    supervisorName: '',
    assignedTeam: '',
    stageSummary: '',
    materialUsed: '',
    wastageRecorded: '',
    correctiveAction: '',
    safetyChecks: { gloves: true, helmet: true, shoes: true, safePractices: true },
  });

  const flash = msg => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(prev => (prev === msg ? '' : prev)), 3600);
  };

  const loadOverview = useCallback(async () => {
    setLoadingList(true);
    setListError('');
    try {
      const res = await get('/projects/sops', {}, { silent: true });
      setOverview(res.data);
      const firstId = res.data?.rows?.[0]?.salesOrderId || '';
      if (!selectedId && firstId) {
        setSearchParams(prev => {
          const next = new URLSearchParams(prev);
          next.set('order', firstId);
          return next;
        }, { replace: true });
      }
    } catch (e) {
      setListError(errMsg(e));
    } finally {
      setLoadingList(false);
    }
  }, [selectedId, setSearchParams]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const hydrateDrafts = useCallback(
    payload => {
      const sop = payload?.sop;
      if (!sop) return;
      const refs = {};
      for (const s of sop.preSteps || []) refs[s.code] = s.referenceNo || '';
      setRefDrafts(refs);
      setFollowUpNote(sop.purchaseFollowUpNote || '');
      const qcState = {};
      for (const st of QC_STAKEHOLDERS) {
        const cur = sop.qcSignoffs?.[st.key] || {};
        qcState[st.key] = {
          signedByName: cur.signedByName || (st.key === 'customer' ? '' : user?.name || ''),
          remarks: cur.remarks || '',
        };
      }
      setQcDrafts(qcState);
      setPackingNo(sop.dispatchGate?.packingListNo || '');
      setPackageCount(sop.dispatchGate?.packageCount ? String(sop.dispatchGate.packageCount) : '');
      setDprForm(prev => ({
        ...prev,
        supervisorName: sop.supervisorName || user?.name || prev.supervisorName || '',
      }));
    },
    [user?.name],
  );

  const loadDetail = useCallback(
    async orderId => {
      if (!orderId) {
        setDetail(null);
        return;
      }
      setLoadingDetail(true);
      setDetailError('');
      try {
        const res = await get(`/projects/sops/${orderId}`, {}, { silent: true });
        setDetail(res.data);
        hydrateDrafts(res.data);
      } catch (e) {
        setDetailError(errMsg(e));
      } finally {
        setLoadingDetail(false);
      }
    },
    [hydrateDrafts],
  );

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const syncAfterSave = (updatedSop, updatedMetrics, message) => {
    setDetail(prev => (prev ? { ...prev, sop: updatedSop, metrics: updatedMetrics } : prev));
    hydrateDrafts({ sop: updatedSop });
    // Refresh overview counters quietly so KPI strip and order list stay 100% live
    get('/projects/sops', {}, { silent: true })
      .then(res => setOverview(res.data))
      .catch(() => {});
    if (message) flash(message);
  };

  const patchSop = async (payload, key, message) => {
    if (!selectedId || !canEdit) return;
    setSavingKey(key);
    setDetailError('');
    try {
      const res = await put(`/projects/sops/${selectedId}`, payload, { silent: true });
      syncAfterSave(res.data.sop, res.data.metrics, message);
    } catch (e) {
      setDetailError(errMsg(e));
    } finally {
      setSavingKey('');
    }
  };

  const submitWastage = async e => {
    e.preventDefault();
    if (!selectedId || !canEdit) return;
    setSavingKey('wastage');
    setDetailError('');
    try {
      const res = await post(`/projects/sops/${selectedId}/wastage`, wastageForm, { silent: true });
      syncAfterSave(res.data.sop, res.data.metrics, 'Sheet waste return receipt logged & Store notified.');
      setWastageForm({ material: '', sheetGrade: 'SS 304', wasteQty: '', uom: 'KG', storeReceiptNo: '', remarks: '' });
    } catch (err) {
      setDetailError(errMsg(err));
    } finally {
      setSavingKey('');
    }
  };

  const submitDpr = async e => {
    e.preventDefault();
    if (!selectedId || !canEdit) return;
    setSavingKey('dpr');
    setDetailError('');
    try {
      const res = await post(`/projects/sops/${selectedId}/dpr`, dprForm, { silent: true });
      syncAfterSave(res.data.sop, res.data.metrics, 'Daily Production Report (DPR) & Safety PPE logged.');
      setDprForm(prev => ({
        ...prev,
        date: todayIso(),
        stageSummary: '',
        materialUsed: '',
        wastageRecorded: '',
        correctiveAction: '',
      }));
    } catch (err) {
      setDetailError(errMsg(err));
    } finally {
      setSavingKey('');
    }
  };

  const rows = useMemo(() => {
    const all = overview?.rows || [];
    const term = q.trim().toLowerCase();
    return all.filter(r => {
      if (filterMode === 'OVERDUE' && !r.metrics?.followUpOverdue) return false;
      if (filterMode === 'QC_PENDING' && r.metrics?.qcAllSigned) return false;
      if (filterMode === 'DISPATCH_READY' && !r.metrics?.dispatchReady) return false;
      if (!term) return true;
      return `${r.number} ${r.customerName} ${r.customerPoNumber} ${r.supervisorName} ${r.lineSummary} ${TRACK_LABELS[r.productTrack] || ''}`
        .toLowerCase()
        .includes(term);
    });
  }, [overview?.rows, q, filterMode]);

  const kpis = overview?.kpis || {};
  const catalogs = detail?.catalogs || overview?.catalogs || {};
  const sop = detail?.sop;
  const metrics = detail?.metrics;
  const order = detail?.order;
  const trackInfo = (catalogs.productTracks || []).find(t => t.key === sop?.productTrack) || catalogs.productTracks?.[0];
  const preStepMap = useMemo(() => new Map((sop?.preSteps || []).map(s => [s.code, s])), [sop?.preSteps]);
  const prodStepMap = useMemo(() => new Map((sop?.prodSteps || []).map(s => [s.code, s])), [sop?.prodSteps]);

  return (
    <>
      <div className="np-head">
        <div>
          <div className="np-kicker">National Group of Companies · Official Manufacturing SOP</div>
          <h1>SOP &amp; Supervisor Control Center</h1>
          <p>
            16-step Production &amp; Material Flow, 12-step Shopfloor Fabrication, 3-day Purchase Follow-Up SLA,
            4-Stakeholder QC Accountability, and Supervisor Daily Production Reports.
          </p>
        </div>
        <div className="np-row">
          {can('sales.create') && (
            <Link to="/sales/orders/new" className="np-btn np-btn-primary">
              <ShoppingCart size={15} /> Punch New SO
            </Link>
          )}
          <Link to="/sales/proforma" className="np-btn np-btn-secondary">
            <FileText size={15} /> Proforma Invoices (PI)
          </Link>
          <Link to="/production/work-orders" className="np-btn np-btn-secondary">
            <Factory size={15} /> Daily Work Desk
          </Link>
        </div>
      </div>

      {/* 6-Card Executive KPI Strip */}
      <div className="np-kpi-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(168px, 1fr))' }}>
        <div className="np-kpi-card">
          <div className="np-kpi-label"><ClipboardCheck size={14} /> Active Orders</div>
          <div className="np-kpi-value">{kpis.totalOrders ?? 0}</div>
          <div className="np-kpi-sub">Tracked under NILS SOP</div>
        </div>
        <div className="np-kpi-card">
          <div className="np-kpi-label"><Clock size={14} /> Pre-Prod Pending</div>
          <div className="np-kpi-value">{kpis.preProductionPending ?? 0}</div>
          <div className="np-kpi-sub">PI, advance, BOM &amp; store</div>
        </div>
        <div className="np-kpi-card">
          <div className="np-kpi-label"><Wrench size={14} /> In Fabrication</div>
          <div className="np-kpi-value">{kpis.inFabrication ?? 0}</div>
          <div className="np-kpi-sub">Cutting to packing floor</div>
        </div>
        <div className="np-kpi-card" style={kpis.overduePurchaseFollowUp > 0 ? { borderColor: '#f59e0b', background: '#fffbeb' } : undefined}>
          <div className="np-kpi-label"><AlertTriangle size={14} /> 3-Day Purchase SLA</div>
          <div className="np-kpi-value" style={kpis.overduePurchaseFollowUp > 0 ? { color: '#b45309' } : undefined}>
            {kpis.overduePurchaseFollowUp ?? 0}
          </div>
          <div className="np-kpi-sub">{kpis.overduePurchaseFollowUp > 0 ? 'Overdue follow-ups' : 'All follow-ups on time'}</div>
        </div>
        <div className="np-kpi-card">
          <div className="np-kpi-label"><ShieldCheck size={14} /> 4-Way QC Pending</div>
          <div className="np-kpi-value">{kpis.qcSignoffPending ?? 0}</div>
          <div className="np-kpi-sub">Marketing · Design · Client · Sup</div>
        </div>
        <div className="np-kpi-card" style={kpis.dispatchReady > 0 ? { borderColor: '#10b981', background: '#ecfdf5' } : undefined}>
          <div className="np-kpi-label"><Truck size={14} /> Dispatch Ready</div>
          <div className="np-kpi-value" style={kpis.dispatchReady > 0 ? { color: '#047857' } : undefined}>
            {kpis.dispatchReady ?? 0}
          </div>
          <div className="np-kpi-sub">Payments + 4-Way QC cleared</div>
        </div>
      </div>

      {listError && <div className="np-notice np-error"><AlertTriangle size={17} /><span>{listError}</span></div>}
      {toastMsg && (
        <div className="np-notice" style={{ borderColor: '#10b981', background: '#ecfdf5', color: '#065f46' }}>
          <CheckCircle2 size={17} />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Order Queue & Selector */}
      <section className="np-panel">
        <div className="np-head-small">
          <div>
            <h2>National Sales Orders · SOP Tracker</h2>
            <p>Select any order below to execute its 16-step Material Flow, 12-step Fabrication, 4-Way QC, and Supervisor DPR.</p>
          </div>
          <div className="np-row" style={{ gap: 8 }}>
            <div className="np-search" style={{ minWidth: 240 }}>
              <Search size={15} />
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search SO, customer, supervisor…" />
            </div>
          </div>
        </div>

        <div className="np-row" style={{ gap: 8, marginBottom: 14 }}>
          {[
            ['ALL', `All (${overview?.rows?.length || 0})`],
            ['OVERDUE', `3-Day SLA Overdue (${kpis.overduePurchaseFollowUp || 0})`],
            ['QC_PENDING', `4-Way QC Pending (${kpis.qcSignoffPending || 0})`],
            ['DISPATCH_READY', `Dispatch Ready (${kpis.dispatchReady || 0})`],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="np-chip"
              style={filterMode === key ? { background: 'var(--np-accent)', color: '#fff', borderColor: 'var(--np-accent)' } : undefined}
              onClick={() => setFilterMode(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {loadingList ? (
          <p role="status">Loading National SOP orders…</p>
        ) : rows.length > 0 ? (
          <div className="np-table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Sales Order / Customer</th>
                  <th>Product Track</th>
                  <th>Supervisor</th>
                  <th>Pre-Prod (16)</th>
                  <th>Material / 3-Day SLA</th>
                  <th>Shopfloor (12)</th>
                  <th>4-Way QC</th>
                  <th>Dispatch Gate</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => {
                  const active = r.salesOrderId === selectedId;
                  const m = r.metrics || {};
                  return (
                    <tr
                      key={r.salesOrderId}
                      className={active ? 'np-sop-row-active' : 'np-sop-row'}
                      onClick={() => selectOrder(r.salesOrderId)}
                      style={{ cursor: 'pointer' }}
                    >
                      <td>
                        <strong style={{ color: 'var(--np-accent)' }}>{r.number}</strong>
                        <p style={{ margin: '2px 0' }}>{r.customerName}{r.customerPoNumber ? ` · PO ${r.customerPoNumber}` : ''}</p>
                        <small>{inr.format(r.grandTotal || 0)}{r.latestProforma ? ` · PI ${r.latestProforma}` : ''}</small>
                      </td>
                      <td>
                        <span className="np-status np-in_house">{TRACK_LABELS[r.productTrack] || r.productTrack}</span>
                      </td>
                      <td>{r.supervisorName || <span style={{ opacity: 0.6 }}>Unassigned</span>}</td>
                      <td>
                        <strong>{m.preDone ?? 0}/{m.preTotal ?? 16}</strong>
                        <small style={{ display: 'block' }}>{m.prePct ?? 0}%</small>
                      </td>
                      <td>
                        {r.materialAvailability === 'AVAILABLE' ? (
                          <span className="np-status np-approved">Available · Store Issue</span>
                        ) : r.materialAvailability === 'SHORTAGE' ? (
                          m.followUpOverdue ? (
                            <span className="np-status np-error">SLA Overdue ({Math.abs(m.followUpDaysLeft || 0)}d)</span>
                          ) : m.followUpOpen ? (
                            <span className="np-status np-pending">Shortage · {m.followUpDaysLeft}d left</span>
                          ) : (
                            <span className="np-status np-approved">Shortage · Follow-up Done</span>
                          )
                        ) : (
                          <span className="np-status">Unchecked</span>
                        )}
                      </td>
                      <td>
                        <strong>{m.prodDone ?? 0}/{m.prodTotal ?? 12}</strong>
                        <small style={{ display: 'block' }}>{m.prodPct ?? 0}%</small>
                      </td>
                      <td>
                        <span className={'np-status ' + (m.qcAllSigned ? 'np-approved' : 'np-pending')}>
                          {m.qcCount ?? 0}/4 signed
                        </span>
                      </td>
                      <td>
                        {m.dispatchReady ? (
                          <span className="np-status np-approved">DISPATCH READY</span>
                        ) : (
                          <span className="np-status">Pending gate</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="np-empty">
            <ClipboardCheck size={30} />
            <h3>No matching Sales Orders</h3>
            <p>Punch a Sales Order for SS Furniture, Clean Room Equipment, MS Furniture, or MS Panel to launch the official 16+12 SOP tracker.</p>
            {can('sales.create') && (
              <Link to="/sales/orders/new" className="np-btn np-btn-primary">
                <Plus size={15} /> Punch Sales Order
              </Link>
            )}
          </div>
        )}
      </section>

      {/* Selected Order Detailed SOP Control Workspace */}
      {selectedId && (
        <section className="np-panel">
          {detailError && <div className="np-notice np-error" style={{ marginBottom: 14 }}><AlertTriangle size={17} /><span>{detailError}</span></div>}
          {loadingDetail || !sop ? (
            <p role="status">Loading order SOP &amp; supervisor log…</p>
          ) : (
            <>
              {/* Selected Order Header Strip */}
              <div className="np-sop-banner">
                <div>
                  <div className="np-row" style={{ gap: 8, alignItems: 'center' }}>
                    <Link to={`/sales/orders/${order._id}`} style={{ fontSize: 20, fontWeight: 700, color: 'var(--np-accent)', textDecoration: 'none' }}>
                      {order.number}
                    </Link>
                    <span className="np-status np-in_house">{TRACK_LABELS[sop.productTrack] || sop.productTrack}</span>
                    {metrics?.dispatchReady && (
                      <span className="np-status np-approved"><Truck size={12} /> DISPATCH READY</span>
                    )}
                  </div>
                  <p style={{ margin: '4px 0 0', opacity: 0.85 }}>
                    {order.customer?.name || sop.customerName}
                    {order.customerPoNumber ? ` · Customer PO: ${order.customerPoNumber}` : ''}
                    {` · Value: ${inr.format(order.grandTotal || 0)}`}
                    {order.promisedDate ? ` · Promised: ${fmtDate(order.promisedDate)}` : ''}
                  </p>
                  <div className="np-row" style={{ gap: 8, marginTop: 10 }}>
                    {(detail.links?.proformas || []).map(pi => (
                      <Link key={pi._id} to={`/sales/proforma/${pi._id}`} className="np-chip" style={{ textDecoration: 'none' }}>
                        PI {pi.number} ({pi.status}) <ArrowUpRight size={12} />
                      </Link>
                    ))}
                    {can('sales.create') && (
                      <Link to="/sales/proforma/new" className="np-chip" style={{ textDecoration: 'none', borderColor: 'var(--np-accent)', color: 'var(--np-accent)' }}>
                        + Create Proforma Invoice (PI)
                      </Link>
                    )}
                    <Link to="/sales/receipts" className="np-chip" style={{ textDecoration: 'none' }}>
                      Record Advance / PI Receipt <ArrowUpRight size={12} />
                    </Link>
                    {(detail.links?.workOrders || []).map(wo => (
                      <Link key={wo._id} to={`/production/work-orders/${wo._id}`} className="np-chip" style={{ textDecoration: 'none' }}>
                        WO {wo.number} <ArrowUpRight size={12} />
                      </Link>
                    ))}
                  </div>
                </div>

                {/* Product Track + Supervisor Controls */}
                <div className="np-sop-controls">
                  <label className="np-sop-field">
                    <span>Product Track</span>
                    <select
                      value={sop.productTrack}
                      disabled={!canEdit || savingKey === 'track'}
                      onChange={e => patchSop({ productTrack: e.target.value }, 'track', 'Product track updated.')}
                    >
                      {(catalogs.productTracks || []).map(t => (
                        <option key={t.key} value={t.key}>{t.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="np-sop-field">
                    <span>Assigned Supervisor</span>
                    <select
                      value={sop.supervisor ? String(sop.supervisor) : ''}
                      disabled={!canEdit || savingKey === 'supervisor'}
                      onChange={e => {
                        const val = e.target.value;
                        const found = (detail.supervisors || []).find(u => String(u._id) === val);
                        patchSop(
                          { supervisor: val || null, supervisorName: found?.name || '' },
                          'supervisor',
                          found ? `Assigned supervisor ${found.name}.` : 'Cleared supervisor assignment.',
                        );
                      }}
                    >
                      <option value="">Select supervisor…</option>
                      {(detail.supervisors || []).map(u => (
                        <option key={u._id} value={u._id}>{u.name}</option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              {/* Apple-style Segmented Tabs */}
              <div className="np-sop-tabs" role="tablist" aria-label="National SOP stages">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'pre'}
                  className={'np-sop-tab' + (tab === 'pre' ? ' is-active' : '')}
                  onClick={() => setTab('pre')}
                >
                  <ClipboardCheck size={15} />
                  <span>1. Production &amp; Material Flow</span>
                  <span className="np-sop-pill">{metrics?.preDone ?? 0}/{metrics?.preTotal ?? 16}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'prod'}
                  className={'np-sop-tab' + (tab === 'prod' ? ' is-active' : '')}
                  onClick={() => setTab('prod')}
                >
                  <Factory size={15} />
                  <span>2. Fabrication, Waste &amp; 4-Way QC</span>
                  <span className="np-sop-pill">{metrics?.prodDone ?? 0}/12 · QC {metrics?.qcCount ?? 0}/4</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'supervisor'}
                  className={'np-sop-tab' + (tab === 'supervisor' ? ' is-active' : '')}
                  onClick={() => setTab('supervisor')}
                >
                  <HardHat size={15} />
                  <span>3. Supervisor DPR, PPE &amp; Duties</span>
                  <span className="np-sop-pill">{metrics?.dprCount ?? 0} DPR</span>
                </button>
              </div>

              {/* TAB 1: 16-STEP PRODUCTION & MATERIAL PROCESS FLOW */}
              {tab === 'pre' && (
                <div className="np-sop-section">
                  {/* Material Availability Decision + 3-Day Purchase Follow-Up SLA Card */}
                  <div className="np-sop-branch-card">
                    <div className="np-head-small" style={{ marginBottom: 10 }}>
                      <div>
                        <h3 style={{ margin: 0 }}>Step 11–16 Material Availability Decision &amp; 3-Day Purchase Follow-Up SLA</h3>
                        <p style={{ margin: '4px 0 0' }}>
                          Supervisor checks BOM stock in Store. If available, issue directly (Doc + Sign). If short, raise Indent &amp; Requisition and track Purchase follow-up within 3 days.
                        </p>
                      </div>
                      <div className="np-row" style={{ gap: 8 }}>
                        <button
                          type="button"
                          className={'np-btn np-btn-sm ' + (sop.materialAvailability === 'AVAILABLE' ? 'np-btn-primary' : 'np-btn-secondary')}
                          disabled={!canEdit || savingKey === 'avail'}
                          onClick={() => patchSop({ materialAvailability: 'AVAILABLE' }, 'avail', 'Marked Material Available — Store can issue directly (Step 12).')}
                        >
                          <Check size={14} /> IF YES: Available in Store
                        </button>
                        <button
                          type="button"
                          className={'np-btn np-btn-sm ' + (sop.materialAvailability === 'SHORTAGE' ? 'np-btn-primary' : 'np-btn-secondary')}
                          style={sop.materialAvailability === 'SHORTAGE' ? { background: '#d97706', borderColor: '#d97706' } : undefined}
                          disabled={!canEdit || savingKey === 'avail'}
                          onClick={() => patchSop({ materialAvailability: 'SHORTAGE' }, 'avail', 'Flagged Material Shortage — 3-Day Purchase Follow-Up SLA started & Purchase notified.')}
                        >
                          <AlertTriangle size={14} /> IF NO: Material Shortage (3-Day SLA)
                        </button>
                      </div>
                    </div>

                    {sop.materialAvailability === 'SHORTAGE' && (
                      <div className="np-sop-sla-box" data-overdue={metrics?.followUpOverdue ? 'true' : 'false'}>
                        <div className="np-row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                          <div>
                            <strong>
                              {sop.purchaseFollowUpCompletedAt
                                ? `3-Day Purchase Follow-Up Completed on ${fmtDate(sop.purchaseFollowUpCompletedAt)}`
                                : metrics?.followUpOverdue
                                  ? `OVERDUE: Purchase 3-Day Follow-Up missed deadline (${fmtDate(sop.purchaseFollowUpDueAt)})`
                                  : `Purchase 3-Day Follow-Up Due: ${fmtDate(sop.purchaseFollowUpDueAt)} (${metrics?.followUpDaysLeft ?? 3} day(s) remaining)`}
                            </strong>
                            <p style={{ margin: '2px 0 0', fontSize: 12 }}>
                              Monitored jointly by Store Department &amp; Production Team (Indent raised {fmtDate(sop.indentRaisedAt)}).
                            </p>
                          </div>
                          {!sop.purchaseFollowUpCompletedAt && canEdit && (
                            <button
                              type="button"
                              className="np-btn np-btn-primary np-btn-sm"
                              disabled={savingKey === 'sla'}
                              onClick={() => patchSop({ markPurchaseFollowUpDone: true, purchaseFollowUpNote: followUpNote }, 'sla', '3-Day Purchase Follow-Up marked completed.')}
                            >
                              <CheckCircle2 size={14} /> Mark 3-Day Follow-Up Done
                            </button>
                          )}
                        </div>
                        <div className="np-row" style={{ gap: 8, marginTop: 10 }}>
                          <input
                            type="text"
                            value={followUpNote}
                            onChange={e => setFollowUpNote(e.target.value)}
                            placeholder="Vendor ETA, PO number, or Purchase follow-up update…"
                            style={{ flex: 1 }}
                            disabled={!canEdit}
                          />
                          {canEdit && (
                            <button
                              type="button"
                              className="np-btn np-btn-secondary np-btn-sm"
                              disabled={savingKey === 'sla-note'}
                              onClick={() => patchSop({ purchaseFollowUpNote: followUpNote }, 'sla-note', 'Saved Purchase follow-up note.')}
                            >
                              Save Note
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 16 Pre-Production Steps */}
                  <div className="np-sop-steps-list">
                    {(catalogs.preSteps || []).map(meta => {
                      const state = preStepMap.get(meta.code) || { code: meta.code, done: false };
                      const skipped = sop.materialAvailability === 'AVAILABLE' && ['P13', 'P14', 'P15', 'P16'].includes(meta.code);
                      const busy = savingKey === meta.code;
                      return (
                        <div
                          key={meta.code}
                          className={
                            'np-sop-step-row' +
                            (state.done ? ' is-done' : '') +
                            (skipped ? ' is-skipped' : '')
                          }
                        >
                          <div className="np-sop-step-num">{meta.num}</div>
                          <div className="np-sop-step-body">
                            <div className="np-row" style={{ gap: 8, alignItems: 'center' }}>
                              <strong>{meta.title}</strong>
                              <span className="np-sop-owner">{meta.owner}</span>
                              {skipped && <span className="np-status">Skipped (Material Available)</span>}
                              {state.done && (
                                <span className="np-status np-approved">
                                  Signed by {state.signedByName || 'User'}{state.signedAt ? ` · ${fmtDateTime(state.signedAt)}` : ''}
                                </span>
                              )}
                            </div>
                            <p style={{ margin: '3px 0 0', fontSize: 12.5, opacity: 0.78 }}>{meta.desc}</p>
                          </div>
                          <div className="np-sop-step-actions">
                            <input
                              type="text"
                              className="np-sop-ref-input"
                              value={refDrafts[meta.code] ?? ''}
                              onChange={e => setRefDrafts(prev => ({ ...prev, [meta.code]: e.target.value }))}
                              placeholder="Doc / PI / Slip ref"
                              disabled={!canEdit || skipped}
                            />
                            <Link to={meta.link} className="np-btn np-btn-secondary np-btn-sm" title={`Open ${meta.owner} screen`}>
                              Open <ArrowUpRight size={12} />
                            </Link>
                            {canEdit && !skipped && (
                              <button
                                type="button"
                                className={'np-btn np-btn-sm ' + (state.done ? 'np-btn-secondary' : 'np-btn-primary')}
                                disabled={busy}
                                onClick={() =>
                                  patchSop(
                                    { preStep: { code: meta.code, done: !state.done, referenceNo: refDrafts[meta.code] || '' } },
                                    meta.code,
                                    !state.done ? `Completed Step ${meta.num}: ${meta.title}` : `Re-opened Step ${meta.num}`,
                                  )
                                }
                              >
                                {state.done ? <><RotateCcw size={13} /> Undo</> : <><Check size={13} /> Sign Off</>}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* TAB 2: 12-STEP SHOPFLOOR FABRICATION, SHEET WASTE & 4-WAY QC */}
              {tab === 'prod' && (
                <div className="np-sop-section">
                  {/* Track-Specific Surface Treatment Guidance Banner */}
                  {trackInfo && (
                    <div className="np-notice" style={{ marginBottom: 14, borderColor: '#0ea5e9', background: '#f0f9ff', color: '#0c4a6e' }}>
                      <Sparkles size={16} />
                      <span>
                        <strong>{trackInfo.label} Surface Treatment (Step 08):</strong> {trackInfo.surfaceGuide}
                      </span>
                    </div>
                  )}

                  {/* 12 Fabrication Steps Grid */}
                  <div className="np-sop-fab-grid">
                    {(catalogs.prodSteps || []).map(meta => {
                      const state = prodStepMap.get(meta.code) || { code: meta.code, status: 'PENDING' };
                      const busy = savingKey === meta.code;
                      return (
                        <div key={meta.code} className={'np-sop-fab-card is-' + String(state.status || 'PENDING').toLowerCase()}>
                          <div className="np-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                            <span className="np-sop-step-num">{meta.num}</span>
                            <span
                              className={
                                'np-status ' +
                                (state.status === 'DONE'
                                  ? 'np-approved'
                                  : state.status === 'IN_PROGRESS'
                                    ? 'np-pending'
                                    : '')
                              }
                            >
                              {state.status === 'IN_PROGRESS' ? 'In Progress' : state.status === 'DONE' ? 'Done' : 'Pending'}
                            </span>
                          </div>
                          <h4 style={{ margin: '10px 0 4px', fontSize: 14 }}>{meta.title}</h4>
                          <p style={{ margin: 0, fontSize: 12, opacity: 0.78, lineHeight: 1.45 }}>{meta.desc}</p>
                          {state.updatedByName && (
                            <small style={{ display: 'block', marginTop: 8, opacity: 0.7 }}>
                              Updated by {state.updatedByName}{state.updatedAt ? ` · ${fmtDateTime(state.updatedAt)}` : ''}
                            </small>
                          )}
                          {canEdit && (
                            <div className="np-sop-pill-group">
                              {[
                                ['PENDING', 'Pending'],
                                ['IN_PROGRESS', 'Running'],
                                ['DONE', 'Done'],
                              ].map(([stVal, stLabel]) => (
                                <button
                                  key={stVal}
                                  type="button"
                                  disabled={busy}
                                  className={state.status === stVal ? 'is-selected' : ''}
                                  onClick={() =>
                                    patchSop(
                                      { prodStep: { code: meta.code, status: stVal } },
                                      meta.code,
                                      `Stage ${meta.num} (${meta.title}) → ${stLabel}`,
                                    )
                                  }
                                >
                                  {stLabel}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Step 04 Punching — Sheet Waste Return to Store */}
                  <div className="np-sop-subcard">
                    <div className="np-head-small">
                      <div>
                        <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                          <Recycle size={17} /> Step 04 Punching — Sheet Waste Return Receipts to Store
                        </h3>
                        <p style={{ margin: '4px 0 0' }}>
                          Leftover sheet waste after Punching must be returned to National Store with a Store Receipt Number.
                        </p>
                      </div>
                      <span className="np-status np-in_house">{(sop.sheetWastage || []).length} Receipt(s)</span>
                    </div>

                    {canEdit && (
                      <form onSubmit={submitWastage} className="np-sop-inline-form">
                        <input
                          required
                          placeholder="Sheet / material (e.g. SS 304 1.2mm offcut)"
                          value={wastageForm.material}
                          onChange={e => setWastageForm(p => ({ ...p, material: e.target.value }))}
                        />
                        <input
                          placeholder="Grade (SS 304 / MS)"
                          value={wastageForm.sheetGrade}
                          onChange={e => setWastageForm(p => ({ ...p, sheetGrade: e.target.value }))}
                        />
                        <input
                          required
                          type="number"
                          step="0.001"
                          min="0.001"
                          placeholder="Waste qty"
                          value={wastageForm.wasteQty}
                          onChange={e => setWastageForm(p => ({ ...p, wasteQty: e.target.value }))}
                        />
                        <select
                          value={wastageForm.uom}
                          onChange={e => setWastageForm(p => ({ ...p, uom: e.target.value }))}
                        >
                          <option value="KG">KG</option>
                          <option value="SHEET">SHEET</option>
                          <option value="PCS">PCS</option>
                          <option value="SQM">SQM</option>
                        </select>
                        <input
                          required
                          placeholder="Store Receipt No."
                          value={wastageForm.storeReceiptNo}
                          onChange={e => setWastageForm(p => ({ ...p, storeReceiptNo: e.target.value }))}
                        />
                        <input
                          placeholder="Remarks (optional)"
                          value={wastageForm.remarks}
                          onChange={e => setWastageForm(p => ({ ...p, remarks: e.target.value }))}
                        />
                        <button type="submit" className="np-btn np-btn-primary np-btn-sm" disabled={savingKey === 'wastage'}>
                          <Plus size={14} /> Log Store Receipt
                        </button>
                      </form>
                    )}

                    {(sop.sheetWastage || []).length > 0 ? (
                      <div className="np-table-scroll" style={{ marginTop: 12 }}>
                        <table>
                          <thead>
                            <tr>
                              <th>Store Receipt No.</th>
                              <th>Material &amp; Grade</th>
                              <th>Waste Qty</th>
                              <th>Returned By</th>
                              <th>Date</th>
                              <th>Remarks</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sop.sheetWastage.map((w, idx) => (
                              <tr key={w._id || idx}>
                                <td><strong>{w.storeReceiptNo}</strong></td>
                                <td>{w.material}{w.sheetGrade ? ` (${w.sheetGrade})` : ''}</td>
                                <td><strong>{w.wasteQty} {w.uom}</strong></td>
                                <td>{w.returnedByName || '—'}</td>
                                <td>{fmtDateTime(w.returnedAt)}</td>
                                <td>{w.remarks || '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p style={{ margin: '10px 0 0', fontSize: 13, opacity: 0.72 }}>No punching sheet waste return receipts logged for this order yet.</p>
                    )}
                  </div>

                  {/* Step 09 Quality Inspection — 4-Stakeholder Accountability Sign-Off */}
                  <div className="np-sop-subcard">
                    <div className="np-head-small">
                      <div>
                        <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                          <ShieldCheck size={17} /> Step 09 Quality Inspection — 4-Stakeholder Accountability Matrix
                        </h3>
                        <p style={{ margin: '4px 0 0' }}>
                          Mandatory joint sign-off before Final Finishing &amp; Packing. <strong>If material returns from client, these 4 signatories are responsible.</strong>
                        </p>
                      </div>
                      <span className={'np-status ' + (metrics?.qcAllSigned ? 'np-approved' : 'np-pending')}>
                        {metrics?.qcCount ?? 0}/4 Stakeholders Signed
                      </span>
                    </div>

                    <div className="np-sop-qc-grid">
                      {QC_STAKEHOLDERS.map(st => {
                        const cur = sop.qcSignoffs?.[st.key] || {};
                        const draft = qcDrafts[st.key] || { signedByName: '', remarks: '' };
                        const busy = savingKey === `qc-${st.key}`;
                        return (
                          <div key={st.key} className={'np-sop-qc-card' + (cur.signed ? ' is-signed' : '')}>
                            <div className="np-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                              <strong>{st.label}</strong>
                              <span className={'np-status ' + (cur.signed ? 'np-approved' : 'np-pending')}>
                                {cur.signed ? 'Signed ✓' : 'Pending'}
                              </span>
                            </div>
                            <small style={{ display: 'block', margin: '4px 0 10px', opacity: 0.75 }}>{st.hint}</small>
                            <input
                              type="text"
                              placeholder={st.key === 'customer' ? 'Customer / TPI inspector name' : 'Signatory name'}
                              value={draft.signedByName}
                              disabled={!canEdit}
                              onChange={e =>
                                setQcDrafts(prev => ({
                                  ...prev,
                                  [st.key]: { ...draft, signedByName: e.target.value },
                                }))
                              }
                            />
                            <input
                              type="text"
                              placeholder="Inspection remarks / test note"
                              value={draft.remarks}
                              disabled={!canEdit}
                              onChange={e =>
                                setQcDrafts(prev => ({
                                  ...prev,
                                  [st.key]: { ...draft, remarks: e.target.value },
                                }))
                              }
                              style={{ marginTop: 6 }}
                            />
                            {cur.signed && (
                              <small style={{ display: 'block', marginTop: 8, color: '#047857' }}>
                                Signed by {cur.signedByName}{cur.signedAt ? ` · ${fmtDateTime(cur.signedAt)}` : ''}
                              </small>
                            )}
                            {canEdit && (
                              <button
                                type="button"
                                className={'np-btn np-btn-sm ' + (cur.signed ? 'np-btn-secondary' : 'np-btn-primary')}
                                style={{ marginTop: 10, width: '100%' }}
                                disabled={busy}
                                onClick={() =>
                                  patchSop(
                                    {
                                      qcSignoff: {
                                        stakeholder: st.key,
                                        signed: !cur.signed,
                                        signedByName: draft.signedByName || user?.name || st.label,
                                        remarks: draft.remarks,
                                      },
                                    },
                                    `qc-${st.key}`,
                                    !cur.signed ? `${st.label} QC sign-off recorded.` : `${st.label} QC sign-off reverted.`,
                                  )
                                }
                              >
                                {cur.signed ? 'Revert Sign-Off' : `Sign as ${st.label}`}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Step 12 Packing List & Final Payment Gate -> DISPATCH READY */}
                  <div className="np-sop-subcard" style={metrics?.dispatchReady ? { borderColor: '#10b981', background: '#ecfdf5' } : undefined}>
                    <div className="np-head-small">
                      <div>
                        <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                          <Truck size={17} /> Final Gate: Packing List &amp; Payment Verification → DISPATCH READY
                        </h3>
                        <p style={{ margin: '4px 0 0' }}>
                          Verify Advance Payment + Against-PI Balance Payment, 4-Stakeholder QC, and Packing List before releasing to Dispatch.
                        </p>
                      </div>
                      {metrics?.dispatchReady ? (
                        <Link to="/dispatch" className="np-btn np-btn-primary np-btn-sm" style={{ background: '#059669', borderColor: '#059669' }}>
                          <Truck size={14} /> Open Dispatch Desk <ArrowUpRight size={13} />
                        </Link>
                      ) : (
                        <span className="np-status np-pending">Clearance Incomplete</span>
                      )}
                    </div>

                    <div className="np-sop-gate-grid">
                      <div className="np-sop-gate-box">
                        <label className="np-sop-check">
                          <input
                            type="checkbox"
                            checked={Boolean(sop.dispatchGate?.advancePaymentVerified)}
                            disabled={!canEdit || savingKey === 'gate'}
                            onChange={e =>
                              patchSop(
                                { dispatchGate: { advancePaymentVerified: e.target.checked } },
                                'gate',
                                e.target.checked ? 'Advance payment verified.' : 'Advance payment verification cleared.',
                              )
                            }
                          />
                          <span><strong>Advance Payment Verified</strong> (confirmed by Accounts)</span>
                        </label>
                        <label className="np-sop-check">
                          <input
                            type="checkbox"
                            checked={Boolean(sop.dispatchGate?.againstPiPaymentVerified)}
                            disabled={!canEdit || savingKey === 'gate-pi'}
                            onChange={e =>
                              patchSop(
                                { dispatchGate: { againstPiPaymentVerified: e.target.checked } },
                                'gate-pi',
                                e.target.checked ? 'Against-PI balance payment verified.' : 'Against-PI verification cleared.',
                              )
                            }
                          />
                          <span><strong>Against-PI Balance Payment Verified</strong> (before dispatch)</span>
                        </label>
                      </div>

                      <div className="np-sop-gate-box">
                        <div className="np-row" style={{ gap: 8 }}>
                          <input
                            type="text"
                            placeholder="Packing List No. (e.g. PL-2026-014)"
                            value={packingNo}
                            disabled={!canEdit}
                            onChange={e => setPackingNo(e.target.value)}
                            style={{ flex: 2 }}
                          />
                          <input
                            type="number"
                            min="0"
                            placeholder="Packages"
                            value={packageCount}
                            disabled={!canEdit}
                            onChange={e => setPackageCount(e.target.value)}
                            style={{ flex: 1 }}
                          />
                          {canEdit && (
                            <button
                              type="button"
                              className="np-btn np-btn-secondary np-btn-sm"
                              disabled={savingKey === 'packing'}
                              onClick={() =>
                                patchSop(
                                  { dispatchGate: { packingListNo: packingNo, packageCount: packageCount || 0 } },
                                  'packing',
                                  'Packing list details saved.',
                                )
                              }
                            >
                              Save Packing
                            </button>
                          )}
                        </div>
                        <div className="np-row" style={{ gap: 8, marginTop: 10 }}>
                          <span className={'np-status ' + (metrics?.qcAllSigned ? 'np-approved' : 'np-pending')}>4-Way QC ({metrics?.qcCount ?? 0}/4)</span>
                          <span className={'np-status ' + (sop.dispatchGate?.packingListNo || prodStepMap.get('F12')?.status === 'DONE' ? 'np-approved' : 'np-pending')}>Packing List</span>
                          <span className={'np-status ' + (sop.dispatchGate?.advancePaymentVerified ? 'np-approved' : 'np-pending')}>Advance Paid</span>
                          <span className={'np-status ' + (sop.dispatchGate?.againstPiPaymentVerified ? 'np-approved' : 'np-pending')}>Against-PI Paid</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 3: SUPERVISOR DAILY PRODUCTION REPORT (DPR), PPE SAFETY & 8 DUTIES */}
              {tab === 'supervisor' && (
                <div className="np-sop-section">
                  {canEdit && (
                    <form onSubmit={submitDpr} className="np-sop-subcard">
                      <div className="np-head-small">
                        <div>
                          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                            <HardHat size={17} /> Log Supervisor Daily Production Report (DPR) &amp; Safety PPE
                          </h3>
                          <p style={{ margin: '4px 0 0' }}>
                            Record daily worker allocation, stage progress, material usage, sheet wastage, corrective actions, and mandatory PPE compliance.
                          </p>
                        </div>
                      </div>

                      <div className="np-sop-dpr-grid">
                        <label className="np-sop-field">
                          <span>Date</span>
                          <input type="date" required value={dprForm.date} onChange={e => setDprForm(p => ({ ...p, date: e.target.value }))} />
                        </label>
                        <label className="np-sop-field">
                          <span>Supervisor Name</span>
                          <input required placeholder="e.g. Manoj / Bhawna" value={dprForm.supervisorName} onChange={e => setDprForm(p => ({ ...p, supervisorName: e.target.value }))} />
                        </label>
                        <label className="np-sop-field">
                          <span>Assigned Production Team / Workers</span>
                          <input placeholder="Operators, welders, polishers…" value={dprForm.assignedTeam} onChange={e => setDprForm(p => ({ ...p, assignedTeam: e.target.value }))} />
                        </label>
                      </div>

                      <label className="np-sop-field" style={{ marginTop: 10 }}>
                        <span>Daily Production Progress &amp; Stage Summary *</span>
                        <textarea
                          required
                          rows={2}
                          placeholder="e.g. Completed SS 304 laser cutting & punching for 12 workstations; bending started for batch 1…"
                          value={dprForm.stageSummary}
                          onChange={e => setDprForm(p => ({ ...p, stageSummary: e.target.value }))}
                        />
                      </label>

                      <div className="np-sop-dpr-grid" style={{ marginTop: 10 }}>
                        <label className="np-sop-field">
                          <span>Raw Material Used Today</span>
                          <input placeholder="e.g. 14 sheets SS 304 1.2mm, TIG rods" value={dprForm.materialUsed} onChange={e => setDprForm(p => ({ ...p, materialUsed: e.target.value }))} />
                        </label>
                        <label className="np-sop-field">
                          <span>Sheet Wastage Recorded</span>
                          <input placeholder="e.g. 18 kg returned to Store (SR-109)" value={dprForm.wastageRecorded} onChange={e => setDprForm(p => ({ ...p, wastageRecorded: e.target.value }))} />
                        </label>
                        <label className="np-sop-field">
                          <span>Stage Quality / Corrective Action</span>
                          <input placeholder="Zero defects / weld re-grinding done" value={dprForm.correctiveAction} onChange={e => setDprForm(p => ({ ...p, correctiveAction: e.target.value }))} />
                        </label>
                      </div>

                      <div className="np-row" style={{ gap: 16, marginTop: 12, justifyContent: 'space-between', alignItems: 'center' }}>
                        <div className="np-row" style={{ gap: 14 }}>
                          <strong style={{ fontSize: 12.5 }}>Safety PPE Verified:</strong>
                          {[
                            ['gloves', 'Gloves'],
                            ['helmet', 'Helmet'],
                            ['shoes', 'Safety Shoes'],
                            ['safePractices', 'Safe Shopfloor Practices'],
                          ].map(([k, label]) => (
                            <label key={k} className="np-sop-check">
                              <input
                                type="checkbox"
                                checked={Boolean(dprForm.safetyChecks[k])}
                                onChange={e =>
                                  setDprForm(p => ({
                                    ...p,
                                    safetyChecks: { ...p.safetyChecks, [k]: e.target.checked },
                                  }))
                                }
                              />
                              <span>{label}</span>
                            </label>
                          ))}
                        </div>
                        <button type="submit" className="np-btn np-btn-primary np-btn-sm" disabled={savingKey === 'dpr'}>
                          <Plus size={14} /> Submit Daily Production Report
                        </button>
                      </div>
                    </form>
                  )}

                  {/* DPR History Log */}
                  <div className="np-sop-subcard">
                    <h3 style={{ margin: '0 0 10px' }}>Daily Production Report (DPR) History</h3>
                    {(sop.dailyReports || []).length > 0 ? (
                      <div className="np-sop-steps-list">
                        {sop.dailyReports.map((rep, idx) => (
                          <div key={rep._id || idx} className="np-sop-dpr-entry">
                            <div className="np-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                              <strong>{rep.date} · Supervisor: {rep.supervisorName}</strong>
                              <div className="np-row" style={{ gap: 6 }}>
                                {['gloves', 'helmet', 'shoes', 'safePractices'].map(k => (
                                  <span key={k} className={'np-status ' + (rep.safetyChecks?.[k] ? 'np-approved' : 'np-error')}>
                                    {k === 'safePractices' ? 'Safe Practices' : k[0].toUpperCase() + k.slice(1)} {rep.safetyChecks?.[k] ? '✓' : '✕'}
                                  </span>
                                ))}
                              </div>
                            </div>
                            <p style={{ margin: '6px 0' }}>{rep.stageSummary}</p>
                            <div className="np-row" style={{ gap: 16, fontSize: 12, opacity: 0.8 }}>
                              {rep.assignedTeam && <span><strong>Team:</strong> {rep.assignedTeam}</span>}
                              {rep.materialUsed && <span><strong>Material:</strong> {rep.materialUsed}</span>}
                              {rep.wastageRecorded && <span><strong>Wastage:</strong> {rep.wastageRecorded}</span>}
                              {rep.correctiveAction && <span><strong>QC / Action:</strong> {rep.correctiveAction}</span>}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p style={{ margin: 0, fontSize: 13, opacity: 0.72 }}>No Daily Production Reports logged for this order yet.</p>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Official National Supervisor Roles & Responsibilities Charter (8 Duties) */}
      {(catalogs.supervisorDuties || []).length > 0 && (
        <section className="np-panel">
          <div className="np-head-small">
            <div>
              <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Users size={18} /> National Group of Companies — Supervisor Roles &amp; Responsibilities
              </h2>
              <p>Standard 8-point shopfloor charter governing SS Furniture, Clean Room Equipment, MS Furniture, and MS Panel production.</p>
            </div>
          </div>
          <div className="np-sop-duties-grid">
            {catalogs.supervisorDuties.map(duty => (
              <div key={duty.num} className="np-sop-duty-card">
                <div className="np-row" style={{ gap: 8, alignItems: 'center', marginBottom: 8 }}>
                  <span className="np-sop-step-num">{duty.num}</span>
                  <strong style={{ fontSize: 14 }}>{duty.title}</strong>
                </div>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.55, opacity: 0.85 }}>
                  {(duty.points || []).map((pt, i) => (
                    <li key={i}>{pt}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
