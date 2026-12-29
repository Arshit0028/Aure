import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { get, post } from '../../api/client.js';
import './boqRequisitions.css';

const keyOf = row => row.point + '/' + row.item;
const available = row => !row.blocked && row.open > 0;
const message = error => error?.response?.data?.error?.message || error?.message || 'Could not reach the project.';
const secondary = 'np-btn np-btn-secondary np-btn-sm';
const PAGE = 25;

export default function BoqRequisitions({ project }) {
  const navigate = useNavigate();
  const url = '/projects/' + project._id + '/requisitions';
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [picked, setPicked] = useState(new Map());
  const [priority, setPriority] = useState('NORMAL');
  const [requiredBy, setRequiredBy] = useState('');
  const [remarks, setRemarks] = useState('');
  const submission = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    setPlan(null);
    setError('');
    get(url, undefined, { silent:true, signal:controller.signal }).then(({data}) => {
      if (controller.signal.aborted) return;
      setPlan(data);
      setPage(0);
    }).catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  }, [url, reload]);

  const rows = useMemo(() => {
    const points = new Map(project.points.map(p => [String(p._id), p]));
    return (plan?.rows || []).map(row => {
      const point = points.get(row.point);
      const label = [point?.annexure, point?.description].filter(Boolean).join(' · ');
      return { ...row, label, key:keyOf(row), search:[label,row.code,row.sku,row.name].join(' ').toLowerCase() };
    });
  }, [project, plan]);
  const selected = rows.filter(row => picked.has(row.key));
  const selectedPoints = new Set(selected.map(row => row.point)).size;
  const invalid = row => {
    const qty = Number(picked.get(row.key));
    return !available(row) || !(qty > 0 && qty <= row.open) || Number(qty.toFixed(row.decimals)) !== qty;
  };
  const stale = selected.length !== picked.size || selected.some(invalid);
  const matches = (selectedOnly ? selected : rows).filter(row => row.search.includes(query.trim().toLowerCase()));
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

  async function save(event) {
    event.preventDefault();
    if (!plan?.open || busy || !selected.length || stale || selected.length > 1000) return;
    const body = {
      version:plan.version, revision:plan.revision, priority, requiredBy, remarks,
      lines:selected.map(row => ({ point:row.point, item:row.item, quantity:Number(picked.get(row.key)) })),
    };
    const signature = JSON.stringify(body);
    if (submission.current?.signature !== signature) submission.current = { signature, key:crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      const {data} = await post(url, {...body, requestKey:submission.current.key}, {silent:true});
      navigate('/inventory/purchase-requisitions/' + data._id);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }

  return <section className="np-panel bqr" aria-label="BOQ purchase requisition">
    <div className="np-head-small">
      <div><h2>Request materials</h2><p>Choose approved materials across BOQ points. Purchase sets the rates after review.</p></div>
      <button type="button" className={secondary} disabled={busy} onClick={() => setReload(r => r+1)}>Refresh quantities</button>
    </div>
    {!plan && !error && <p role="status">Checking quantities already requested…</p>}
    {plan?.recent.length > 0 && <details className="bqr-history">
      <summary>Recent requisitions · {plan.recent.length}</summary>
      {plan.recent.map(mr => <Link key={mr._id} to={'/workflow/requisitions/' + mr._id}>
        <strong>{mr.number}</strong><span>{mr.status.replaceAll('_',' ')} · {mr.procurementStatus.replaceAll('_',' ')}</span>
      </Link>)}
    </details>}
    {plan && !plan.open && <p>Requisitions are available after award and before completion.</p>}
    {plan?.open && !rows.length && <p>No approved materials on your BOQ points. Add a material plan and complete its review first. Use service POs for subcontract work.</p>}
    {plan?.open && rows.length > 0 && <form onSubmit={save}>
      <fieldset disabled={busy}>
        <div className="bqr-tools">
          <input type="search" placeholder="Point, annexure, SKU or material" aria-label="Search BOQ materials" value={query}
            onChange={e => { setQuery(e.target.value); setPage(0); }} />
          <label><input type="checkbox" checked={selectedOnly} onChange={e => { setSelectedOnly(e.target.checked); setPage(0); }}/> Selected only</label>
          <button type="button" className={secondary} disabled={!enabled.length} onClick={() => toggle(enabled,!all)}>
            {all ? 'Deselect matches' : 'Select all matching'} ({enabled.length})
          </button>
        </div>
        <p>Available accounts for issued stock, existing requests and material POs linked directly to a point. Check project-wide orders separately.</p>
        <div className="bqr-list">
          {shown.map(row => {
            const checked = picked.has(row.key), label = row.code + ' · ' + row.sku;
            return <div className="bqr-row" key={row.key} data-selected={checked}>
              <label><input type="checkbox" checked={checked} disabled={!checked && !available(row)}
                aria-label={'Select ' + label} onChange={e => toggle([row],e.target.checked)}/>
                <span><small>BOQ {row.code} · {row.sku}</small><strong>{row.name}</strong>
                  <small className="bqr-context" title={row.label}>{row.label}</small></span>
              </label>
              <div><small>Plan / issued</small>{row.limit} / {row.issued}</div>
              <div><small>Available</small><strong>{row.open} {row.uom}</strong></div>
              <div>{row.blocked ? <small>{row.blocked}</small> : <label>Request qty
                <input type="number" inputMode="decimal" aria-label={'Quantity ' + label} min={10 ** -row.decimals}
                  step={10 ** -row.decimals} max={row.open} required disabled={!checked}
                  aria-invalid={checked && invalid(row)} value={picked.get(row.key) ?? ''}
                  onChange={e => setPicked(new Map(picked).set(row.key,e.target.value))}/>
              </label>}</div>
            </div>;
          })}
          {!shown.length && <p>No matching lines.</p>}
        </div>
        {count > 1 && <div className="bqr-tools">
          <button className={secondary} type="button" disabled={!current} onClick={() => setPage(current-1)}>Previous</button>
          <span>Page {current+1} of {count}</span>
          <button className={secondary} type="button" disabled={current+1 >= count} onClick={() => setPage(current+1)}>Next</button>
        </div>}
        <div className="bqr-fields">
          <label>Required by<input type="date" required value={requiredBy} onChange={e => setRequiredBy(e.target.value)}/></label>
          <label>Priority<select value={priority} onChange={e => setPriority(e.target.value)}>
            {['LOW','NORMAL','HIGH','URGENT'].map(p => <option key={p}>{p}</option>)}
          </select></label>
          <label>Note to Purchase<input value={remarks} maxLength={500} onChange={e => setRemarks(e.target.value)} placeholder="Optional delivery instructions"/></label>
        </div>
        {stale && <p role="alert">A selected material is unavailable or has an invalid quantity. Check selected lines or clear the selection.</p>}
        {selected.length > 1000 && <p role="alert">Choose up to 1,000 materials per request.</p>}
        <div className="bqr-tools">
          <strong aria-live="polite">{picked.size} selected · {selectedPoints} BOQ {selectedPoints === 1 ? 'point' : 'points'}</strong>
          <button type="button" className={secondary} disabled={!picked.size} onClick={() => { setPicked(new Map()); setSelectedOnly(false); }}>Clear selection</button>
          <button type="submit" className="np-btn np-btn-primary" disabled={!selected.length || stale || selected.length > 1000}>
            {busy ? 'Creating draft…' : 'Create draft requisition'}
          </button>
        </div>
        <p>Review the draft and send it to Purchase. Once accepted, a buyer can raise a PO directly.</p>
      </fieldset>
    </form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
