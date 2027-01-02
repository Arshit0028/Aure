import { customerFilter } from '../customerPlant.js';
import mongoose from 'mongoose';
import { envelope, sendAndLog, senderFor, isEmail, getSettings, mergeRecipients } from './mailCentre.js';
import { recordAudit } from '../audit.js';
import { textToHtml } from '../salesEmail.js';
import { allowedFloors } from '../../tenancy/shopfloorPolicy.js';
import { expand, withImplied } from '../../utils/permissions.js';
import { isNationalPlant } from '../nationalIdentity.js';
import { plantAllows } from '../notifications/audiencePolicy.js';

/**
 * Document mail (round 122) — the documents the ERP can mail, beyond the quotation, the proforma
 * and the purchase order that had their own paths before:
 *
 *   SO_CUSTOMER      Order acknowledgement to the customer, with the sales order PDF.
 *   SO_SHOPFLOOR     The order's details to the shop floor(s) that build it — no prices.
 *   SALES_INVOICE    A posted tax invoice to the customer, with the invoice PDF.
 *   SHIPMENT_DISPATCHED  "Your goods have left": vehicle, LR, lines, challan / invoice PDF.
 *   SHIPMENT_DELIVERED   "Your goods were delivered": received by, when. Also sent on its own when
 *                        Dispatch confirms the delivery and ticks "email the customer" (default on).
 *   RFQ              The enquiry to one supplier — lines, quantities, due date; no prices.
 *
 * Every one leaves from the signed-in person's own Gmail (mailCentre.envelope refuses a sender who
 * cannot send yet, with the reason), is written to Mail history first, and carries the "Sent by"
 * line. What the person types is plain text: it is escaped and its line breaks kept. The document's
 * details (lines, transport…) are added below it by the ERP from the record itself, so the figures
 * in the mail are the record's and cannot be typed over.
 *
 * Access is the document's own: the routes live on each document's router, behind its guards.
 */

const M = (n) => mongoose.model(n);
const S = (v) => String(v?._id || v || '');
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fileName = (n) => `${String(n || 'document').replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`;
const day = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '');
const dayTime = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');
const qty = (n) => (n == null || n === '' ? '' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 3 }));
const money = (n, cur = 'INR') => new Intl.NumberFormat('en-IN', { style: 'currency', currency: cur || 'INR' }).format(Number(n) || 0);
const uniq = (list) => [...new Set(list.filter(Boolean).map((a) => String(a).trim().toLowerCase()).filter((a) => isEmail(a)))];

/* ------------------------------------------------------------------ *
 * Shared rendering
 * ------------------------------------------------------------------ */

/* Plain text as mail HTML — one helper for every document mail (services/salesEmail.js). */
export { textToHtml };

const CELL = 'padding:7px 9px;border:1px solid #E2E8F0;font-size:13px;vertical-align:top;text-align:left';
const HEAD = `${CELL};background:#F8FAFC;font-size:11.5px;color:#475569;text-transform:uppercase;letter-spacing:.03em`;

/** A titled key/value block. Rows with no value are left out. Pure. */
export function factsHtml(title, rows) {
  const r = rows.filter(([, v]) => v != null && String(v).trim() !== '');
  if (!r.length) return '';
  return `<div style="margin:18px 0 6px;font-size:12px;font-weight:700;color:#334155;text-transform:uppercase;letter-spacing:.04em">${esc(title)}</div>
<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%">${r.map(([k, v]) => `<tr><td style="${CELL};width:34%;color:#64748B">${esc(k)}</td><td style="${CELL};color:#0F172A;white-space:pre-line">${esc(v)}</td></tr>`).join('')}</table>`;
}

/** A titled table; `cols` = [[header, key, align?]]. Pure. */
export function tableHtml(title, cols, rows) {
  if (!rows.length) return '';
  return `<div style="margin:18px 0 6px;font-size:12px;font-weight:700;color:#334155;text-transform:uppercase;letter-spacing:.04em">${esc(title)}</div>
<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%"><tr>${cols.map(([h, , a]) => `<th style="${HEAD}${a ? `;text-align:${a}` : ''}">${esc(h)}</th>`).join('')}</tr>
${rows.map((row) => `<tr>${cols.map(([, k, a]) => `<td style="${CELL}${a ? `;text-align:${a}` : ''};white-space:pre-line">${esc(row[k])}</td>`).join('')}</tr>`).join('')}</table>`;
}

/** The internal mails' frame (shop floor, RFQ): no letterhead, just readable type. */
const plainFrame = (inner) => `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#0F172A;max-width:760px">${inner}</div>`;

/** Earlier mails of a document, newest first — shown in the composer. */
async function earlier(entityType, entityId, templateCode) {
  const f = { entityType, entityId };
  if (templateCode) f.templateCode = Array.isArray(templateCode) ? { $in: templateCode } : templateCode;
  const rows = await M('EmailLog').find(f).sort({ createdAt: -1 }).limit(12)
    .select('number to cc subject status sentAt createdAt templateCode error fromAddress').populate('sentBy', 'name').lean();
  return rows.map((r) => ({ _id: r._id, number: r.number, to: r.to, cc: r.cc, subject: r.subject, status: r.status, at: r.sentAt || r.createdAt, by: r.sentBy?.name || r.fromAddress || '', error: r.status === 'FAILED' ? r.error : undefined, templateCode: r.templateCode }));
}

/** What the person sent, checked before anything is rendered or logged. */
function readMessage(body = {}) {
  const subject = String(body.subject || '').trim().slice(0, 200);
  if (!subject) throw E(400, 'Add a subject.', 'NO_SUBJECT');
  const to = Array.isArray(body.to) ? body.to : String(body.to || '').split(/[,;\s]+/);
  if (!to.filter((x) => String(x || '').trim()).length) throw E(400, 'Add at least one recipient.', 'NO_RECIPIENT');
  const text = String(body.body ?? '').slice(0, 20000);
  return { to, cc: body.cc || [], bcc: body.bcc || [], subject, text };
}

const sendError = (err) => {
  if (err?.expose) return err;
  return E(502, String(err?.message || 'The mail could not be sent.').replace(/^Email could not be sent: /, 'The mail could not be sent: '), 'SEND_FAILED');
};

/* ------------------------------------------------------------------ *
 * Sales order
 * ------------------------------------------------------------------ */

async function loadOrder(id) {
  if (!mongoose.isValidObjectId(S(id))) throw E(404, 'Sales order not found.', 'NOT_FOUND');
  const o = await M('SalesOrder').findById(id)
    .populate('customer', 'name code gstin email phone contactPerson billingAddress shippingAddress city state stateCode pincode country salesOwner')
    .populate('lead', 'number companyName email contactName contacts billingAddress shippingAddress')
    .populate('lines.item', 'sku name hsnCode category subCategory specSheet')
    .populate('lines.uom', 'code name')
    .populate('owner', 'name email phone designation')
    .lean();
  if (!o) throw E(404, 'Sales order not found.', 'NOT_FOUND');
  return o;
}

const lineName = (l) => l.productName || l.item?.name || l.description || 'Item';
const lineCode = (l) => l.productCode || l.item?.sku || '';

async function orderContext(o) {
  const [{ default: qo }, { isConfirmed }] = await Promise.all([import('../quotationOrders.js'), import('../salesOrderLifecycle.js')]);
  const d = qo.resolveDelivery({ own: o.shippingAddress, lead: o.lead, customer: o.customer });
  return { delivery: d?.text || '', confirmed: isConfirmed(o) };
}

