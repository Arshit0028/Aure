// Display-only helpers. Never derive or write persisted order state here.
const GOOD = new Set(['APPROVED','CONFIRMED','READY','DELIVERED','CLOSED','COMPLETED','DISPATCHED','INVOICED','DONE']);
const BAD = new Set(['CANCELLED','REJECTED','FAILED']);
const WARN = new Set(['PENDING_APPROVAL','CHANGES_REQUESTED','PARTIAL','PARTIALLY_DELIVERED','PARTIALLY_DISPATCHED','PARTIALLY_INVOICED']);
const INFO = new Set(['IN_PRODUCTION']);
const FINAL = new Set(['DELIVERED','CLOSED','COMPLETED','DISPATCHED','CANCELLED','REJECTED']);
export const statusLabel = (value) => value ? String(value).toLowerCase().replace(/_/g,' ').replace(/^./,s=>s.toUpperCase()) : 'Not recorded';
export const statusTone = (value) => GOOD.has(value)?'good':BAD.has(value)?'bad':WARN.has(value)?'warn':INFO.has(value)?'info':'neutral';
export const handoffException = (value) => ['PENDING','PARTIAL','FAILED'].includes(value);
const dateKey = (value) => {
 const date = new Date(value);
 return Number.isFinite(date.getTime()) ? date.getFullYear()*10000+(date.getMonth()+1)*100+date.getDate() : NaN;
};
export function deliveryState(order, now = new Date()) {
 if (!order.deliveryDate || !Number.isFinite(dateKey(order.deliveryDate))) return 'none';
 if (order.dispatchStatus==='DISPATCHED' || FINAL.has(order.status)) return 'settled';
 const due=dateKey(order.deliveryDate),today=dateKey(now);
 return due<today?'overdue':due===today?'today':'upcoming';
}
export function pageSummary(orders, now = new Date()) {
 return {ready:orders.filter(o=>o.status==='READY'&&o.dispatchStatus!=='DISPATCHED').length,
 dispatched:orders.filter(o=>o.dispatchStatus==='DISPATCHED').length,
 overdue:orders.filter(o=>deliveryState(o,now)==='overdue').length};
}
