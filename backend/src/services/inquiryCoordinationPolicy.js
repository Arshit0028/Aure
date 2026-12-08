// Separate commercial acceptance from the existing engineering approval state.
export const COORDINATION_TYPES = ['GTP', 'DRAWING', 'SPECIFICATION', 'DATASHEET', 'OTHER'];
export const managementOnly = (actor) => (actor?.roleCodes || []).some((r) => ['ADMIN', 'MANAGEMENT'].includes(r));
export const canCoordinate = (actor) => managementOnly(actor) || (actor?.roleCodes || []).some((r) => ['COORDINATOR', 'SALES_COORDINATOR', 'DESIGN_COORDINATOR'].includes(r));
export const fingerprintOf = (lines = []) => {
  if (!lines.length || lines.some((l) => !l.product || !l.costingRequest || !['COSTED', 'ACCEPTED'].includes(l.costingStatus) || !Number.isFinite(l.approvedPrice) || l.approvedPrice <= 0 || l.costingVersion == null || (l.bom && String(l.bom) !== String(l.costingBom)))) return null;
  return JSON.stringify(lines.map(l => [String(l._id), String(l.product), Number(l.quantity), String(l.bom || ''), String(l.costingRequest), l.costingVersion, l.approvedPrice, l.minimumPrice ?? null]).sort((a,b) => a[0].localeCompare(b[0])));
};
export function costingDecisionView(lines, history = []) {
  const fingerprint = fingerprintOf(lines);
  const last = history[history.length - 1];
  return { ready: Boolean(fingerprint), status: !fingerprint ? 'AWAITING_COSTING' : last?.fingerprint === fingerprint ? last.decision : 'PENDING', last: last ? { at: last.at, byName: last.byName, decision: last.decision, note: last.note } : null };
}
export const requestNext = (status, action) => ({
  REQUESTED: { SUBMIT: 'SUBMITTED' },
  REVISION_REQUIRED: { SUBMIT: 'SUBMITTED' },
  SUBMITTED: { ACCEPT: 'ACCEPTED', REVISE: 'REVISION_REQUIRED' },
})[status]?.[action] || null;
export const responsibleSide = (status) => status === 'SUBMITTED' ? 'SALES' : ['REQUESTED', 'REVISION_REQUIRED'].includes(status) ? 'DESIGN' : null;