/** The order's facts and lines, as the mail shows them. `prices` false for the shop floor. Pure. */
export function orderDetailsHtml(o, { delivery = '', confirmed = false, prices = true, floors = null } = {}) {
  const facts = factsHtml('Order', [
    ['Sales order', o.number],
    ['Order date', day(o.date || o.createdAt)],
    ['Customer', [o.customer?.name, o.customer?.code ? `(${o.customer.code})` : ''].filter(Boolean).join(' ')],
    ['Customer PO', [o.customerPoNumber, o.customerPoDate ? `dated ${day(o.customerPoDate)}` : ''].filter(Boolean).join(' ')],
    ['Delivery promised', day(o.promisedDate)],
    ['Deliver to', delivery],
    ['Status', confirmed ? 'Confirmed' : `${String(o.status || 'DRAFT').toLowerCase().replace(/_/g, ' ')} — not confirmed yet`],
    ['Sales contact', [o.owner?.name, o.owner?.phone].filter(Boolean).join(' · ')],
  ]);
  const rows = (o.lines || []).map((l, i) => ({
    n: i + 1,
    product: [lineName(l), lineCode(l) ? `Code: ${lineCode(l)}` : '', l.voltageRatio ? `Voltage ratio: ${l.voltageRatio}` : '',
      l.description && l.description !== lineName(l) ? l.description : '',
      ...(Array.isArray(l.specSheet) ? l.specSheet.filter((s) => s?.label && s?.value).slice(0, 12).map((s) => `${s.label}: ${s.value}`) : [])].filter(Boolean).join('\n'),
    floor: floors ? floors(l) : '',
    qty: qty(l.quantity),
    uom: l.uom?.code || '',
    rate: prices ? money(l.rate, o.currency) : '',
    total: prices ? money(l.lineTotal, o.currency) : '',
  }));
  const cols = [['#', 'n', 'right'], ['Product', 'product'], ...(floors ? [['Shop floor', 'floor']] : []), ['Qty', 'qty', 'right'], ['Unit', 'uom'],
    ...(prices ? [['Rate', 'rate', 'right'], ['Amount', 'total', 'right']] : [])];
  const totals = prices ? factsHtml('Value', [['Taxable value', money(o.taxableValue ?? o.subTotal, o.currency)], ['Tax', money(o.taxTotal, o.currency)], ['Order total', money(o.grandTotal, o.currency)]]) : '';
  const remarks = o.remarks ? factsHtml('Remarks', [['Remarks', o.remarks]]) : '';
  return `${facts}${tableHtml('Lines', cols, rows)}${totals}${remarks}`;
}

/** Sendable to the customer: approved or confirmed, not cancelled. Pure. */
export function orderAckState(o, confirmed) {
  if (['CANCELLED', 'REJECTED'].includes(o.status)) return { sendable: false, reason: `${o.number} is ${String(o.status).toLowerCase()}.` };
  if (confirmed || o.status === 'APPROVED') return { sendable: true };
  return { sendable: false, reason: `${o.number} is ${String(o.status || 'draft').toLowerCase().replace(/_/g, ' ')} — the acknowledgement goes to the customer once the order is approved or confirmed.` };
}

async function orderPdf(o, actor) {
  const { renderSalesPdf } = await import('../pdf/documentPdf.js');
  const { protectPdf } = await import('../pdf/protect.js');
  const buf = await renderSalesPdf({ kind: 'SALES_ORDER', doc: { ...o, dueDate: o.promisedDate } });
  return protectPdf(buf, { kind: 'SALES_ORDER', number: o.number, plant: o.plant, actor, channel: 'EMAIL' });
}

function customerRecipients(o) {
  const lead = o.lead || {};
  const contacts = Array.isArray(lead.contacts) ? lead.contacts : [];
  const primary = uniq([o.customer?.email]);
  const suggestions = [
    ...primary.map((email) => ({ email, name: o.customer?.contactPerson || o.customer?.name || '', why: 'Customer' })),
    ...uniq([lead.email, ...contacts.map((c) => c.email)]).filter((e) => !primary.includes(e)).map((email) => ({ email, name: contacts.find((c) => String(c.email || '').toLowerCase() === email)?.name || lead.contactName || '', why: 'Lead contact' })),
  ];
  return { to: primary.length ? primary : suggestions.slice(0, 1).map((s) => s.email), suggestions };
}

export async function composeOrderAck(id, actor) {
  const o = await loadOrder(id);
  const ctx = await orderContext(o);
  const state = orderAckState(o, ctx.confirmed);
  const r = customerRecipients(o);
  const ownerCc = uniq([o.owner?.email]).filter((e) => e !== String(actor?.email || '').toLowerCase());
  return {
    kind: 'SO_CUSTOMER', title: `Email ${o.number} to the customer`, number: o.number,
    sendable: state.sendable, blockedReason: state.reason || null,
    to: r.to, cc: ownerCc, suggestions: [...r.suggestions, ...ownerCc.map((email) => ({ email, name: o.owner?.name, why: 'Sales owner' }))],
    subject: `Order acknowledgement — ${o.number}${o.customerPoNumber ? ` (your PO ${o.customerPoNumber})` : ''}`,
    body: `Dear ${o.customer?.contactPerson || o.customer?.name || 'Sir / Madam'},\n\nThank you for your order${o.customerPoNumber ? ` ${o.customerPoNumber}` : ''}. We confirm it as our sales order ${o.number}${o.promisedDate ? `, for delivery by ${day(o.promisedDate)}` : ''}. The order is attached; the lines are also listed below.\n\nPlease check the details and let us know of any change.\n\nRegards,\n${actor?.name || ''}`,
    attachments: [fileName(o.number)],
    details: orderDetailsHtml(o, { ...ctx, prices: true }),
    notes: ctx.confirmed ? [] : ['This order is not confirmed yet.'],
    history: await earlier('SalesOrder', o._id, 'SO_ACK'),
  };
}

export async function sendOrderAck({ id, body, actor }) {
  const o = await loadOrder(id);
  const ctx = await orderContext(o);
  const state = orderAckState(o, ctx.confirmed);
  if (!state.sendable) throw E(409, state.reason, 'NOT_SENDABLE');
  const m = readMessage(body);
  const env = await envelope({actor,to:m.to,cc:m.cc,bcc:m.bcc,plant:o.plant});
  if (!m.text.trim()) m.text = (await composeOrderAck(o._id, actor)).body;
  const pdf = await orderPdf(o, actor);
  const { sendDocumentEmail } = await import('../salesEmail.js');
  try {
    const log = await sendDocumentEmail({
      entityType: 'SalesOrder', entity: { _id: o._id, number: o.number, plant:o.plant, lead: o.lead?._id || o.lead, customer: o.customer?._id || o.customer },
      to: env.to, cc: env.cc, bcc: m.bcc, subject: m.subject,
      bodyHtml: `${textToHtml(m.text)}${orderDetailsHtml(o, { ...ctx, prices: true })}`,
      bodyText: m.text, templateCode: 'SO_ACK', actor,
      attachments: [{ filename: fileName(o.number), content: pdf, contentType: 'application/pdf', source: 'GENERATED_PDF' }],
    });
    return { sent: true, log: { _id: log._id, number: log.number, status: log.status }, to: log.to, cc: log.cc };
  } catch (err) { throw sendError(err); }
}

/* --------------------------- Shop floor --------------------------- */

const PRODUCTION_ROLES = ['PRODUCTION_PLANNER', 'PRODUCTION_OPERATOR', 'PRODUCTION_MANAGER'];
const PRODUCTION_PERMS = ['production.update', 'production.approve', 'production.create'];
const mailable = (e) => isEmail(String(e || '')) && !/\.invalid$/i.test(String(e));

/**
 * The people who build an order — chosen by the same rules that decide who sees its work orders
 * (tenancy/shopfloorPolicy.allowedFloors, and plant access as notifications/recipients.js applies it):
 *
 *   - active, with a mail address, and doing production work (a production role, or a production
 *     write permission);
 *   - on one of the order's floors: the floors set on them in Setup › Users. A production-role person
 *     with no floor set sees no floor's work, so is not mailed — they are returned in `noFloor` for the
 *     window to name. Someone with production permissions but no floor role and no floors sees every
 *     floor, and is mailed as "every floor";
 *   - administrators and management only where floors are set on them (they see everything otherwise,
 *     and an order mail to every manager is noise);
 *   - allowed in the order's plant (their plant access record, or a role that sees every plant).
 *
 * Pure over what it is given; tested. `access` maps a user id to their UserPlantAccess record.
 */
