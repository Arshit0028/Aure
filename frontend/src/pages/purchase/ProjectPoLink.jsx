import { useProjectCards } from '../../api/projectCards.js';
import { isNationalCode } from '../../lib/plantCodes.js';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Users, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { get, getWorkingPlant } from '../../api/client.js';
import { usePlantAccess } from '../../components/PlantSwitcher.jsx';
import { useAuth } from '../../context/AuthContext.jsx';
import { Field, Panel } from '../../components/primitives.jsx';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const money = paise => inr.format(Number(paise || 0) / 100);

export function useProjectPoLink(initial = '', initialPoint = '') {
  const access = usePlantAccess();
  const { can, user } = useAuth();
  const national = isNationalCode(access?.plants?.find(p => String(p._id) === getWorkingPlant())?.code);
  const [id, setId] = useState(initial);
  const [point, setPoint] = useState(initial ? initialPoint : '');
  const [project, setProject] = useState(null);
  const [financials, setFinancials] = useState(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const { data } = useProjectCards(user?.id || user?._id, query, 1, national && can('projects.read'));
  const list = (data?.rows || []).filter(p => p.status !== 'CLOSED');

  useEffect(() => {
    setProject(null);
    setFinancials(null);
    setError('');
    if (!id || !national || !can('projects.read')) return;
    let live = true;
    get('/projects/' + id, undefined, { silent: true })
      .then(({ data: res }) => {
        if (!live) return;
        if (res.viewer || res.project.status === 'CLOSED') {
          setError('This project is not open for purchase.');
        } else {
          setProject(res.project);
          setFinancials(res.financials || null);
        }
      })
      .catch(() => {
        if (live) setError('Project not accessible in National. Choose a valid project.');
      });
    return () => { live = false; };
  }, [id, national, can]);

  const ready = !id || Boolean(national && project && String(project._id) === id && (!point || project.points.some(p => String(p._id) === point)));
  const pointFin = point && financials?.pointFinancials
    ? financials.pointFinancials.find(pf => String(pf.pointId) === String(point)) || null
    : null;

  return {
    national,
    visible: national && can('projects.read'),
    id,
    point,
    project,
    financials,
    pointFin,
    list,
    query,
    setQuery,
    error,
    ready,
    setId: v => { setId(v); setPoint(''); setProject(null); setFinancials(null); },
    setPoint,
    payload: id ? { nationalProject: id, projectPoint: point || undefined } : {},
  };
}

export function ProjectPoLink({ link, draftSubTotal = 0 }) {
  if (!link.visible) return link.id ? <p role="alert">Select the authorized National workspace to use this project.</p> : null;
  const pf = link.pointFin;
  const draftPaise = Math.max(0, Math.round(Number(draftSubTotal || 0) * 100));
  const projectedTotal = pf ? pf.poCommitted + draftPaise : 0;
  const projectedRemaining = pf ? pf.boqValue - projectedTotal : 0;
  const existingPct = pf && pf.boqValue > 0 ? Math.min(100, (pf.poCommitted / pf.boqValue) * 100) : 0;
  const draftPct = pf && pf.boqValue > 0 ? Math.min(100 - existingPct, (draftPaise / pf.boqValue) * 100) : 0;

  return (
    <Panel title="National project & BOQ line allocation (optional)">
      <div className="dsk-form-grid">
        <Field label="Search project">
          <input className="input" value={link.query} onChange={e => link.setQuery(e.target.value)} placeholder="Project, tender or award reference" />
        </Field>
        <Field label="Linked project">
          <select className="select" aria-label="Linked project" value={link.id} onChange={e => link.setId(e.target.value)}>
            <option value="">No project</option>
            {link.id && !link.list.some(p => String(p._id) === link.id) && (
              <option value={link.id}>{link.project?.number || 'Selected project'}</option>
            )}
            {link.list.map(p => <option key={p._id} value={p._id}>{p.number} · {p.name}</option>)}
          </select>
        </Field>
      </div>

      {link.project && (
        <>
          <Field label="BOQ point (you can split one BOQ point across multiple vendors)">
            <select className="select" value={link.point} onChange={e => link.setPoint(e.target.value)}>
              <option value="">Whole project (no single BOQ line)</option>
              {link.project.points.map(p => {
                const finRow = link.financials?.pointFinancials?.find(f => String(f.pointId) === String(p._id));
                const suffix = finRow && finRow.poCommitted > 0
                  ? ` — BOQ ${money(p.amount)} · Awarded ${money(finRow.poCommitted)} (${finRow.vendorCount} vendor${finRow.vendorCount === 1 ? '' : 's'})`
                  : ` — BOQ ${money(p.amount)}`;
                return <option key={p._id} value={p._id}>{p.code} · {p.description.slice(0, 80)}{suffix}</option>;
              })}
            </select>
          </Field>

          {pf && (
            <div className="p2p-box" style={{ marginTop: 10 }}>
              <div className="p2p-head" style={{ marginBottom: 8 }}>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  <Users size={15} /> BOQ Point {pf.code} · Multi-vendor split tracker
                </strong>
                <Link to={'/projects/' + link.id} style={{ fontSize: 12.5 }}>Open project ↗</Link>
              </div>

              <div className="pc-kpis" style={{ marginBottom: 8 }}>
                <div className="pc-kpi">
                  <div className="pc-kpi__label">BOQ Line Value (excl. GST)</div>
                  <div className="pc-kpi__value">{money(pf.boqValue)}</div>
                  <div className="pc-kpi__hint">{pf.boqQty} {pf.uom} · Executed {pf.executedQty} {pf.uom}</div>
                </div>
                <div className="pc-kpi is-commit">
                  <div className="pc-kpi__label">Already Awarded ({pf.vendorCount} vendor{pf.vendorCount === 1 ? '' : 's'})</div>
                  <div className="pc-kpi__value">{money(pf.poCommitted)}</div>
                  <div className="pc-kpi__hint">{pf.poCount} active PO{pf.poCount === 1 ? '' : 's'} · Paid {money(pf.poPaidPaise)}</div>
                </div>
                <div className={`pc-kpi ${projectedRemaining < 0 ? 'is-liability' : ''}`}>
                  <div className="pc-kpi__label">{draftPaise > 0 ? 'Remaining after this PO' : 'Remaining BOQ balance'}</div>
                  <div className="pc-kpi__value">{money(projectedRemaining)}</div>
                  <div className="pc-kpi__hint">
                    {draftPaise > 0 ? `This PO basic ${money(draftPaise)}` : 'Available to split across suppliers'}
                  </div>
                </div>
              </div>

              <div style={{ height: 8, borderRadius: 999, background: 'var(--line, #e2e8f0)', overflow: 'hidden', display: 'flex', marginBottom: 8 }} aria-label="BOQ line vendor allocation bar">
                {existingPct > 0 && <div style={{ width: `${existingPct}%`, background: '#4f46e5' }} title={`Already awarded ${money(pf.poCommitted)}`} />}
                {draftPct > 0 && <div style={{ width: `${draftPct}%`, background: projectedRemaining < 0 ? '#e11d48' : '#10b981' }} title={`This PO ${money(draftPaise)}`} />}
              </div>

              {pf.vendorSplits?.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                  {pf.vendorSplits.map(v => (
                    <Link
                      key={v.poId}
                      to={`/purchase/orders/${v.poId}`}
                      className="p2p-chip p2p-chip--info"
                      style={{ textDecoration: 'none' }}
                      title={`${v.poNumber} · ${v.poType} · Status ${v.status}`}
                    >
                      {v.supplierName}: <b>{money(v.poBasicPaise)}</b> ({v.poNumber})
                    </Link>
                  ))}
                </div>
              )}

              {projectedRemaining < 0 ? (
                <div className="p2p-check p2p-bad" style={{ marginTop: 4 }}>
                  <AlertTriangle size={14} /> Total vendor POs on point {pf.code} ({money(projectedTotal)}) exceed the BOQ line value ({money(pf.boqValue)}) by {money(Math.abs(projectedRemaining))}.
                </div>
              ) : (
                <div className="p2p-check" style={{ marginTop: 4 }}>
                  <CheckCircle2 size={14} /> Within BOQ budget — you can raise additional POs for other suppliers against point {pf.code} anytime.
                </div>
              )}
            </div>
          )}

          {!pf && (
            <div style={{ marginTop: 6, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <Link to={'/projects/' + link.id}>Open project</Link>
              <span className="muted" style={{ fontSize: 12.5 }}>
                Select a BOQ point above to track multi-vendor splits (e.g., splitting one ₹5L line across 3 suppliers).
              </span>
            </div>
          )}
        </>
      )}

      {link.id && !link.ready && <p role="alert">{link.error || 'Checking project…'}</p>}
    </Panel>
  );
}
