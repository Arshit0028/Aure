import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CheckCircle2, ClipboardList, ExternalLink, Plus, RefreshCw, Send, ShoppingBag, X } from 'lucide-react';
import { get, post } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import './boqRequisitions.css';

const keyOf = row => row.point + '/' + row.item;
const available = row => !row.blocked && row.open > 0;
const message = error => error?.response?.data?.error?.message || error?.message || 'Could not reach the project.';
const secondary = 'np-btn np-btn-secondary np-btn-sm';
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const moneyRupees = v => inr.format(Number(v || 0));
const fmtDate = v => (v ? String(v).slice(0, 10) : '—');
const PAGE = 25;

/**
 * Enterprise BOQ Purchase Requisition experience for National Projects.
 *
 * Supports two seamless modes:
 *   - `mode="modal"`: Instant popup launched from the project's "Raise requisition"
 *     button showing ALL listed BOQ lines (Work/Service, Material, Product) AND
 *     approved raw material takeoffs, with multi-select checkboxes, live BOQ
 *     budget preview, and 1-click "Submit to Purchase" or "Create draft requisition".
 *   - `mode="panel"`: Embedded project Requisitions tab displaying live PR -> PO ->
 *     Receipt -> Expense tracking cards plus a button to launch the popup modal.
 */