export function floorPeople(users, { floors, plant, excludeId, access = new Map(), unrestricted = [] } = {}) {
  const want = new Set(floors || []);
  const people = []; const noFloor = [];
  for (const u of users || []) {
    if (!u || u.isActive === false || u.deletedAt || S(u._id) === S(excludeId) || !mailable(u.email)) continue;
    const roles = (u.roles || []).filter((r) => r && typeof r === 'object');
    const roleCodes = roles.map((r) => String(r.code || '').toUpperCase());
    const permissionSet = withImplied(expand([...(u.extraPermissions || []), ...roles.flatMap((r) => r.permissions || [])]));
    for (const p of u.deniedPermissions || []) permissionSet.delete(p);
    const manager = roleCodes.some((c) => ['ADMIN', 'MANAGEMENT'].includes(c)) || permissionSet.has('admin.update');
    const production = roleCodes.some((c) => PRODUCTION_ROLES.includes(c)) || PRODUCTION_PERMS.some((p) => permissionSet.has(p));
    if (!production) continue;
    if (plant && !permissionSet.has('admin.update') && !plantAllows(access.get(S(u._id)), roleCodes, plant, unrestricted)) continue;
    const configured = Array.isArray(u.shopfloors) ? [...new Set(u.shopfloors.map((x) => String(x).trim().toUpperCase()))] : [];
    const allowed = manager ? configured : allowedFloors({ ...u, roleCodes, permissionSet });
    if (Array.isArray(allowed) && !allowed.length) {
      if (!manager) noFloor.push({ _id: u._id, name: u.name, email: String(u.email).toLowerCase() });
      continue;
    }
    const matches = allowed === null ? [...want] : allowed.filter((f) => want.has(f));
    if (!matches.length) continue;
    people.push({ _id: u._id, name: u.name, email: String(u.email).toLowerCase(), floors: matches, everyFloor: allowed === null, roles: roleCodes });
  }
  const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));
  return { people: people.sort((a, b) => Number(a.everyFloor) - Number(b.everyFloor) || byName(a, b)), noFloor: noFloor.sort(byName) };
}

async function floorsOfOrder(o) {
  const { shopfloorOf, shopfloorPlantIds } = await import('../shopfloors.js');
  const owners = await shopfloorPlantIds();
  const byLine = new Map((o.lines || []).map((l) => [S(l._id), shopfloorOf(l.item, owners)]));
  const floors = [...new Map([...byLine.values()].map((f) => [f.key, f])).values()];
  return { floors, of: (l) => byLine.get(S(l._id))?.label || 'Other' };
}

async function floorUsers(o, floors, actor) {
  const users = await M('User').find({ isActive: { $ne: false }, deletedAt: null })
    .select('name email roles extraPermissions deniedPermissions shopfloors isActive')
    .populate('roles', 'code permissions').limit(5000).lean();
  const plant = o.plant?._id || o.plant || null;
  const [{ unrestrictedRoles }, records] = await Promise.all([
    import('../../tenancy/plantScope.js'),
    plant && M('UserPlantAccess') ? M('UserPlantAccess').find({ user: { $in: users.map((u) => u._id) } }).lean() : [],
  ]);
  return floorPeople(users, {
    floors: floors.map((f) => f.key), plant, excludeId: actor?._id,
    access: new Map(records.map((a) => [S(a.user), a])), unrestricted: unrestrictedRoles(),
  });
}

export async function composeOrderShopfloor(id, actor) {
  const o = await loadOrder(id);
  const ctx = await orderContext(o);
  const { floors, of } = await floorsOfOrder(o);
  const { people, noFloor } = await floorUsers(o, floors, actor);
  const blocked = o.status === 'CANCELLED' ? `${o.number} is cancelled.` : !(o.lines || []).length ? `${o.number} has no lines.` : null;
  const floorNames = floors.map((f) => f.label).join(', ') || 'Other';
  const notes = [];
  if (!ctx.confirmed) notes.push('Not confirmed yet — the mail says so. It is for planning; production starts from the released work order.');
  if (!people.length) notes.push(`No production user with an e-mail address is set up for ${floorNames}. Type the addresses, or set people's shop floors in Setup › Users.`);
  if (noFloor.length) {
    const names = noFloor.slice(0, 6).map((p) => p.name || p.email).join(', ');
    notes.push(`Not suggested — no shop floor set in Setup › Users, so they do not see any floor's work: ${names}${noFloor.length > 6 ? ` and ${noFloor.length - 6} more` : ''}.`);
  }
  return {
    kind: 'SO_SHOPFLOOR', title: `Send ${o.number} to the shop floor`, number: o.number,
    sendable: !blocked, blockedReason: blocked,
    to: people.map((p) => p.email), cc: [],
    suggestions: people.map((p) => ({ email: p.email, name: p.name, why: p.everyFloor ? 'Production — every floor' : `Production — ${p.floors.map((k) => floors.find((f) => f.key === k)?.label || k).join(', ')}` })),
    floors: floors.map((f) => ({ key: f.key, label: f.label })),
    subject: `New order ${o.number} — ${o.customer?.name || ''}${floors.length ? ` — ${floorNames}` : ''}`.trim(),
    body: `Hello team,\n\nSales order ${o.number} for ${o.customer?.name || 'the customer'} has been ${ctx.confirmed ? 'confirmed' : 'punched'}${o.promisedDate ? `; delivery is promised for ${day(o.promisedDate)}` : ''}. The products and quantities are below.\n\n${ctx.confirmed ? 'Please plan for it. Work starts from the released work order.' : 'It is not confirmed yet — for your planning only. Work starts from the released work order.'}\n\nRegards,\n${actor?.name || ''}`,
    attachments: [],
    details: orderDetailsHtml(o, { ...ctx, prices: false, floors: of }),
    notes,
    history: await earlier('SalesOrder', o._id, 'SO_SHOPFLOOR'),
  };
}

export async function sendOrderShopfloor({ id, body, actor }) {
  const o = await loadOrder(id);
  if (o.status === 'CANCELLED') throw E(409, `${o.number} is cancelled.`, 'NOT_SENDABLE');
  if (!(o.lines || []).length) throw E(409, `${o.number} has no lines.`, 'NOT_SENDABLE');
  const ctx = await orderContext(o);
  const { of } = await floorsOfOrder(o);
  const m = readMessage(body);
  const env = await envelope({actor,to:m.to,cc:m.cc,bcc:m.bcc,plant:o.plant});
  if (!m.text.trim()) m.text = (await composeOrderShopfloor(o._id, actor)).body;
  const html = plainFrame(`${textToHtml(m.text)}${orderDetailsHtml(o, { ...ctx, prices: false, floors: of })}`);
  const log = await sendAndLog({ actor, env, subject: m.subject, html, entityType: 'SalesOrder', entityId: o._id, entityNumber: o.number, templateCode: 'SO_SHOPFLOOR', plant: o.plant });
  await recordAudit({ action: 'SEND', module: 'sales', entityType: 'SalesOrder', entityId: o._id, entityNumber: o.number, actor, message: `Order details mailed to the shop floor: ${env.to.join(', ')}${env.cc.length ? ` cc ${env.cc.join(', ')}` : ''}` }).catch(() => {});
  return { sent: true, log: { _id: log._id, number: log.number, status: log.status }, to: env.to, cc: env.cc };
}


