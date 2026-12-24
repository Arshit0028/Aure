import { useState } from 'react';
import { Sparkles, CheckCircle2, AlertTriangle, Plus, Trash2, X } from 'lucide-react';
import { post } from '../../api/client.js';

const err = e => e?.response?.data?.error?.message || e?.message || 'Groq AI material takeoff failed.';

export default function AiMaterialTakeoff({ projectId, points = [], status, onApplied }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [model, setModel] = useState('');
  const [drafts, setDrafts] = useState([]);

  async function runAi(onlyUnplanned = false) {
    setOpen(true);
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const targetPoints = onlyUnplanned
        ? points.filter(p => !(p.materials || []).length)
        : points;
      const pointIds = targetPoints.slice(0, 60).map(p => p._id);
      if (!pointIds.length) {
        setError('All BOQ points already have planned materials. Choose "Analyze all points" to add more or update execution modes.');
        setLoading(false);
        return;
      }
      const { data } = await post(`/projects/${projectId}/ai-materials`, { pointIds }, { silent: true });
      if (!data?.available) {
        setError(data?.reason || 'GROQ_API_KEY is not configured on the server.');
        setDrafts([]);
        return;
      }
      setModel(data.model || 'Groq AI');
      const ptMap = new Map(points.map(p => [String(p._id), p]));
      setDrafts(
        (data.suggestions || []).map(s => {
          const existing = ptMap.get(String(s.pointId));
          return {
            pointId: s.pointId,
            code: s.code,
            description: s.description,
            executionMode: s.recommendedMode || existing?.executionMode || 'IN_HOUSE',
            modeReason: s.modeReason || '',
            preferredVendor: existing?.preferredVendor || '',
            subcontractBudget: existing?.subcontractBudget ? String((existing.subcontractBudget / 100).toFixed(2)) : '',
            materials: (s.materials || []).map(m => ({ ...m, selected: true })),
          };
        })
      );
    } catch (e) {
      setError(err(e));
    } finally {
      setLoading(false);
    }
  }

  function updatePoint(idx, patch) {
    setDrafts(list => list.map((d, i) => (i === idx ? { ...d, ...patch } : d)));
  }

  function updateMat(pIdx, mIdx, patch) {
    setDrafts(list => list.map((d, i) => (
      i === pIdx
        ? { ...d, materials: d.materials.map((m, j) => (j === mIdx ? { ...m, ...patch } : m)) }
        : d
    )));
  }

  function addMat(pIdx) {
    setDrafts(list => list.map((d, i) => (
      i === pIdx
        ? {
            ...d,
            materials: [
              ...d.materials,
              { selected: true, name: '', uom: 'NOS', quantity: 1, basis: 'Manual engineering takeoff', itemId: null, isExisting: false },
            ],
          }
        : d
    )));
  }

  function removeMat(pIdx, mIdx) {
    setDrafts(list => list.map((d, i) => (
      i === pIdx ? { ...d, materials: d.materials.filter((_, j) => j !== mIdx) } : d
    )));
  }

  async function applyPlans() {
    if (applying || !drafts.length) return;
    setApplying(true);
    setError('');
    setNotice('');
    try {
      const plans = drafts.map(d => ({
        pointId: d.pointId,
        executionMode: d.executionMode,
        preferredVendor: d.preferredVendor,
        ...(String(d.subcontractBudget || '').trim() !== '' ? { subcontractBudget: d.subcontractBudget } : {}),
        materials: d.materials
          .filter(m => m.selected && String(m.name || '').trim() && Number(m.quantity) > 0 && String(m.uom || '').trim())
          .map(m => ({
            itemId: m.isExisting ? m.itemId : undefined,
            name: m.name,
            uom: m.uom,
            quantity: m.quantity,
            basis: m.basis || 'Groq AI engineering takeoff',
          })),
      }));
      const { data } = await post(`/projects/${projectId}/apply-material-plan`, { plans }, { silent: true });
      const parts = [
        `${data.updatedPoints} BOQ point(s) updated`,
        data.addedMaterials ? `${data.addedMaterials} raw material line(s) approved` : null,
        data.pendingApprovals ? `${data.pendingApprovals} queued for approval` : null,
        data.createdUoms?.length ? `auto-created UOMs (${data.createdUoms.join(', ')})` : null,
        data.createdItems?.length ? `auto-created ${data.createdItems.length} RAW item master(s)` : null,
      ].filter(Boolean);
      setNotice(parts.join(' · ') + '. Store & Purchase handover sent.');
      setDrafts([]);
      if (onApplied) onApplied();
    } catch (e) {
      setError(err(e));
    } finally {
      setApplying(false);
    }
  }

  const totalSelectedMats = drafts.reduce((s, d) => s + d.materials.filter(m => m.selected && String(m.name || '').trim()).length, 0);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="np-row" style={{ gap: 8 }}>
        <button type="button" className="np-btn np-btn-primary np-btn-sm" onClick={() => runAi(true)} disabled={loading || applying}>
          <Sparkles size={14} /> {loading ? 'Analyzing BOQ with Groq AI…' : 'AI Raw Materials (Unplanned)'}
        </button>
        <button type="button" className="np-btn np-btn-secondary np-btn-sm" onClick={() => runAi(false)} disabled={loading || applying}>
          <Sparkles size={14} /> Analyze all BOQ points ({Math.min(60, points.length)})
        </button>
      </div>

      {notice && (
        <div className="np-notice np-notice-success">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}

      {open && (
        <div className="np-ai-panel">
          <div className="np-head-small">
            <div>
              <strong style={{ fontSize: 15, display: 'flex', alignItems: 'center', gap: 7 }}>
                <Sparkles size={16} color="#0071e3" /> Groq AI Raw Material & Execution Mode Takeoff
              </strong>
              <small style={{ color: 'var(--np-muted)' }}>
                {model ? `Model: ${model} · ` : ''}
                Review every raw material quantity and In-House vs Subcontract decision before applying. Missing UOMs & RAW SKUs are created automatically in National Item Master.
              </small>
            </div>
            <button type="button" className="np-btn np-btn-secondary np-btn-sm" onClick={() => setOpen(false)} aria-label="Close AI panel">
              <X size={14} /> Close
            </button>
          </div>

          {error && <div className="np-notice np-error"><AlertTriangle size={16} /><span>{error}</span></div>}
          {loading && <p role="status">Estimating raw material takeoffs & execution modes against National Store catalogue…</p>}

          {!loading && drafts.length > 0 && (
            <>
              {drafts.map((pt, pIdx) => (
                <div className="np-ai-point" key={pt.pointId || pt.code}>
                  <div className="np-head-small">
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <strong>{pt.code}</strong> · {pt.description}
                      {pt.modeReason && <p style={{ margin: '2px 0 0', fontSize: 12 }}>{pt.modeReason}</p>}
                    </div>
                    <div className="np-row" style={{ gap: 8 }}>
                      <select
                        aria-label={'Execution mode ' + pt.code}
                        value={pt.executionMode}
                        onChange={e => updatePoint(pIdx, { executionMode: e.target.value })}
                        style={{ width: 'auto', padding: '6px 10px', fontSize: 12 }}
                      >
                        <option value="IN_HOUSE">In-House (Own Materials)</option>
                        <option value="SUBCONTRACT">Subcontract (Vendor PO)</option>
                        <option value="MIXED">Mixed (Material + Vendor PO)</option>
                      </select>
                      {['SUBCONTRACT', 'MIXED'].includes(pt.executionMode) && (
                        <input
                          value={pt.preferredVendor}
                          onChange={e => updatePoint(pIdx, { preferredVendor: e.target.value })}
                          placeholder="Preferred vendor (optional)"
                          style={{ width: 170, padding: '6px 10px', fontSize: 12 }}
                        />
                      )}
                    </div>
                  </div>

                  {pt.materials.map((m, mIdx) => (
                    <div className="np-ai-mat-row" key={mIdx}>
                      <input
                        type="checkbox"
                        checked={!!m.selected}
                        onChange={e => updateMat(pIdx, mIdx, { selected: e.target.checked })}
                        aria-label={`Include ${m.name || 'material'}`}
                      />
                      <input
                        value={m.name}
                        onChange={e => updateMat(pIdx, mIdx, { name: e.target.value, isExisting: false, itemId: null })}
                        placeholder="Raw material name"
                        style={{ padding: '6px 9px', fontSize: 12 }}
                      />
                      <input
                        type="number"
                        step="any"
                        min="0"
                        value={m.quantity}
                        onChange={e => updateMat(pIdx, mIdx, { quantity: e.target.value })}
                        placeholder="Qty"
                        style={{ padding: '6px 9px', fontSize: 12 }}
                      />
                      <input
                        value={m.uom}
                        onChange={e => updateMat(pIdx, mIdx, { uom: e.target.value })}
                        placeholder="UOM"
                        style={{ padding: '6px 9px', fontSize: 12 }}
                      />
                      <span className={'np-status ' + (m.isExisting ? 'np-approved' : 'np-in_house')} title={m.basis || ''}>
                        {m.isExisting ? `Match ${m.sku}` : 'Auto-create RAW'}
                      </span>
                      <button type="button" className="np-btn np-btn-secondary np-btn-sm" onClick={() => removeMat(pIdx, mIdx)} aria-label="Remove material">
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}

                  <button type="button" className="np-btn np-btn-secondary np-btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => addMat(pIdx)}>
                    <Plus size={13} /> Add raw material line
                  </button>
                </div>
              ))}

              <div className="np-row" style={{ justifyContent: 'space-between', paddingTop: 4 }}>
                <small style={{ color: 'var(--np-muted)' }}>
                  {drafts.length} point(s) · {totalSelectedMats} raw material line(s) selected ·{' '}
                  {['TENDERING', 'AWARDED'].includes(status)
                    ? 'Applies directly to BOQ material plan.'
                    : 'Approvers apply immediately; site engineers queue material approval requests.'}
                </small>
                <button type="button" className="np-btn np-btn-primary" onClick={applyPlans} disabled={applying}>
                  <CheckCircle2 size={15} /> {applying ? 'Applying takeoff…' : 'Apply approved takeoff & notify team'}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