export default function BoqRequisitions({ project, mode = 'panel', onClose, onSubmitted, onOpenPopup }) {
  const navigate = useNavigate();
  const { can } = useAuth();
  const url = '/projects/' + project._id + '/requisitions';
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [busyMode, setBusyMode] = useState('');
  const [scope, setScope] = useState('auto'); // 'auto' | 'materials' | 'boq'
  const [lineTypeFilter, setLineTypeFilter] = useState(''); // '' | 'MATERIAL' | 'SERVICE'
  const [annexFilter, setAnnexFilter] = useState('');
  const [query, setQuery] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [picked, setPicked] = useState(new Map());
  const [priority, setPriority] = useState('NORMAL');
  const [requiredBy, setRequiredBy] = useState('');
  const [assignTo, setAssignTo] = useState('');
  const [remarks, setRemarks] = useState('');
  const [submittedResult, setSubmittedResult] = useState(null);
  const submission = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    setPlan(null);
    setError('');
    get(url, undefined, { silent: true, signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        setPlan(data);
        setPage(0);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [url, reload]);

  useEffect(() => {
    if (mode !== 'modal' || !onClose) return undefined;
    const onKey = e => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, onClose, busy]);

  const pointsById = useMemo(
    () => new Map((project.points || []).map(p => [String(p._id), p])),
    [project.points],
  );

  const decorate = useMemo(() => {
    return list =>
      (list || []).map(row => {
        const point = pointsById.get(row.point);
        const annex = row.annexure || point?.annexure || '';
        const label = [annex, point?.description].filter(Boolean).join(' · ');
        const lineType = row.lineType || (row.kind === 'WORK' ? 'SERVICE' : 'MATERIAL');
        const boqRate = Number(row.rate ?? point?.rate ?? 0);
        return {
          ...row,
          annex,
          label,
          lineType,
          boqRate,
          key: keyOf(row),
          search: [label, row.code, row.sku, row.name, row.kind, lineType].join(' ').toLowerCase(),
        };
      });
  }, [pointsById]);

  const materialRows = useMemo(() => decorate(plan?.rows || []), [decorate, plan]);
  const boqRows = useMemo(() => decorate(plan?.boqLines || []), [decorate, plan]);

  /* Smart default: show All BOQ Lines when a project has more open BOQ lines
     than material takeoff rows (the standard tender case), while keeping Material
     Takeoff default when approved takeoffs cover as many or more open lines. */
  const openBoqCount = useMemo(() => boqRows.filter(available).length, [boqRows]);
  const openMatCount = useMemo(() => materialRows.filter(available).length, [materialRows]);
  const activeScope = scope === 'auto'
    ? (openBoqCount > openMatCount ? 'boq' : (materialRows.length > 0 ? 'materials' : 'boq'))
    : scope;

  const activeRows = activeScope === 'boq' ? boqRows : materialRows;
  const allByKey = useMemo(() => {
    const m = new Map();
    for (const r of boqRows) m.set(r.key, r);
    for (const r of materialRows) m.set(r.key, r);
    return m;
  }, [boqRows, materialRows]);

  const annexOptions = useMemo(
    () => [...new Set(activeRows.map(r => r.annex).filter(Boolean))],
    [activeRows],
  );

  const selected = useMemo(
    () => [...picked.keys()].map(k => allByKey.get(k)).filter(Boolean),
    [picked, allByKey],
  );
  const selectedPoints = new Set(selected.map(row => row.point)).size;
  const selectedMaterialCount = selected.filter(r => r.lineType !== 'SERVICE').length;
  const selectedServiceCount = selected.filter(r => r.lineType === 'SERVICE').length;
  const selectedEstBudget = selected.reduce((sum, r) => {
    const q = Number(picked.get(r.key) || 0);
    return sum + (Number.isFinite(q) && q > 0 ? q * (r.boqRate || 0) : 0);
  }, 0);

  const invalid = row => {
    const qty = Number(picked.get(row.key));
    return !available(row) || !(qty > 0 && qty <= row.open) || Number(qty.toFixed(row.decimals)) !== qty;
  };
  const stale = selected.length !== picked.size || selected.some(invalid);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = selectedOnly ? selected : activeRows;
    return base.filter(row => {
      if (annexFilter && row.annex !== annexFilter) return false;
      if (lineTypeFilter && row.lineType !== lineTypeFilter) return false;
      if (q && !row.search.includes(q)) return false;
      return true;
    });
  }, [selectedOnly, selected, activeRows, annexFilter, lineTypeFilter, query]);

  const count = Math.ceil(matches.length / PAGE);
  const current = Math.min(page, Math.max(0, count - 1));
  const shown = matches.slice(current * PAGE, (current + 1) * PAGE);
  const enabled = matches.filter(available);
  const all = enabled.length > 0 && enabled.every(row => picked.has(row.key));

  function toggle(target, checked) {
    setPicked(previous => {
      const next = new Map(previous);
      for (const row of target) {
        if (!checked) next.delete(row.key);
        else if (!next.has(row.key)) next.set(row.key, String(row.open));
      }
      return next;
    });
  }

  async function save(submitToPurchase = false) {
    if (!plan?.open || busy || !selected.length || stale || selected.length > 1000) return;
    if (!requiredBy) {
      setError('Enter a required-by date before submitting.');
      return;
    }
    const core = {
      version: plan.version,
      revision: plan.revision,
      priority,
      requiredBy,
      remarks,
      lines: selected.map(row => ({ point: row.point, item: row.item, quantity: Number(picked.get(row.key)) })),
    };
    const signature = JSON.stringify({ ...core, submitToPurchase, assignTo: assignTo || '' });
    if (submission.current?.signature !== signature) {
      submission.current = { signature, key: crypto.randomUUID() };
    }
    setBusy(true);
    setBusyMode(submitToPurchase ? 'submit' : 'draft');
    setError('');
    try {
      const payload = {
        ...core,
        requestKey: submission.current.key,
        ...(submitToPurchase ? { submitToPurchase: true, ...(assignTo ? { assignTo } : {}) } : {}),
      };
      const { data } = await post(url, payload, { silent: true });
      if (!submitToPurchase) {
        navigate('/inventory/purchase-requisitions/' + data._id);
        return;
      }
      setSubmittedResult({
        _id: data._id,
        number: data.number,
        submitted: data.submitted !== false,
        warning: data.submitWarning || null,
        lineCount: selected.length,
        pointCount: selectedPoints,
      });
      setPicked(new Map());
      setReload(r => r + 1);
      onSubmitted?.(data);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      setBusyMode('');
    }
  }

  function handleFormSubmit(event) {
    event.preventDefault();
    void save(false);
  }

  const prBase = can('purchase.create', 'purchase.update', 'purchase.approve')
    ? '/purchase/requisitions/'
    : '/inventory/purchase-requisitions/';

  const formContent = (
    <>
      {!plan && !error && <p role="status">Loading BOQ lines &amp; available quantities…</p>}

      {submittedResult && (
        <div className="bqr-success" role="status">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <CheckCircle2 size={20} color="#047857" />
            <h3>
              {submittedResult.submitted
                ? `Requisition ${submittedResult.number} submitted to Purchase`
                : `Draft requisition ${submittedResult.number} created`}
            </h3>
          </div>
          <p style={{ margin: 0, fontSize: 13.5 }}>
            {submittedResult.lineCount} BOQ line{submittedResult.lineCount === 1 ? '' : 's'} across {submittedResult.pointCount} BOQ {submittedResult.pointCount === 1 ? 'point' : 'points'} sent to the Purchase desk.
            Purchase can now accept it and directly raise Material or Service Purchase Orders — completed purchases automatically flow into Project Expenses &amp; Profit.
          </p>
          {submittedResult.warning && <p role="alert" style={{ margin: 0 }}>{submittedResult.warning}</p>}
          <div className="bqr-footer-actions">
            <Link className="np-btn np-btn-primary np-btn-sm" to={prBase + submittedResult._id}>
              Open {submittedResult.number} <ExternalLink size={14} />
            </Link>
            <button
              type="button"
              className={secondary}
              onClick={() => {
                setSubmittedResult(null);
                submission.current = null;
              }}
            >
              Raise another requisition
            </button>
            {mode === 'modal' && onClose && (
              <button type="button" className={secondary} onClick={onClose}>
                Done
              </button>
            )}
          </div>
        </div>
      )}

      {plan && !plan.open && !submittedResult && (
        <p>Closed projects are read-only and cannot raise new purchase requisitions.</p>
      )}

      {plan?.open && !submittedResult && (
        <>
          <div className="bqr-scope-bar">
            <div className="bqr-tabs" role="group" aria-label="Requisition source">
              <button
                type="button"
                className="bqr-tab"
                aria-pressed={activeScope === 'boq'}
                onClick={() => { setScope('boq'); setLineTypeFilter(''); setAnnexFilter(''); setPage(0); }}
              >
                All BOQ Lines <small>{openBoqCount} / {boqRows.length}</small>
              </button>
              {materialRows.length > 0 && (
                <button
                  type="button"
                  className="bqr-tab"
                  aria-pressed={activeScope === 'materials'}
                  onClick={() => { setScope('materials'); setLineTypeFilter(''); setAnnexFilter(''); setPage(0); }}
                >
                  Material Takeoff <small>{openMatCount} open</small>
                </button>
              )}
            </div>
            <button type="button" className={secondary} disabled={busy} onClick={() => setReload(r => r + 1)}>
              <RefreshCw size={13} /> Refresh quantities
            </button>
          </div>

          {activeScope === 'boq' && (boqRows.some(r => r.lineType === 'SERVICE') && boqRows.some(r => r.lineType === 'MATERIAL')) && (
            <div className="bqr-pills" role="group" aria-label="Filter by line type">
              <button type="button" className={'bqr-pill' + (!lineTypeFilter ? ' is-active' : '')} onClick={() => { setLineTypeFilter(''); setPage(0); }}>
                All types ({boqRows.length})
              </button>
              <button type="button" className={'bqr-pill' + (lineTypeFilter === 'MATERIAL' ? ' is-active' : '')} onClick={() => { setLineTypeFilter('MATERIAL'); setPage(0); }}>
                Material / Equipment ({boqRows.filter(r => r.lineType === 'MATERIAL').length})
              </button>
              <button type="button" className={'bqr-pill' + (lineTypeFilter === 'SERVICE' ? ' is-active' : '')} onClick={() => { setLineTypeFilter('SERVICE'); setPage(0); }}>
                Work / Subcontract ({boqRows.filter(r => r.lineType === 'SERVICE').length})
              </button>
            </div>
          )}

          {annexOptions.length > 1 && (
            <div className="bqr-pills" role="group" aria-label="Filter by annexure">
              <button type="button" className={'bqr-pill' + (!annexFilter ? ' is-active' : '')} onClick={() => { setAnnexFilter(''); setPage(0); }}>
                All annexures
              </button>
              {annexOptions.map(ax => (
                <button key={ax} type="button" className={'bqr-pill' + (annexFilter === ax ? ' is-active' : '')} onClick={() => { setAnnexFilter(annexFilter === ax ? '' : ax); setPage(0); }}>
                  {ax}
                </button>
              ))}
            </div>
          )}

          {!activeRows.length ? (
            <p>
              {activeScope === 'materials'
                ? 'No approved raw material takeoffs yet. Switch to "All BOQ Lines" above to tick and requisition project BOQ lines directly.'
                : 'No BOQ lines found on your assigned project points.'}
            </p>
          ) : (
            <form onSubmit={handleFormSubmit}>
              <fieldset disabled={busy}>
                <div className="bqr-tools">
                  <input
                    type="search"
                    placeholder="Search BOQ point, annexure, SKU or description"
                    aria-label="Search BOQ materials"
                    value={query}
                    onChange={e => { setQuery(e.target.value); setPage(0); }}
                  />
                  <label>
                    <input
                      type="checkbox"
                      checked={selectedOnly}
                      onChange={e => { setSelectedOnly(e.target.checked); setPage(0); }}
                    />
                    Selected only ({picked.size})
                  </label>
                  <button
                    type="button"
                    className={secondary}
                    disabled={!enabled.length}
                    onClick={() => toggle(enabled, !all)}
                  >
                    {all ? 'Deselect matches' : 'Select all matching'} ({enabled.length})
                  </button>
                </div>

                <div className="bqr-list">
                  {shown.map(row => {
                    const checked = picked.has(row.key);
                    const label = row.code + ' · ' + row.sku;
                    const tagClass = row.lineType === 'SERVICE' ? 'bqr-tag-service' : row.kind === 'PRODUCT' ? 'bqr-tag-product' : 'bqr-tag-material';
                    const tagText = row.lineType === 'SERVICE' ? 'Work / Service' : row.kind === 'PRODUCT' ? 'Equipment / Product' : 'Material';
                    return (
                      <div className="bqr-row" key={row.key} data-selected={checked}>
                        <label>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!checked && !available(row)}
                            aria-label={'Select ' + label}
                            onChange={e => toggle([row], e.target.checked)}
                          />
                          <span>
                            <div className="bqr-row-tags">
                              <span className="bqr-tag bqr-tag-code">BOQ {row.code}</span>
                              <span className={'bqr-tag ' + tagClass}>{tagText}</span>
                              {row.annex && <span className="bqr-tag bqr-tag-code">{row.annex}</span>}
                              <small style={{ display: 'inline' }}>{row.sku}</small>
                            </div>
                            <strong>{row.name}</strong>
                            <small className="bqr-context" title={row.label}>
                              {row.label}{row.boqRate > 0 ? ` · BOQ Rate ${moneyRupees(row.boqRate)}/${row.uom}` : ''}
                            </small>
                          </span>
                        </label>
                        <div>
                          <small>{activeScope === 'boq' ? 'BOQ / Req.' : 'Plan / Issued'}</small>
                          {activeScope === 'boq' ? `${row.limit} / ${row.requested || 0}` : `${row.limit} / ${row.issued}`}
                          {row.ordered > 0 && <small>PO Qty: {row.ordered}</small>}
                        </div>
                        <div>
                          <small>Available</small>
                          <strong>{row.open} {row.uom}</strong>
                        </div>
                        <div>
                          {row.blocked ? (
                            <small>{row.blocked}</small>
                          ) : (
                            <label>
                              Request qty
                              <input
                                type="number"
                                inputMode="decimal"
                                aria-label={'Quantity ' + label}
                                min={10 ** -row.decimals}
                                step={10 ** -row.decimals}
                                max={row.open}
                                required
                                disabled={!checked}
                                aria-invalid={checked && invalid(row)}
                                value={picked.get(row.key) ?? ''}
                                onChange={e => setPicked(new Map(picked).set(row.key, e.target.value))}
                              />
                            </label>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {!shown.length && <p style={{ padding: '14px' }}>No matching BOQ lines.</p>}
                </div>

                {count > 1 && (
                  <div className="bqr-tools">
                    <button className={secondary} type="button" disabled={!current} onClick={() => setPage(current - 1)}>Previous</button>
                    <span>Page {current + 1} of {count}</span>
                    <button className={secondary} type="button" disabled={current + 1 >= count} onClick={() => setPage(current + 1)}>Next</button>
                  </div>
                )}

                <div className="bqr-fields">
                  <label>
                    Required by
                    <input type="date" required value={requiredBy} onChange={e => setRequiredBy(e.target.value)} />
                  </label>
                  <label>
                    Priority
                    <select value={priority} onChange={e => setPriority(e.target.value)}>
                      {['LOW', 'NORMAL', 'HIGH', 'URGENT'].map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </label>
                  <label>
                    Assign Purchase buyer (optional)
                    <select value={assignTo} onChange={e => setAssignTo(e.target.value)}>
                      <option value="">Purchase Desk (All buyers)</option>
                      {(plan?.buyers || []).map(b => (
                        <option key={b._id} value={b._id}>{b.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Note to Purchase
                    <input
                      value={remarks}
                      maxLength={500}
                      onChange={e => setRemarks(e.target.value)}
                      placeholder="Site delivery / vendor instructions"
                    />
                  </label>
                </div>

                {stale && <p role="alert">A selected line is unavailable or has an invalid quantity. Check selected lines or clear the selection.</p>}
                {selected.length > 1000 && <p role="alert">Choose up to 1,000 lines per requisition.</p>}

                <div className="bqr-footer">
                  <div className="bqr-summary-pill">
                    <strong aria-live="polite">
                      {picked.size} selected · {selectedPoints} BOQ {selectedPoints === 1 ? 'point' : 'points'}
                    </strong>
                    <small>
                      {selectedMaterialCount > 0 ? `${selectedMaterialCount} Material` : ''}
                      {selectedMaterialCount > 0 && selectedServiceCount > 0 ? ' · ' : ''}
                      {selectedServiceCount > 0 ? `${selectedServiceCount} Service/Work` : ''}
                      {selectedEstBudget > 0 ? ` · Est. BOQ Value ${moneyRupees(selectedEstBudget)}` : ' · Purchase sets vendor rates on PO'}
                    </small>
                  </div>
                  <div className="bqr-footer-actions">
                    <button
                      type="button"
                      className={secondary}
                      disabled={!picked.size}
                      onClick={() => { setPicked(new Map()); setSelectedOnly(false); }}
                    >
                      Clear selection
                    </button>
                    <button
                      type="submit"
                      className="np-btn np-btn-secondary"
                      disabled={!selected.length || stale || selected.length > 1000}
                    >
                      {busyMode === 'draft' ? 'Creating draft…' : 'Create draft requisition'}
                    </button>
                    <button
                      type="button"
                      className="np-btn np-btn-primary"
                      disabled={!selected.length || stale || selected.length > 1000}
                      onClick={() => void save(true)}
                    >
                      <Send size={14} /> {busyMode === 'submit' ? 'Submitting to Purchase…' : 'Submit to Purchase'}
                    </button>
                  </div>
                </div>
              </fieldset>
            </form>
          )}
        </>
      )}
      {error && <p role="alert" style={{ marginTop: 10 }}>{error}</p>}
    </>
  );

  if (mode === 'modal') {
    return (
      <div
        className="bqr-backdrop"
        role="presentation"
        onMouseDown={e => { if (e.target === e.currentTarget && !busy && onClose) onClose(); }}
      >
        <div
          className="bqr-modal bqr"
          role="dialog"
          aria-modal="true"
          aria-label="BOQ purchase requisition"
        >
          <div className="bqr-modal-head">
            <div>
              <div className="np-kicker">{project.number} · BOQ Rev {plan?.revision ?? project.revision}</div>
              <h2>Raise Purchase Requisition from BOQ</h2>
              <p>Tick one or more BOQ lines and submit directly to Purchase. Purchase raises linked POs; completed purchases automatically flow into Project Expenses &amp; Profit.</p>
            </div>
            {onClose && (
              <button type="button" className="bqr-close" aria-label="Close requisition popup" disabled={busy} onClick={onClose}>
                <X size={18} />
              </button>
            )}
          </div>
          <div className="bqr-modal-body">
            {formContent}
          </div>
        </div>
      </div>
    );
  }

  /* Embedded "Requisitions" tab view: full PR -> PO -> Expense pipeline tracker + launcher for popup modal */
  const recent = plan?.recent || [];
  const sum = plan?.summary || {};
  return (
    <section className="np-panel bqr" aria-label="Project BOQ purchase requisitions">
      <div className="np-head-small">
        <div>
          <h2><ClipboardList size={19} style={{ verticalAlign: -3 }} /> BOQ Purchase Requisitions</h2>
          <p>Track multi-line BOQ requisitions submitted to Purchase, direct POs raised against them, and completed purchase costs flowing into project profit.</p>
        </div>
        <div className="np-row" style={{ gap: 8 }}>
          <button type="button" className={secondary} disabled={busy} onClick={() => setReload(r => r + 1)}>
            <RefreshCw size={14} /> Refresh
          </button>
          {plan?.open && onOpenPopup && (
            <button type="button" className="np-btn np-btn-primary" onClick={onOpenPopup}>
              <Plus size={15} /> Select BOQ Lines &amp; Raise Requisition
            </button>
          )}
        </div>
      </div>

      {plan && (
        <div className="np-metrics" style={{ marginTop: 12 }}>
          <div className="np-metric"><span>BOQ lines available</span><strong>{sum.openBoqLines ?? 0} / {sum.totalBoqLines ?? 0}</strong><small>Ready to requisition</small></div>
          <div className="np-metric"><span>Total requisitions</span><strong>{sum.requisitionCount ?? recent.length}</strong><small>{sum.submittedCount ?? 0} sent / approved</small></div>
          <div className="np-metric"><span>POs raised from PRs</span><strong>{sum.poCount ?? 0}</strong><small>{sum.orderedCount ?? 0} requisition(s) ordered</small></div>
          <div className="np-metric"><span>Approved material lines</span><strong>{sum.openMaterialRows ?? 0} / {sum.totalMaterialRows ?? 0}</strong><small>Open material takeoff rows</small></div>
        </div>
      )}

      {!plan && !error && <p role="status">Loading project requisitions…</p>}
      {error && <p role="alert">{error}</p>}

      {plan && recent.length === 0 && (
        <div className="np-empty" style={{ marginTop: 12 }}>
          <ShoppingBag size={30} />
          <h3>No BOQ purchase requisitions yet</h3>
          <p>Click &ldquo;Raise requisition&rdquo; to open the BOQ popup, tick multiple BOQ lines, and submit them straight to Purchase.</p>
          {plan.open && onOpenPopup && (
            <button type="button" className="np-btn np-btn-primary" onClick={onOpenPopup}>
              <Plus size={15} /> Open BOQ Requisition Popup
            </button>
          )}
        </div>
      )}

      {recent.length > 0 && (
        <div className="bqr-pr-grid">
          {recent.map(mr => (
            <article className="bqr-pr-card" key={mr._id}>
              <div className="bqr-pr-head">
                <div>
                  <Link to={prBase + mr._id}>{mr.number}</Link>
                  <div className="bqr-pr-meta" style={{ marginTop: 4 }}>
                    <span>{mr.lineCount} line{mr.lineCount === 1 ? '' : 's'} · {mr.pointCount} BOQ pt{mr.pointCount === 1 ? '' : 's'}</span>
                    <span>Req. by {fmtDate(mr.requiredBy)}</span>
                  </div>
                </div>
                <span className={'np-status np-' + String(mr.status || 'draft').toLowerCase()}>
                  {String(mr.status || 'DRAFT').replaceAll('_', ' ')}
                </span>
              </div>

              <div className="bqr-pr-meta">
                <span>Procurement: <b>{String(mr.procurementStatus || 'NOT_STARTED').replaceAll('_', ' ')}</b></span>
                <span>Ordered: <b>{mr.orderedLines}/{mr.lineCount}</b></span>
                {mr.assignedTo && <span>Buyer: <b>{mr.assignedTo}</b></span>}
              </div>

              {mr.pointCodes?.length > 0 && (
                <div className="bqr-row-tags">
                  {mr.pointCodes.map(c => <span key={c} className="bqr-tag bqr-tag-code">BOQ {c}</span>)}
                </div>
              )}

              {mr.purchaseOrders?.length > 0 && (
                <div>
                  <small style={{ color: 'var(--np-muted)', display: 'block', marginBottom: 5 }}>Linked Purchase Orders</small>
                  <div className="bqr-po-chips">
                    {mr.purchaseOrders.map(po => (
                      <Link key={po._id} className="bqr-po-chip" to={'/purchase/orders/' + po._id}>
                        <strong>{po.number}</strong>
                        <span>{po.supplierName}</span>
                        <span>{moneyRupees(po.subTotal || po.grandTotal)}</span>
                        <span className="bqr-tag bqr-tag-code">{String(po.receiptStatus || po.status).replaceAll('_', ' ')}</span>
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, paddingTop: 4 }}>
                <small style={{ color: 'var(--np-muted)' }}>Raised {fmtDate(mr.createdAt)}</small>
                <Link className={secondary} to={prBase + mr._id}>
                  {mr.status === 'DRAFT' ? 'Review & Send' : 'Open & Raise PO'} <ExternalLink size={12} />
                </Link>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