// Internal dispatch mail is coordination only, never a shipment or release decision.
// Suggested internal contacts must cover all floors; the sender can choose other recipients.
export function dispatchPeople(users,{floors,plant,division,access=new Map(),divisionAccess=new Map(),unrestricted=[],excludeId}={}){
 const out=[];
 if(!plant||!division||!floors?.length)return out;
 for(const u of users||[]){
  if(u.isActive===false||u.deletedAt||S(u._id)===S(excludeId)||!mailable(u.email)||/@factory\.local$/i.test(u.email))continue;
  const roles=(u.roles||[]).filter(r=>r&&typeof r==='object'),roleCodes=roles.map(r=>String(r.code||'').toUpperCase());
  if(roleCodes.some(c=>['ADMIN','MANAGEMENT'].includes(c)))continue;
  const permissionSet=withImplied(expand([...(u.extraPermissions||[]),...roles.flatMap(r=>r.permissions||[])]));
  for(const p of u.deniedPermissions||[])permissionSet.delete(p);
  const teams=['production','quality','dispatch'].filter(team=>permissionSet.has(team+'.read')&&[team+'.create',team+'.update',team+'.approve',team+'.post'].some(p=>permissionSet.has(p)));
  if(!teams.length||!plantAllows(access.get(S(u._id)),roleCodes,plant,unrestricted))continue;
  const div=divisionAccess.get(S(u._id));
  if(!div?.all&&![...(div?.own||[]),...(div?.granted||[])].includes(division))continue;
  const allowed=allowedFloors({...u,roleCodes,permissionSet});
  if(allowed!==null&&!floors.every(k=>allowed.includes(k)))continue;
  if(teams.includes('production')&&!(u.shopfloors||[]).length)continue;
  out.push({email:String(u.email).trim().toLowerCase(),name:u.name,teams});
 }
 return out;
}
export function dispatchMailState(o,confirmed){
 if(!confirmed||['CANCELLED','REJECTED','CLOSED','DELIVERED','COMPLETED'].includes(o.status)||o.dispatchStatus==='DISPATCHED'||!(o.lines||[]).length)return {sendable:false,reason:'Only a confirmed, open order with outstanding dispatch and order lines can be coordinated.'};
 return {sendable:true};
}
export function validateDispatchRecipients(body){
 return mergeRecipients(body);
}
async function dispatchDraft(id,actor){
 const o=await loadOrder(id),ctx=await orderContext(o),{floors,of}=await floorsOfOrder(o);
 const users=await M('User').find({isActive:{$ne:false},deletedAt:null}).select('name email roles extraPermissions deniedPermissions shopfloors isActive').populate('roles','code permissions').limit(5000).lean();
 const plant=o.plant?._id||o.plant;
 const [{unrestrictedRoles},{userDivisions},records]=await Promise.all([import('../../tenancy/plantScope.js'),import('../../tenancy/divisionScope.js'),plant?M('UserPlantAccess').find({user:{$in:users.map(u=>u._id)}}).lean():[]]);
 const divisions=new Map(await Promise.all(users.map(async u=>[S(u._id),await userDivisions(u)])));
 const people=dispatchPeople(users,{floors:floors.map(f=>f.key),plant,division:o.division,access:new Map(records.map(a=>[S(a.user),a])),divisionAccess:divisions,unrestricted:unrestrictedRoles(),excludeId:actor?._id});
 const state=dispatchMailState(o,ctx.confirmed);
 const blocked=state.reason||null;
 const {formatAddress}=await import('../partyAddress.js');
 const {default:qo}=await import('../quotationOrders.js');
 const billing=formatAddress(o.billingAddress||qo.resolveBilling({lead:o.lead,customer:o.customer}));
 const details=factsHtml('Dispatch coordination',[['Bill To',billing],['Ship To',ctx.delivery],['Current dispatch state',o.dispatchStatus],['Requested delivery date',day(o.deliveryDate||o.promisedDate)]])+orderDetailsHtml({...o,remarks:null},{...ctx,prices:false,floors:of});
 return {o,people,draft:{kind:'SO_DISPATCH_COORDINATION',title:'Dispatch coordination — '+o.number,number:o.number,sendable:!blocked,blockedReason:blocked,to:people.map(p=>p.email),cc:[],suggestions:people.map(p=>({email:p.email,name:p.name,why:p.teams.join(' / ')})),subject:'Dispatch coordination — '+o.number+' — '+(o.customer?.name||''),body:'Hello Production, Quality and Dispatch teams,\n\nPlease coordinate readiness, quality clearance and dispatch planning for '+o.number+'. Confirm the remaining quantities and delivery address before preparing the shipment. Follow the existing ERP release, quality and dispatch approvals. This email is not authorization to ship.\n\nRegards,\n'+(actor?.name||''),details,attachments:[],notes:['Choose any valid email address. Suggested internal contacts are optional. Review recipients before sending: the email contains order and delivery details. No commercial rates or totals are included. The mail does not change dispatch status or release goods.'],history:await earlier('SalesOrder',o._id,'SO_DISPATCH_COORDINATION')}};
}
export async function composeOrderDispatch(id,actor){return (await dispatchDraft(id,actor)).draft;}
export async function sendOrderDispatch({id,body,actor}){
 const {o,draft}=await dispatchDraft(id,actor);
 if(!draft.sendable)throw E(409,draft.blockedReason,'NOT_SENDABLE');
 const m=readMessage(body);
 validateDispatchRecipients(m);
 const env=await envelope({actor,to:m.to,cc:m.cc,bcc:m.bcc,plant:o.plant});
 const html=plainFrame(textToHtml(m.text.trim()||draft.body)+draft.details);
 const log=await sendAndLog({actor,env,subject:m.subject,html,entityType:'SalesOrder',entityId:o._id,entityNumber:o.number,templateCode:'SO_DISPATCH_COORDINATION',plant:o.plant});
 await recordAudit({action:'SEND',module:'sales',entityType:'SalesOrder',entityId:o._id,entityNumber:o.number,actor,message:'Dispatch coordination mail sent: '+env.to.join(', ')}).catch(()=>{});
 return {sent:true,log:{_id:log._id,number:log.number,status:log.status},to:env.to,cc:env.cc};
}

/* ------------------------------------------------------------------ *
 * Sales invoice
 * ------------------------------------------------------------------ */

async function invoiceContext(id) {
  const si = (await import('../salesInvoicing.js')).default;
  const view = await si.invoiceView(id);
  const inv = await M('SalesInvoice').findById(id).select('customer salesOrder status number plant').setOptions({ skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true }).lean();
  const [customer, so] = await Promise.all([
    inv?.customer ? M('Customer').findOne(customerFilter(inv.customer, inv.plant)).select('name email contactPerson salesOwner').setOptions({ skipPlantScope: true }).lean() : null,
    inv?.salesOrder ? M('SalesOrder').findById(inv.salesOrder).select('number lead owner').populate('owner', 'name email').lean().catch(() => null) : null,
  ]);
  return { view, inv, customer, so };
}

export function invoiceState(view) {
  if (!view) return { sendable: false, reason: 'Invoice not found.' };
  if (view.status !== 'POSTED') return { sendable: false, reason: `${view.number} is ${String(view.status).toLowerCase()} — only a posted tax invoice is mailed.` };
  return { sendable: true };
}

function invoiceDetailsHtml(view) {
  const p = view.payment || {};
  return factsHtml('Invoice', [
    ['Tax invoice', view.number],
    ['Date', day(view.date)],
    ['Sales order', view.salesOrderNumber],
    ['Customer PO', [view.customerPoNumber, view.customerPoDate ? `dated ${day(view.customerPoDate)}` : ''].filter(Boolean).join(' ')],
    ['Shipment', view.shipmentNumber],
    ['Invoice value', p.total != null ? money(p.total) : ''],
    ['Advance adjusted', p.advanceAdjusted ? money(p.advanceAdjusted) : ''],
    ['Balance payable', p.balance != null ? money(p.balance) : ''],
    ['Due date', day(p.dueDate)],
  ]);
}

async function invoicePdf(view, actor) {
  const [{ loadLetterhead }, { renderTaxInvoice }, { protectPdf }] = await Promise.all([
    import('../companySettings.js'), import('../pdf/taxInvoicePdf.js'), import('../pdf/protect.js'),
  ]);
  const lh = await loadLetterhead({ plant: view.plant, documentLabel: view.number });
  /* The original for the recipient only — the duplicate and triplicate are for the transporter and us. */
  return protectPdf(await renderTaxInvoice(lh, view, { copies: 1 }), { kind: 'SALES_INVOICE', number: view.number, plant: view.plant, actor, channel: 'EMAIL' });
}

