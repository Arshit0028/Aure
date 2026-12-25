/**
 * Pure 4-stage sequential gate logic for National Enterprises Manufacturing SOP.
 * Zero React/DOM dependencies so it is directly unit-testable in Node.
 */

export const RELEASE_CODES = Object.freeze(['P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08', 'P09', 'P10']);
export const MATERIAL_CODES_AVAILABLE = Object.freeze(['P11', 'P12']);
export const MATERIAL_CODES_SHORTAGE = Object.freeze(['P11', 'P13', 'P14', 'P15', 'P16']);
export const FABRICATION_CODES = Object.freeze(['F01', 'F02', 'F03', 'F04', 'F05', 'F06', 'F07', 'F08']);
export const FINISH_PACK_CODES = Object.freeze(['F10', 'F11', 'F12']);

export const STAGE_DEFS = Object.freeze([
  { key: 'release', num: 1, label: 'Order Release & BOM', shortLabel: '1. Release & BOM', path: '/sop/release' },
  { key: 'materials', num: 2, label: 'Material & 3-Day SLA', shortLabel: '2. Material & SLA', path: '/sop/materials' },
  { key: 'fabrication', num: 3, label: 'Fabrication & Waste', shortLabel: '3. Fabrication', path: '/sop/fabrication' },
  { key: 'qc', num: 4, label: '4-Way QC & Dispatch', shortLabel: '4. QC & Dispatch', path: '/sop/qc-dispatch' },
]);

export const TRACK_LABELS = Object.freeze({
  SS_FURNITURE: 'SS Furniture',
  CLEAN_ROOM: 'Clean Room Equipment',
  MS_FURNITURE: 'MS Furniture',
  MS_PANEL: 'MS Panel',
});

export function stageLink(path, orderId) {
  return orderId ? `${path}?order=${encodeURIComponent(orderId)}` : path;
}

/**
 * Computes the connected 4-stage sequential gate state from an order's SOP record and metrics.
 * Works both on the full detail `sop` document AND on summary `list` rows.
 */
export function computeStageTrail(sop, metrics = {}) {
  const preMap = new Map((sop?.preSteps || []).map(s => [s.code, s]));
  const prodMap = new Map((sop?.prodSteps || []).map(s => [s.code, s]));
  const hasDetail = preMap.size > 0 || prodMap.size > 0;

  const releaseDoneCount = hasDetail
    ? RELEASE_CODES.filter(c => preMap.get(c)?.done).length
    : Math.min(RELEASE_CODES.length, metrics.preDone || 0);
  const releaseTotal = RELEASE_CODES.length;
  const releaseComplete = releaseDoneCount >= releaseTotal;
  const releasePct = Math.round((releaseDoneCount / releaseTotal) * 100);

  const avail = sop?.materialAvailability || 'UNCHECKED';
  const matCodes = avail === 'SHORTAGE' ? MATERIAL_CODES_SHORTAGE : MATERIAL_CODES_AVAILABLE;
  const matDoneCount = hasDetail
    ? matCodes.filter(c => preMap.get(c)?.done).length
    : metrics.prePct === 100 ? matCodes.length : 0;
  const matTotal = matCodes.length;
  const matComplete = avail === 'AVAILABLE'
    ? Boolean(preMap.get('P12')?.done || (!hasDetail && metrics.prePct === 100))
    : avail === 'SHORTAGE'
      ? Boolean(preMap.get('P16')?.done || sop?.purchaseFollowUpCompletedAt || (!hasDetail && metrics.prePct === 100))
      : false;
  const matPct = matComplete ? 100 : Math.round((matDoneCount / matTotal) * 100);

  const fabDoneCount = hasDetail
    ? FABRICATION_CODES.filter(c => prodMap.get(c)?.status === 'DONE').length
    : Math.min(FABRICATION_CODES.length, metrics.prodDone || 0);
  const fabTotal = FABRICATION_CODES.length;
  const fabComplete = fabDoneCount >= fabTotal;
  const fabPct = Math.round((fabDoneCount / fabTotal) * 100);

  const qcCount = Number(metrics.qcCount || 0);
  const qcDone = Boolean(metrics.qcAllSigned || qcCount === 4);
  const gate = sop?.dispatchGate || {};
  const packStepsDone = hasDetail
    ? FINISH_PACK_CODES.filter(c => prodMap.get(c)?.status === 'DONE').length
    : (metrics.dispatchReady ? 3 : 0);
  const payDone = (gate.advancePaymentVerified ? 1 : 0) + (gate.againstPiPaymentVerified ? 1 : 0);
  const qcStagePoints = qcCount + packStepsDone + payDone;
  const qcStageComplete = Boolean(metrics.dispatchReady);
  const qcStagePct = qcStageComplete ? 100 : Math.min(99, Math.round((qcStagePoints / 9) * 100));

  const activeKey = !releaseComplete
    ? 'release'
    : !matComplete
      ? 'materials'
      : !fabComplete
        ? 'fabrication'
        : 'qc';

  const stages = [
    {
      ...STAGE_DEFS[0],
      done: releaseComplete,
      pct: releasePct,
      summary: `${releaseDoneCount}/${releaseTotal} checks`,
      overdue: false,
      isActiveStage: activeKey === 'release',
    },
    {
      ...STAGE_DEFS[1],
      done: matComplete,
      pct: matPct,
      summary: avail === 'SHORTAGE'
        ? (metrics.followUpOverdue ? '3-Day SLA Overdue' : `${matDoneCount}/${matTotal} shortage steps`)
        : avail === 'AVAILABLE'
          ? (matComplete ? 'Issued from Store' : 'Ready to issue')
          : 'Awaiting Store check',
      overdue: Boolean(metrics.followUpOverdue),
      isActiveStage: activeKey === 'materials',
    },
    {
      ...STAGE_DEFS[2],
      done: fabComplete,
      pct: fabPct,
      summary: `${fabDoneCount}/${fabTotal} ops`,
      overdue: false,
      isActiveStage: activeKey === 'fabrication',
    },
    {
      ...STAGE_DEFS[3],
      done: qcStageComplete,
      pct: qcStagePct,
      summary: qcStageComplete ? 'DISPATCH READY' : `QC ${qcCount}/4${qcDone ? ' · Payments' : ''}`,
      overdue: false,
      isActiveStage: activeKey === 'qc' && !qcStageComplete,
    },
  ];

  const activeStage = stages.find(s => s.key === activeKey) || stages[0];
  return {
    stages,
    activeKey,
    activeStage,
    allComplete: qcStageComplete,
    releaseComplete,
    matComplete,
    fabComplete,
    qcStageComplete,
    ctaLabel: qcStageComplete
      ? 'View Dispatch Clearance'
      : `Continue Stage ${activeStage.num}: ${activeStage.label}`,
    ctaPath: activeStage.path,
  };
}
