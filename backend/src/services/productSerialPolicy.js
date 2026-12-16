export const sid = v => String(v?._id ?? v ?? '');
export const unitCount = q => Number.isSafeInteger(Number(q)) && Number(q) > 0 ? Number(q) : null;
export function addMonthsClamped(date, months) {
  const d = new Date(date);
  if (!date || !Number.isFinite(+d) || !Number.isInteger(months) || months < 0 || months > 1200) return null;
  const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}
export function actualDispatch(shipment) {
  if (!shipment || !['POSTED','COMPLETED'].includes(shipment.status)) return null;
  if (shipment.gateOut?.at) { const d=new Date(shipment.gateOut.at); return Number.isFinite(+d)?d:null; }
  if (shipment.serialRequiresGateOut) return null;
  if (!['IN_TRANSIT','DELAYED','AT_DESTINATION','DELIVERED'].includes(shipment.transitStatus) && shipment.status !== 'COMPLETED') return null;
  const d=shipment.dispatchedAt?new Date(shipment.dispatchedAt):null;
  return d&&Number.isFinite(+d)?d:null;
}
export function warrantyView(order, shipment, serial, now = new Date()) {
  if (serial.state === 'VOID') return { status:'VOID', start:null, end:null };
  if (order.status === 'CANCELLED') return { status:'CANCELLED', start:null, end:null };
  const start = serial.state==='SHIPPED' ? actualDispatch(shipment) : null;
  if (!start) return { status: order.status === 'CLOSED' ? 'NOT_DISPATCHED' : 'AWAITING_DISPATCH', start:null, end:null };
  if (order.status !== 'CLOSED') return { status:'AWAITING_ORDER_CLOSE', start:null, end:null };
  const months = order.warrantyMonths;
  if (months == null) return { status:'TERMS_MISSING', start:null, end:null };
  if (months === 0) return { status:'NO_WARRANTY', start:null, end:null };
  const end = addMonthsClamped(start, months);
  if (!end) return { status:'TERMS_MISSING', start:null, end:null };
  const delta = +end - +now;
  return { status: delta <= 0 ? 'EXPIRED' : delta <= 30*86400000 ? 'EXPIRING' : 'ACTIVE', start, end };
}
export function validateShipmentSerials(lines, records, trackedLines) {
  const expected = new Map();
  for (const l of lines) {
    if (!trackedLines.has(sid(l.salesOrderLine))) continue;
    let sum=0;
    for (const a of l.allocations || []) {
      const key = sid(l.salesOrderLine)+'|'+sid(a.workOrder);
      if (!unitCount(a.quantity) || !sid(a.workOrder)) return 'Serial-tracked allocations must be whole units linked to a Work Order.';
      expected.set(key,(expected.get(key)||0)+Number(a.quantity)); sum+=Number(a.quantity);
    }
    if(sum!==Number(l.quantity)) return 'Work Order allocations do not cover the shipment line.';
  }
  const found = new Map(), seen = new Set();
  for (const r of records) {
    const key = sid(r.salesOrderLine)+'|'+sid(r.workOrder);
    if (seen.has(sid(r._id)) || r.state !== 'ASSIGNED' || r.shipment || !expected.has(key)) return 'A serial is duplicated, unavailable or belongs to a different order/work order.';
    seen.add(sid(r._id)); found.set(key,(found.get(key)||0)+1);
  }
  for (const [key, count] of expected) if (found.get(key)!==count) return 'Select the exact physical serial numbers for each Work Order allocation.';
  return null;
}

/** Never guess which physical unit is on a partial shipment. Automatic selection
 * is possible only when the accepted, unreserved Quality units exactly cover
 * each Work Order allocation. */
export function qualitySerialPlan(lines, eligible, trackedLines) {
  if (!trackedLines.size) return { rows: [], issue: null };
  const expected = new Map();
  for (const l of lines) {
    if (!trackedLines.has(sid(l.salesOrderLine))) continue;
    for (const a of l.allocations || []) {
      const key = sid(l.salesOrderLine)+'|'+sid(a.workOrder);
      expected.set(key,(expected.get(key)||0)+Number(a.quantity));
    }
  }
  const rows = [];
  for (const [key, qty] of expected) {
    const candidates = eligible.filter(r=>sid(r.salesOrderLine)+'|'+sid(r.workOrder)===key);
    if (candidates.length < qty) return {rows:[],issue:'Quality must confirm the exact serials on an accepted final PDI for every allocated unit.'};
    if (candidates.length > qty) return {rows:[],issue:'This partial shipment has more Quality-confirmed units than planned. Confirm which physical units will ship once before invoicing.'};
    rows.push(...candidates);
  }
  return {rows,issue:validateShipmentSerials(lines,rows,trackedLines)};
}