export async function composeInvoice(id, actor) {
  const { view, customer, so } = await invoiceContext(id);
  const state = invoiceState(view);
  const to = uniq([customer?.email]);
  const cc = uniq([so?.owner?.email]).filter((e) => e !== String(actor?.email || '').toLowerCase());
  return {
    kind: 'SALES_INVOICE', title: `Email ${view.number} to the customer`, number: view.number,
    sendable: state.sendable, blockedReason: state.reason || null,
    to, cc, suggestions: [...to.map((email) => ({ email, name: customer?.contactPerson || customer?.name, why: 'Customer' })), ...cc.map((email) => ({ email, name: so?.owner?.name, why: 'Sales owner' }))],
    subject: `Tax invoice ${view.number}${view.salesOrderNumber ? ` — order ${view.salesOrderNumber}` : ''}`,
    body: `Dear ${customer?.contactPerson || customer?.name || 'Sir / Madam'},\n\nPlease find attached our tax invoice ${view.number}${view.salesOrderNumber ? ` against order ${view.salesOrderNumber}` : ''}${view.customerPoNumber ? ` (your PO ${view.customerPoNumber})` : ''}.${view.payment?.balance ? ` The balance payable is ${money(view.payment.balance)}${view.payment.dueDate ? `, due by ${day(view.payment.dueDate)}` : ''}.` : ''}\n\nRegards,\n${actor?.name || ''}`,
    attachments: [fileName(view.number)],
    details: invoiceDetailsHtml(view),
    notes: [],
    history: await earlier('SalesInvoice', view._id || id, 'INVOICE_SEND'),
  };
}

export async function sendInvoice({ id, body, actor }) {
  const { view, inv, so } = await invoiceContext(id);
  const state = invoiceState(view);
  if (!state.sendable) throw E(409, state.reason, 'NOT_SENDABLE');
  const m = readMessage(body);
  const env = await envelope({actor,to:m.to,cc:m.cc,bcc:m.bcc,plant:view.plant});
  if (!m.text.trim()) m.text = (await composeInvoice(id, actor)).body;
  const pdf = await invoicePdf(view, actor);
  const { sendDocumentEmail } = await import('../salesEmail.js');
  try {
    const log = await sendDocumentEmail({
      entityType: 'SalesInvoice', entity: { _id: inv?._id || id, number: view.number, plant:view.plant, lead: so?.lead, customer: inv?.customer },
      to: env.to, cc: env.cc, bcc: m.bcc, subject: m.subject,
      bodyHtml: `${textToHtml(m.text)}${invoiceDetailsHtml(view)}`, bodyText: m.text, templateCode: 'INVOICE_SEND', actor,
      attachments: [{ filename: fileName(view.number), content: pdf, contentType: 'application/pdf', source: 'GENERATED_PDF' }],
    });
    return { sent: true, log: { _id: log._id, number: log.number, status: log.status }, to: log.to, cc: log.cc };
  } catch (err) { throw sendError(err); }
}

/* ------------------------------------------------------------------ *
 * Shipment — dispatched / delivered
 * ------------------------------------------------------------------ */

async function loadShipmentForMail(id) {
  if (!mongoose.isValidObjectId(S(id))) throw E(404, 'Shipment not found.', 'NOT_FOUND');
  const sh = await M('Shipment').findById(id).populate('customer', 'name code email contactPerson salesOwner').lean();
  if (!sh) throw E(404, 'Shipment not found.', 'NOT_FOUND');
  const [so, inv] = await Promise.all([
    sh.salesOrder ? M('SalesOrder').findById(sh.salesOrder).select('number customerPoNumber customerPoDate lead owner plant').populate('owner', 'name email').populate('lead', 'email contacts contactName').lean().catch(() => null) : null,
    sh.salesInvoice ? M('SalesInvoice').findById(sh.salesInvoice).select('number status').setOptions({ skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true }).lean() : null,
  ]);
  return { sh, so, inv };
}

const MODE = { TRANSPORTER: 'Transporter', OWN_VEHICLE: 'Own vehicle', CUSTOMER_PICKUP: 'Customer pick-up' };

export function shipmentDetailsHtml(sh, { so = null, inv = null, delivered = false } = {}) {
  const facts = factsHtml(delivered ? 'Delivery' : 'Dispatch', [
    ['Shipment', sh.number],
    ['Sales order', sh.salesOrderNumber || so?.number],
    ['Your PO', [so?.customerPoNumber, so?.customerPoDate ? `dated ${day(so.customerPoDate)}` : ''].filter(Boolean).join(' ')],
    ['Tax invoice', inv?.status === 'POSTED' ? inv.number : ''],
    ['Delivery challan', sh.challanNumber],
    ['Dispatched on', dayTime(sh.dispatchedAt || sh.gateOut?.at || sh.postedAt)],
    ['Mode', MODE[sh.mode] || ''],
    ['Transporter', sh.transporter],
    ['Vehicle', sh.vehicleNumber],
    ['Driver', [sh.driverName, sh.driverPhone].filter(Boolean).join(' · ')],
    ['LR', [sh.lrNumber, sh.lrDate ? `dated ${day(sh.lrDate)}` : ''].filter(Boolean).join(' ')],
    ['E-way bill', sh.ewayBillNumber],
    ...(delivered ? [['Delivered on', dayTime(sh.deliveredAt || sh.acknowledgement?.at)], ['Received by', sh.acknowledgement?.name], ['Remarks', sh.acknowledgement?.remarks]] : []),
  ]);
  const rows = (sh.lines || []).map((l, i) => ({ n: i + 1, product: [l.name, l.sku ? `Code: ${l.sku}` : ''].filter(Boolean).join('\n'), qty: qty(l.quantity), uom: l.uom || '' }));
  return `${facts}${tableHtml('Goods', [['#', 'n', 'right'], ['Product', 'product'], ['Qty', 'qty', 'right'], ['Unit', 'uom']], rows)}`;
}

function shipmentRecipients(sh, so, actor) {
  const to = uniq([sh.customer?.email]);
  const leadMails = uniq([so?.lead?.email, ...((so?.lead?.contacts || []).map((c) => c.email))]).filter((e) => !to.includes(e));
  const cc = uniq([so?.owner?.email]).filter((e) => e !== String(actor?.email || '').toLowerCase() && !to.includes(e));
  return {
    to: to.length ? to : leadMails.slice(0, 1), cc,
    suggestions: [...to.map((email) => ({ email, name: sh.customer?.contactPerson || sh.customer?.name, why: 'Customer' })),
      ...leadMails.map((email) => ({ email, name: so?.lead?.contactName || '', why: 'Lead contact' })),
      ...cc.map((email) => ({ email, name: so?.owner?.name, why: 'Sales owner' }))],
  };
}

export function shipmentState(sh, kind) {
  if (kind === 'SHIPMENT_DELIVERED') {
    return sh.status === 'COMPLETED' ? { sendable: true } : { sendable: false, reason: `${sh.number} is not confirmed delivered yet.` };
  }
  return ['POSTED', 'COMPLETED'].includes(sh.status) ? { sendable: true } : { sendable: false, reason: `${sh.number} has not left yet — the dispatch mail goes once the goods leave.` };
}

async function shipmentAttachments(sh, inv, actor, kind) {
  if (kind === 'SHIPMENT_DELIVERED') return [];
  const out = [];
  const { protectPdf } = await import('../pdf/protect.js');
  const { renderDispatchNotePdf } = await import('../pdf/storeDocuments.js');
  const note = await renderDispatchNotePdf(sh._id);
  out.push({ filename: note.filename || fileName(sh.challanNumber || sh.number), content: await protectPdf(note.buffer, { kind: 'DELIVERY_CHALLAN', number: note.number || sh.challanNumber || sh.number, plant: sh.plant, actor, channel: 'EMAIL' }), contentType: 'application/pdf', source: 'GENERATED_PDF' });
  if (inv?.status === 'POSTED') {
    const si = (await import('../salesInvoicing.js')).default;
    out.push({ filename: fileName(inv.number), content: await invoicePdf(await si.invoiceView(inv._id), actor), contentType: 'application/pdf', source: 'GENERATED_PDF' });
  }
  return out;
}

function shipmentText(kind, sh, so, actor, inv = null) {
  const greet = `Dear ${sh.customer?.contactPerson || sh.customer?.name || 'Sir / Madam'},`;
  const ref = `${sh.salesOrderNumber || so?.number ? ` against order ${sh.salesOrderNumber || so?.number}` : ''}${so?.customerPoNumber ? ` (your PO ${so.customerPoNumber})` : ''}`;
  if (kind === 'SHIPMENT_DELIVERED') {
    return `${greet}\n\nWe are glad to inform you that the goods${ref} were delivered on ${day(sh.deliveredAt || sh.acknowledgement?.at)}${sh.acknowledgement?.name ? ` and received by ${sh.acknowledgement.name}` : ''}. The details are below.\n\nIf anything is short or damaged, please reply to this mail.\n\nThank you for your business.\n\nRegards,\n${actor?.name || ''}`;
  }
  const note = sh.challanNumber ? `delivery challan ${sh.challanNumber}` : 'dispatch note';
  const attached = inv?.status === 'POSTED' ? `The ${note} and tax invoice ${inv.number} are attached` : `The ${note} is attached`;
  return `${greet}\n\nThe goods${ref} have been dispatched${sh.vehicleNumber ? ` in vehicle ${sh.vehicleNumber}` : ''}${sh.transporter ? ` through ${sh.transporter}` : ''}${sh.lrNumber ? `, LR ${sh.lrNumber}` : ''}. ${attached}; the details are below.\n\nRegards,\n${actor?.name || ''}`;
}

export async function composeShipment(kind, id, actor) {
  const { sh, so, inv } = await loadShipmentForMail(id);
  const state = shipmentState(sh, kind);
  const r = shipmentRecipients(sh, so, actor);
  const delivered = kind === 'SHIPMENT_DELIVERED';
  const attachments = delivered ? [] : [fileName(sh.challanNumber || sh.number), ...(inv?.status === 'POSTED' ? [fileName(inv.number)] : [])];
  const s = await getSettings();
  return {
    kind, title: delivered ? `Delivery mail — ${sh.number}` : `Dispatch mail — ${sh.number}`, number: sh.number,
    sendable: state.sendable, blockedReason: state.reason || null,
    to: r.to, cc: r.cc, suggestions: r.suggestions,
    subject: delivered ? `Delivered — ${sh.salesOrderNumber || sh.number}${so?.customerPoNumber ? ` (your PO ${so.customerPoNumber})` : ''}` : `Dispatched — ${sh.salesOrderNumber || sh.number}${so?.customerPoNumber ? ` (your PO ${so.customerPoNumber})` : ''}`,
    body: shipmentText(kind, sh, so, actor, inv),
    attachments,
    details: shipmentDetailsHtml(sh, { so, inv, delivered }),
    notes: delivered && sh.deliveryMail?.status && sh.deliveryMail.status !== 'SENT' ? [`The automatic delivery mail was not sent: ${sh.deliveryMail.reason || sh.deliveryMail.status.toLowerCase()}.`] : [],
    autoDeliveryMail: s.autoDeliveryMail,
    history: await earlier('Shipment', sh._id, delivered ? 'SHIPMENT_DELIVERED' : 'SHIPMENT_DISPATCHED'),
  };
}

export async function sendShipment({ kind, id, body, actor, auto = false }) {
  const { sh, so, inv } = await loadShipmentForMail(id);
  const state = shipmentState(sh, kind);
  if (!state.sendable) throw E(409, state.reason, 'NOT_SENDABLE');
  const m = readMessage(body);
  const env = await envelope({actor,to:m.to,cc:m.cc,bcc:m.bcc,plant:sh.plant||so?.plant});
  if (!m.text.trim()) m.text = shipmentText(kind, sh, so, actor, inv);
  const attachments = await shipmentAttachments(sh, inv, actor, kind);
  const { sendDocumentEmail } = await import('../salesEmail.js');
  let log;
  try {
    log = await sendDocumentEmail({
      entityType: 'Shipment', entity: { _id: sh._id, number: sh.number, plant:sh.plant||so?.plant, lead: so?.lead?._id || so?.lead, customer: sh.customer?._id || sh.customer },
      to: env.to, cc: env.cc, bcc: m.bcc, subject: m.subject,
      bodyHtml: `${textToHtml(m.text)}${shipmentDetailsHtml(sh, { so, inv, delivered: kind === 'SHIPMENT_DELIVERED' })}`, bodyText: m.text,
      templateCode: kind, actor, attachments,
    });
  } catch (err) { throw sendError(err); }
  if (kind === 'SHIPMENT_DELIVERED') {
    await M('Shipment').updateOne({ _id: sh._id }, { $set: { deliveryMail: { status: 'SENT', auto, at: new Date(), to: log.to, emailLog: log._id, by: actor?._id, byName: actor?.name } } });
  }
  return { sent: true, log: { _id: log._id, number: log.number, status: log.status }, to: log.to, cc: log.cc };
}

/**
 * The delivery mail sent when Dispatch confirms a delivery (round 122). Never throws: the delivery
 * is already recorded, and a mail that could not go must not undo or hide it. What happened is kept
 * on the shipment (deliveryMail) and returned, so the screen says it and offers "Send delivery mail".
 *
 * Sent only when the person ticked it (default on) and Setup › Mail allows it; from that person's
 * own Gmail, to the customer's address, copy to the order's sales owner.
 */
export async function autoDeliveryMail({ shipmentId, actor, wanted = true }) {
  const record = async (status, reason) => {
    await M('Shipment').updateOne({ _id: shipmentId }, { $set: { deliveryMail: { status, reason: reason || undefined, auto: true, at: new Date(), by: actor?._id, byName: actor?.name } } }).catch(() => {});
    return { status, reason: reason || null };
  };
  try {
    const {sh,so}=await loadShipmentForMail(shipmentId);
    if(await isNationalPlant(sh.plant||so?.plant))return record('SKIPPED','National automatic email is disabled until a dedicated mailbox is authorized');
    const settings = await getSettings({plant:sh.plant||so?.plant});
    if (!settings.autoDeliveryMail) return record('SKIPPED', 'automatic delivery mail is off in Setup › Mail');
    if (!wanted) return record('SKIPPED', 'not ticked when the delivery was confirmed');
    const sender = await senderFor(actor);
    if (!sender.ready) return record('SKIPPED', sender.message || 'your Gmail cannot send yet');
    const c = await composeShipment('SHIPMENT_DELIVERED', shipmentId, actor);
    if (!c.sendable) return record('SKIPPED', c.blockedReason);
    if (!c.to.length) return record('SKIPPED', 'the customer has no e-mail address');
    const r = await sendShipment({ kind: 'SHIPMENT_DELIVERED', id: shipmentId, body: { to: c.to, cc: c.cc, subject: c.subject, body: c.body }, actor, auto: true });
    return { status: 'SENT', to: r.to, cc: r.cc, number: r.log.number };
  } catch (err) {
    console.error(`[dispatch] delivery mail for ${shipmentId} not sent:`, err.message);
    return record('FAILED', err.message);
  }
}

/* ------------------------------------------------------------------ *
 * RFQ — one supplier per mail
 * ------------------------------------------------------------------ */

async function loadRfq(id) {
  if (!mongoose.isValidObjectId(S(id))) throw E(404, 'RFQ not found.', 'NOT_FOUND');
  const rfq = await M('Rfq').findById(id)
    .populate('suppliers', 'code name email contactPerson')
    .populate('lines.item', 'sku name')
    .populate('lines.uom', 'code')
    .populate('materialRequest', 'number')
    .lean();
  if (!rfq) throw E(404, 'RFQ not found.', 'NOT_FOUND');
  return rfq;
}

export function rfqState(rfq) {
  if (['CANCELLED', 'CLOSED', 'COMPLETED'].includes(rfq.status)) return { sendable: false, reason: `${rfq.number} is ${String(rfq.status).toLowerCase()}.` };
  if (!(rfq.lines || []).length) return { sendable: false, reason: `${rfq.number} has no lines.` };
  return { sendable: true };
}

export function rfqDetailsHtml(rfq) {
  const facts = factsHtml('Enquiry', [['RFQ', rfq.number], ['Date', day(rfq.date || rfq.createdAt)], ['Quote by', day(rfq.dueDate)], ['Remarks', rfq.remarks]]);
  const rows = (rfq.lines || []).map((l, i) => ({
    n: i + 1, item: [l.item?.name || l.description, l.item?.sku ? `Code: ${l.item.sku}` : '', l.description && l.description !== l.item?.name ? l.description : '', l.specification ? `Specification: ${l.specification}` : ''].filter(Boolean).join('\n'),
    qty: qty(l.quantity), uom: l.uom?.code || '', by: day(l.requiredBy),
  }));
  return `${facts}${tableHtml('Items', [['#', 'n', 'right'], ['Item', 'item'], ['Qty', 'qty', 'right'], ['Unit', 'uom'], ['Needed by', 'by']], rows)}`;
}

export async function composeRfq(id, actor, { supplier } = {}) {
  const rfq = await loadRfq(id);
  const state = rfqState(rfq);
  const sup = (rfq.suppliers || []).find((s) => S(s._id) === S(supplier)) || (rfq.suppliers || [])[0] || null;
  const history = await earlier('Rfq', rfq._id, 'RFQ_SEND');
  const sentTo = new Set(history.filter((h) => h.status === 'SENT').flatMap((h) => h.to || []));
  return {
    kind: 'RFQ', title: `Send ${rfq.number} to a supplier`, number: rfq.number,
    sendable: state.sendable && Boolean(sup), blockedReason: state.reason || (sup ? null : `${rfq.number} has no supplier.`),
    supplier: sup ? { _id: sup._id, name: sup.name } : null,
    suppliers: (rfq.suppliers || []).map((s) => ({ _id: s._id, name: s.name, code: s.code, email: isEmail(String(s.email || '')) ? String(s.email).toLowerCase() : '', sent: isEmail(String(s.email || '')) && sentTo.has(String(s.email).toLowerCase()) })),
    to: uniq([sup?.email]), cc: [],
    suggestions: (rfq.suppliers || []).filter((s) => isEmail(String(s.email || ''))).map((s) => ({ email: String(s.email).toLowerCase(), name: s.name, why: 'Supplier' })),
    subject: `Request for quotation ${rfq.number}${sup ? ` — ${sup.name}` : ''}`,
    body: `Dear ${sup?.contactPerson || sup?.name || 'Sir / Madam'},\n\nPlease quote your best rates, delivery period and payment terms for the items listed below${rfq.dueDate ? ` by ${day(rfq.dueDate)}` : ''}. Kindly quote the RFQ number ${rfq.number} in your reply.\n\nRegards,\n${actor?.name || ''}`,
    attachments: [],
    details: rfqDetailsHtml(rfq),
    notes: sup && !isEmail(String(sup.email || '')) ? [`${sup.name} has no e-mail address in the supplier master — type it here, and add it to the master.`] : [],
    history,
  };
}

export async function sendRfq({ id, body, actor }) {
  const rfq = await loadRfq(id);
  const state = rfqState(rfq);
  if (!state.sendable) throw E(409, state.reason, 'NOT_SENDABLE');
  const sup = (rfq.suppliers || []).find((s) => S(s._id) === S(body?.supplier));
  if (!sup) throw E(400, 'Choose which supplier this mail is for — one supplier per mail, so no supplier sees another.', 'NO_SUPPLIER');
  const m = readMessage(body);
  const env = await envelope({actor,to:m.to,cc:m.cc,bcc:m.bcc,plant:rfq.plant});
  if (!m.text.trim()) m.text = (await composeRfq(rfq._id, actor, { supplier: sup._id })).body;
  const html = plainFrame(`${textToHtml(m.text)}${rfqDetailsHtml(rfq)}`);
  const log = await sendAndLog({ actor, env, subject: m.subject, html, entityType: 'Rfq', entityId: rfq._id, entityNumber: rfq.number, templateCode: 'RFQ_SEND', plant: rfq.plant });
  await recordAudit({ action: 'SEND', module: 'purchase', entityType: 'Rfq', entityId: rfq._id, entityNumber: rfq.number, actor, message: `RFQ mailed to ${sup.name}: ${env.to.join(', ')}` }).catch(() => {});
  return { sent: true, log: { _id: log._id, number: log.number, status: log.status }, to: env.to, cc: env.cc, supplier: { _id: sup._id, name: sup.name } };
}

/* ------------------------------------------------------------------ *
 * Purchase requisition — Store / Purchase mail to the assigned buyer
 * ------------------------------------------------------------------ */

async function loadRequisitionForMail(id) {
  if (!mongoose.isValidObjectId(S(id))) throw E(404, 'Purchase requisition not found.', 'NOT_FOUND');
  const mr = await M('MaterialRequest').findById(id)
    .populate('lines.item', 'sku name specifications catalogueMake catalogueNo hsnSac')
    .populate('lines.uom', 'code')
    .populate('warehouse', 'code name plant')
    .populate('department', 'code name')
    .populate('workOrder', 'number plant')
    .populate('salesOrder', 'number')
    .populate('createdBy', 'name email')
    .populate('assignment.to', 'name email')
    .populate('attachments', 'originalName mimeType bytes')
    .lean();
  if (!mr) throw E(404, 'Purchase requisition not found.', 'NOT_FOUND');
  return mr;
}

export function requisitionState(mr) {
  if (!mr) return { sendable: false, reason: 'Purchase requisition not found.' };
  if (['CANCELLED', 'CLOSED', 'COMPLETED'].includes(mr.status)) {
    return { sendable: false, reason: `${mr.number} is ${String(mr.status).toLowerCase()}.` };
  }
  if (!(mr.lines || []).length) return { sendable: false, reason: `${mr.number} has no lines.` };
  return { sendable: true };
}

export function requisitionDetailsHtml(mr) {
  const deptLabel = typeof mr.department === 'string'
    ? mr.department
    : mr.department
      ? [mr.department.code, mr.department.name].filter(Boolean).join(' — ')
      : '';
  const facts = factsHtml('Purchase Requisition', [
    ['Requisition', mr.number],
    ['Raised', day(mr.date || mr.createdAt)],
    ['Raised by', mr.createdBy?.name],
    ['Assigned purchaser', mr.assignment?.toName || mr.assignment?.to?.name],
    ['Assignment note', mr.assignment?.note],
    ['Needed by', day(mr.requiredBy)],
    ['Priority', mr.priority],
    ['Store', mr.warehouse ? `${mr.warehouse.code} — ${mr.warehouse.name}` : ''],
    ['Department', deptLabel],
    ['Work order', mr.workOrder?.number || mr.workOrderNumber],
    ['Sales order', mr.salesOrder?.number],
    ['Remarks', mr.remarks],
  ]);
  const rows = (mr.lines || []).map((l, i) => ({
    n: i + 1,
    sku: l.item?.sku || '',
    item: [
      l.item?.name || l.description || 'Item',
      l.item?.specifications ? `Spec: ${l.item.specifications}` : '',
      l.item?.catalogueMake ? `Make: ${l.item.catalogueMake}` : '',
      l.item?.catalogueNo ? `Cat. no.: ${l.item.catalogueNo}` : '',
    ].filter(Boolean).join('\n'),
    qty: qty(l.quantity),
    uom: l.uom?.code || '',
    hsn: l.item?.hsnSac || '',
    remarks: l.remarks || '',
  }));
  return `${facts}${tableHtml('Requested Items', [
    ['#', 'n', 'right'],
    ['SKU', 'sku'],
    ['Item & Specification', 'item'],
    ['Qty', 'qty', 'right'],
    ['Unit', 'uom'],
    ['HSN', 'hsn'],
    ['Remarks', 'remarks'],
  ], rows)}`;
}

function requisitionMailText(mr, actor, assigneeName = '') {
  const greetName = assigneeName || mr.assignment?.toName || mr.assignment?.to?.name || 'Purchase Team';
  const count = (mr.lines || []).length;
  const hasPhoto = (mr.attachments || []).length > 0;
  return [
    `Dear ${greetName},`,
    '',
    `Please process Purchase Requisition ${mr.number} (${count} item${count === 1 ? '' : 's'})${mr.requiredBy ? `, needed by ${day(mr.requiredBy)}` : ''}${mr.priority && mr.priority !== 'NORMAL' ? ` — Priority: ${mr.priority}` : ''}.`,
    mr.assignment?.note ? `Note from store: ${mr.assignment.note}` : '',
    mr.remarks ? `Remarks: ${mr.remarks}` : '',
    `The requisition PDF${hasPhoto ? ' and original scanned requisition photo are' : ' is'} attached for your reference, and the line details are below.`,
    '',
    'Regards,',
    actor?.name || '',
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === '')).join('\n');
}

function requisitionMailSubject(mr) {
  const prio = mr.priority && mr.priority !== 'NORMAL' ? ` [${mr.priority}]` : '';
  const who = mr.assignment?.toName || mr.assignment?.to?.name;
  return `Purchase Requisition ${mr.number}${prio}${who ? ` — ${who}` : ''}`;
}

export async function composeRequisitionMail(id, actor) {
  const mr = await loadRequisitionForMail(id);
  const state = requisitionState(mr);
  const { listBuyers } = await import('../procurementWorkflow.js');
  const buyers = await listBuyers({ plant: mr.plant }).catch(() => []);
  const assignedEmail = isEmail(String(mr.assignment?.to?.email || ''))
    ? String(mr.assignment.to.email).trim().toLowerCase()
    : '';

  const seen = new Set();
  const suggestions = [];
  const pushSug = (email, name, why) => {
    const e = String(email || '').trim().toLowerCase();
    if (!isEmail(e) || seen.has(e)) return;
    seen.add(e);
    suggestions.push({ email: e, name: name || e, why });
  };
  if (assignedEmail) {
    pushSug(assignedEmail, mr.assignment?.to?.name || mr.assignment?.toName, 'Assigned purchaser');
  }
  for (const b of buyers) pushSug(b.email, b.name, 'Purchase team');
  if (mr.createdBy?.email) pushSug(mr.createdBy.email, mr.createdBy.name, 'Raised by');

  const notes = [];
  if (mr.assignment?.to && !assignedEmail) {
    notes.push(`${mr.assignment.toName || 'The assigned purchaser'} has no e-mail address on their user account — pick or type their e-mail address below.`);
  } else if (!mr.assignment?.to) {
    notes.push('No purchaser is assigned yet — pick a recipient from the Purchase team suggestions below.');
  }

  const attachments = [
    fileName(mr.number),
    ...(mr.attachments || []).filter((a) => a?.originalName).map((a) => a.originalName),
  ];

  return {
    kind: 'PR_PURCHASER',
    title: `Email ${mr.number} to purchaser`,
    number: mr.number,
    sendable: state.sendable,
    blockedReason: state.reason || null,
    to: assignedEmail ? [assignedEmail] : [],
    cc: [],
    suggestions,
    subject: requisitionMailSubject(mr),
    body: requisitionMailText(mr, actor),
    attachments,
    details: requisitionDetailsHtml(mr),
    notes,
    history: await earlier('MaterialRequest', mr._id, 'PR_PURCHASER'),
  };
}

export async function sendRequisitionMail({ id, body = {}, actor }) {
  const mr = await loadRequisitionForMail(id);
  const state = requisitionState(mr);
  if (!state.sendable) throw E(409, state.reason, 'NOT_SENDABLE');

  const assignedEmail = isEmail(String(mr.assignment?.to?.email || ''))
    ? String(mr.assignment.to.email).trim().toLowerCase()
    : '';
  const mergedBody = {
    ...body,
    to: (Array.isArray(body?.to) ? body.to.length : String(body?.to || '').trim()) ? body.to : (assignedEmail ? [assignedEmail] : []),
    subject: String(body?.subject || '').trim() || requisitionMailSubject(mr),
    body: body?.body !== undefined && String(body.body).trim() ? body.body : requisitionMailText(mr, actor),
  };

  const m = readMessage(mergedBody);
  const env = await envelope({ actor, to: m.to, cc: m.cc, bcc: m.bcc, plant: mr.plant });
  if (!m.text.trim()) m.text = requisitionMailText(mr, actor);

  const attachments = [];
  // 1. Official Purchase Requisition PDF
  try {
    const { renderInternal } = await import('../pdf/internalDocuments.js');
    const pdf = await renderInternal('MaterialRequest', mr._id);
    if (pdf?.buffer?.length) {
      attachments.push({
        filename: pdf.filename || fileName(mr.number),
        content: pdf.buffer,
        contentType: 'application/pdf',
        source: 'GENERATED_PDF',
      });
    }
  } catch { /* send HTML table even if PDF renderer fails */ }

  // 2. Uploaded PR photo(s) from mr.attachments (capped cleanly under 8 MB extra)
  let extraBytes = 0;
  if ((mr.attachments || []).length) {
    const { readBuffer } = await import('../salesFiles.js');
    for (const att of mr.attachments.slice(0, 4)) {
      if (!att?._id) continue;
      try {
        const buf = await readBuffer(att._id);
        if (!buf?.length || extraBytes + buf.length > 8 * 1024 * 1024) continue;
        extraBytes += buf.length;
        attachments.push({
          filename: att.originalName || `requisition-photo-${attachments.length}.jpg`,
          content: buf,
          contentType: att.mimeType || 'image/jpeg',
          source: 'UPLOADED_ATTACHMENT',
        });
      } catch { /* non-fatal if cloud asset fetch fails */ }
    }
  }

  const html = plainFrame(`${textToHtml(m.text)}${requisitionDetailsHtml(mr)}`);
  let log;
  try {
    log = await sendAndLog({
      actor,
      env,
      subject: m.subject,
      html,
      attachments,
      entityType: 'MaterialRequest',
      entityId: mr._id,
      entityNumber: mr.number,
      templateCode: 'PR_PURCHASER',
      plant: mr.plant,
    });
  } catch (err) {
    throw sendError(err);
  }

  await recordAudit({
    action: 'SEND',
    module: 'purchase',
    entityType: 'MaterialRequest',
    entityId: mr._id,
    entityNumber: mr.number,
    actor,
    message: `Purchase requisition emailed to ${env.to.join(', ')}${attachments.length ? ` (${attachments.length} attachment${attachments.length === 1 ? '' : 's'})` : ''}`,
  }).catch(() => {});

  return {
    sent: true,
    log: { _id: log._id, number: log.number, status: log.status },
    to: env.to,
    cc: env.cc,
    attachmentCount: attachments.length,
  };
}

export default {
  textToHtml, factsHtml, tableHtml, orderDetailsHtml, orderAckState, floorPeople, invoiceState, shipmentState, shipmentDetailsHtml, rfqState, rfqDetailsHtml,
  requisitionState, requisitionDetailsHtml,
  composeOrderAck, sendOrderAck, composeOrderShopfloor, sendOrderShopfloor, composeOrderDispatch, sendOrderDispatch, composeInvoice, sendInvoice,
  composeShipment, sendShipment, autoDeliveryMail, composeRfq, sendRfq, composeRequisitionMail, sendRequisitionMail,
};
