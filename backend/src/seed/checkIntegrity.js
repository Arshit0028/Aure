import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { env } from '../config/env.js';
import { GST_STATES } from '../services/workOrderBilling.js';
import {
  deploymentOf, analyzePlantAccess, gstinProblem, toStateCode, storedSplit, expectedSplit,
  analyzeNumbering, workOrderDrift, INFO_CODES, derivedLineStatus, jobDrift, entryNeedsLedger, duplicateGroups, balanceDrift, ledgerKey, duplicateIssues,
  engineeringFindings,
} from './lib/integrity.js';

/**
 * Data integrity check — read-only, changes nothing.
 *
 *   node src/seed/checkIntegrity.js
 *
 * Quantifies, row by row, the six fixes in order:
 *   1 plant access     the collection the runtime reads vs any stray one; who has no plant at runtime
 *   2 unique indexes   the five proposed, and the duplicates that would block each
 *   3 GST              plant GSTINs (format + check digit), shared GSTINs, place of supply not a
 *                      state code, documents whose CGST/SGST vs IGST split disagrees with the plant's state
 *   4 numbering        series shared across plants (GSTINs), year tokens that are not the financial year
 *   5 ledger           production output and dispatch that never reached the stock ledger
 *   6 status drift     work orders, sales orders and jobs whose stored status contradicts the facts
 *   7 stray collections  collections no model reads (the class of bug behind 1)
 *   8 crash atomicity  what a half-finished write has already left behind on a standalone server
 *   9 engineering      work orders vs their BOM, drawing, order line and order package; packages;
 *                      BOM / drawing revision chains (round 99)
 * Reads through the driver (no plant / owner / division scoping): it sees every row.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
for (const f of fs.readdirSync(path.join(here, '../models'))) if (f.endsWith('.js')) await import(path.join(here, '../models', f)).catch(() => {});

const S = (v) => String(v?._id || v || '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const ALL_ROLES = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((r) => r.trim().toUpperCase());
const coll = (model) => mongoose.models[model]?.collection || null;
const rows = async (model, filter = {}, projection) => { const c = coll(model); return c ? c.find(filter, projection ? { projection } : {}).toArray() : []; };
const list = (xs, n = 6, f = (x) => x) => `${xs.slice(0, n).map(f).join(', ')}${xs.length > n ? ` … +${xs.length - n}` : ''}`;
const touched = {};
const out = (s = '') => console.log(s);
const head = (n, t) => out(`\n${n}. ${t}`);
const ok = (t) => out(`   ✔ ${t}`);
const bad = (t) => out(`   ✘ ${t}`);
const note = (t) => out(`   · ${t}`);
const failed = (n, e) => { bad(`section ${n} could not run: ${e.message}`); touched[n] = '?'; };

/** The five unique indexes (shared with the migration that will add them). */
export const PROPOSED_INDEXES = [
  { model: 'JournalEntry', key: { idempotencyKey: 1 }, options: { unique: true, name: 'uniq_idempotencyKey', partialFilterExpression: { idempotencyKey: { $type: 'string' } } }, why: 'one journal per business event — an invoice or receipt can never post twice' },
  { model: 'ApprovalRequest', key: { entityType: 1, entityId: 1 }, options: { unique: true, name: 'uniq_pending_per_document', partialFilterExpression: { status: 'PENDING' } }, why: 'one live approval per document — a double submit cannot open two' },
  { model: 'Bom', key: { item: 1 }, options: { unique: true, name: 'uniq_default_bom', partialFilterExpression: { isDefault: true } }, why: 'one standard BOM per product' },
  { model: 'Warehouse', key: { code: 1 }, options: { unique: true, name: 'uniq_code' }, why: 'store codes identify stores in imports, stock counts and the gate' },
  { model: 'Shipment', key: { workOrder: 1 }, options: { unique: true, name: 'uniq_workOrder', partialFilterExpression: { workOrder: { $type: 'objectId' } } }, why: 'a work order is dispatched once (dispatchFlow must then write workOrder in the insert, not after it)' },
];

async function main() {
  /* autoIndex off: a read-only check must not build indexes (or create empty collections). */
  await mongoose.connect(env.mongoUri, { autoIndex: false });
  const db = mongoose.connection.db;
  const admin = db.admin();
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);

  /* ---------------------------------- 0 ---------------------------------- */
  const hello = await admin.command({ hello: 1 }).catch(() => ({}));
  const dep = deploymentOf(hello);
  const status = await admin.serverStatus().catch(() => ({}));
  out(`\nMongoDB deployment: ${dep.kind}${dep.transactions ? '' : ' — multi-document transactions are NOT available (section 8)'}`);
  out(`Server ${status.version || '?'} · connections ${status.connections?.current ?? '?'} open, ${status.connections?.available ?? '?'} available${status.connections && status.connections.available < 200 ? '  ← low: raise the open-files limit (scripts/mongo-start.sh)' : ''}`);
  out(`Database ${db.databaseName} · ${names.length} collections · checked ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`);

  const plants = await rows('Plant', {}, { code: 1, name: 1, legalName: 1, gstin: 1, state: 1, isActive: 1 });
  const plantCode = new Map(plants.map((p) => [S(p._id), p.code]));
  const codeOf = (id) => plantCode.get(S(id)) || (id ? '?' : 'no plant');
  const roles = new Map((await rows('Role', {}, { code: 1 })).map((r) => [S(r._id), r.code]));
  const users = await rows('User', {}, { email: 1, name: 1, isActive: 1, roles: 1 });
  const roleCodesOf = (u) => (u.roles || []).map((r) => roles.get(S(r))).filter(Boolean);
  const policy = names.includes('accesspolicy') ? await db.collection('accesspolicy').findOne({ _id: 'policy' }) : null;

  /* ---------------------------------- 1 ---------------------------------- */
  head(1, 'Plant access — one collection, the one the runtime reads');
  const runtimeName = coll('UserPlantAccess')?.collectionName || 'user_plant_access';
  const strayNames = names.filter((n) => n !== runtimeName && /^user_?plant_?access(es)?$/i.test(n));
  const strict = process.env.PLANT_SCOPE_STRICT === 'true' || Boolean(policy?.plantStrict);
  const runtimeRows = names.includes(runtimeName) ? await db.collection(runtimeName).find({}).toArray() : [];
  const strayRows = (await Promise.all(strayNames.map((n) => db.collection(n).find({}).toArray()))).flat();
  const pa = analyzePlantAccess({ runtime: runtimeRows, stray: strayRows, users, roleCodesOf, allRoles: ALL_ROLES(), strict });
  const emailOf = new Map(users.map((u) => [S(u._id), u.email]));
  note(`runtime reads "${runtimeName}": ${pa.runtime} row(s) · strict plant isolation ${strict ? 'ON' : 'OFF'}`);
  if (strayNames.length) {
    bad(`stray ${strayNames.map((n) => `"${n}"`).join(', ')}: ${pa.stray} row(s) the runtime never reads`);
    if (pa.onlyInStray.length) bad(`${pa.onlyInStray.length} user(s) assigned ONLY in the stray collection: ${list(pa.onlyInStray, 8, (u) => emailOf.get(u) || u)}`);
    if (pa.differing.length) bad(`${pa.differing.length} user(s) whose plants differ between the two`);
  } else ok('no stray plant-access collection');
  if (pa.noRuntime.length) (strict ? bad : note)(`${pa.noRuntime.length} active user(s) with no plant at runtime${strict ? ' — with strict ON they see NO plant data' : ' — they see every plant until strict is on'}: ${list(pa.noRuntime, 8, (u) => u.email)}`);
  else ok('every active user has a plant at runtime');
  touched[1] = pa.stray + (strict ? pa.lockedOut.length : 0);

  /* ---------------------------------- 2 ---------------------------------- */
  head(2, 'Unique indexes');
  try {
  let blocking = 0;
  for (const ix of PROPOSED_INDEXES) {
    const c = coll(ix.model);
    if (!c) { note(`${ix.model}: no such model here — skipped`); continue; }
    const fields = Object.keys(ix.key);
    const have = (await c.indexes().catch(() => [])).find((i) => i.unique && JSON.stringify(Object.keys(i.key)) === JSON.stringify(fields));
    const match = ix.options.partialFilterExpression || {};
    const docs = await c.find(match, { projection: { ...Object.fromEntries(fields.map((f) => [f, 1])), number: 1, code: 1, plant: 1, entityNumber: 1 } }).toArray();
    const dups = duplicateGroups(docs, fields, (d) => d.number || d.entityNumber || d.code || S(d._id));
    const extra = dups.reduce((a, d) => a + d.n - 1, 0);
    blocking += extra;
    const label = `${c.collectionName} {${fields.join(', ')}}${ix.options.partialFilterExpression ? ` where ${JSON.stringify(ix.options.partialFilterExpression)}` : ''}`;
    if (have) ok(`${label} — already unique`);
    else if (!dups.length) ok(`${label} — not unique yet; no duplicates, can be added as is (${ix.why})`);
    else {
      bad(`${label} — ${dups.length} duplicate group(s), ${extra} extra row(s) block it: ${list(dups, 4, (d) => d.ids.map(String).join(' = '))}`);
      const crossPlant = dups.filter((d) => d.plants.length > 1).length;
      if (crossPlant) note(`  ${crossPlant} of those group(s) span different plants — the index may need to be per plant instead`);
    }
  }
  touched[2] = blocking;
  } catch (e) { failed(2, e); }

  /* ---------------------------------- 3 ---------------------------------- */
  head(3, 'GST — plant GSTINs and the CGST/SGST vs IGST split');
  try {
  const profiles = await rows('PlantDocumentProfile', {}, { plant: 1, gstin: 1, legalName: 1, 'address.stateCode': 1, isActive: 1 });
  const profileOf = new Map(profiles.map((p) => [S(p.plant), p]));
  const company = coll('SalesCompanyProfile') ? await coll('SalesCompanyProfile').findOne({}) : null;
  const companyState = toStateCode(company?.address?.stateCode, GST_STATES) || toStateCode(company?.gstin, GST_STATES);
  let gstRows = 0;
  const gstinUse = new Map();
  for (const p of plants) {
    const prof = profileOf.get(S(p._id));
    const a = gstinProblem(p.gstin); const b = gstinProblem(prof?.gstin);
    const pg = String(p.gstin || '').toUpperCase(); const dg = String(prof?.gstin || '').toUpperCase();
    const issues = [];
    if (a) issues.push(`Plant setup GSTIN "${p.gstin || ''}" ${a}`);
    if (b) issues.push(`Plant documents GSTIN "${prof?.gstin || ''}" ${b}`);
    if (!a && !b && pg !== dg) issues.push(`Plant setup ${pg} ≠ Plant documents ${dg}`);
    const stateG = toStateCode(dg || pg, GST_STATES); const stateA = toStateCode(prof?.address?.stateCode || p.state, GST_STATES);
    if (stateG && stateA && stateG !== stateA) issues.push(`GSTIN state ${stateG} ≠ address state ${stateA}`);
    if (dg) gstinUse.set(dg, [...(gstinUse.get(dg) || []), `${p.code} (${prof?.legalName || p.legalName || p.name})`]);
    if (issues.length) { bad(`${p.code}: ${issues.join('; ')}`); gstRows += 1; } else ok(`${p.code}: GSTIN ${dg} valid, consistent`);
  }
  for (const [g, who] of gstinUse) if (who.length > 1) { bad(`${g} prints on ${who.length} plants: ${who.join(', ')} — one GSTIN for different legal names is wrong (same legal entity in one state is allowed)`); gstRows += 1; }
  note(`quotations, proformas and sales orders take the supplier state from the one company profile (${companyState || 'none set'}); invoices take it from the plant's GSTIN`);
  for (const [model, label, supplierFrom] of [['Quotation', 'quotations', 'company'], ['ProformaInvoice', 'proformas', 'company'], ['SalesOrder', 'sales orders', 'company'], ['SalesInvoice', 'invoices', 'plant']]) {
    const docs = await rows(model, { status: { $ne: 'CANCELLED' } }, { number: 1, plant: 1, placeOfSupply: 1, placeOfSupplyCode: 1, customer: 1, cgstTotal: 1, sgstTotal: 1, igstTotal: 1, soBilling: 1, woBilling: 1, 'lines.cgst': 1, 'lines.igst': 1 });
    if (!docs.length) continue;
    const custIds = [...new Set(docs.map((d) => S(d.customer)).filter(Boolean))];
    const customers = new Map((await rows('Customer', { _id: { $in: custIds.map((i) => new mongoose.Types.ObjectId(i)) } }, { gstin: 1, stateCode: 1, state: 1 })).map((c) => [S(c._id), c]));
    let notCode = 0; let unresolved = 0; const wrong = []; const plantVsCompany = []; const hit = new Set();
    for (const d of docs) {
      const raw = d.placeOfSupplyCode || d.soBilling?.placeOfSupplyCode || d.woBilling?.placeOfSupplyCode || d.placeOfSupply;
      if (raw && !/^\d{2}$/.test(String(raw).trim())) { notCode += 1; hit.add(S(d._id)); }
      const cust = customers.get(S(d.customer));
      const pos = toStateCode(raw, GST_STATES) || toStateCode(cust?.gstin, GST_STATES) || toStateCode(cust?.stateCode || cust?.state, GST_STATES);
      const plantState = toStateCode(profileOf.get(S(d.plant))?.gstin, GST_STATES);
      const supplier = plantState || companyState;
      if (!pos || !supplier) { unresolved += 1; continue; }
      const want = expectedSplit(supplier, pos); const got = storedSplit(d);
      if (got && got !== want) { wrong.push(`${d.number} (${codeOf(d.plant)}: ${got} stored, ${want} expected)`); hit.add(S(d._id)); }
      if (supplierFrom === 'company' && plantState && companyState && plantState !== companyState) { plantVsCompany.push(d.number); hit.add(S(d._id)); }
    }
    const line = `${label}: ${docs.length} · place of supply not a state code ${notCode} · split wrong ${wrong.length} · unresolvable ${unresolved}`;
    (wrong.length || notCode ? bad : ok)(line);
    if (wrong.length) note(`  ${list(wrong, 5)}`);
    if (plantVsCompany.length) bad(`  ${plantVsCompany.length} ${label} of a plant in another state were taxed on the company profile's state`);
    gstRows += hit.size;
  }
  touched[3] = gstRows;
  } catch (e) { failed(3, e); }

  /* ---------------------------------- 4 ---------------------------------- */
  head(4, 'Numbering — per plant (GSTIN), per financial year');
  try {
  const counters = names.includes('plant_number_counters') ? await db.collection('plant_number_counters').find({}).toArray() : [];
  note(`plant series counters in use: ${counters.length ? list(counters, 8, (c) => `${codeOf(c.plant)} ${c.kind} ${c.fy}`) : 'none — every number comes from the global calendar-year series'}`);
  let numRows = 0;
  for (const [model, gst] of [['SalesInvoice', true], ['CreditNote', true], ['DeliveryChallan', true], ['CustomerReceipt', false], ['SalesOrder', false], ['Quotation', false], ['PurchaseOrder', false], ['Grn', false], ['WorkOrder', false], ['JournalEntry', false]]) {
    const docs = await rows(model, {}, { number: 1, plant: 1, date: 1, createdAt: 1 });
    if (!docs.length) continue;
    const a = analyzeNumbering(docs, { gstDocument: gst, plantCodeOf: codeOf });
    const shared = a.sharedSeries.map((s) => `${s.series}… ${Object.entries(s.plants).map(([p, n]) => `${p} ${n}`).join(' + ')}`);
    const msg = `${coll(model).collectionName}: ${a.documents} · ${a.series.length} series${shared.length ? ` · ${gst ? 'SHARED across plants (one GSTIN each — not allowed)' : 'shared across plants (allowed, not a tax document)'}: ${shared.join('; ')}` : ''} · year token ≠ financial year: ${a.yearNotFy}${gst && a.tooLong ? ` · over 16 characters: ${a.tooLong}` : ''}`;
    const problem = (gst && (shared.length || a.tooLong)) || a.yearNotFy;
    (problem ? bad : ok)(msg);
    if (gst) numRows += a.sharedSeries.reduce((s, x) => s + x.count, 0) + a.tooLong;
    numRows += a.yearNotFy;
  }
  touched[4] = numRows;
  } catch (e) { failed(4, e); }

  /* ---------------------------------- 5 ---------------------------------- */
  const wos = await rows('WorkOrder', {}, { number: 1, item: 1, quantity: 1, status: 1, productionStage: 1, producedQty: 1, invoice: 1, invoiceNumber: 1, shipment: 1, salesOrder: 1, salesOrderLine: 1, shortClosedAt: 1, shortCloseReason: 1, plant: 1, 'operations.seq': 1, releasedToFgQty: 1 });
  const woById = new Map(wos.map((w) => [S(w._id), w]));
  const pes = await rows('ProductionEntry', {}, { number: 1, workOrder: 1, okQty: 1, scrapQty: 1, status: 1, operationSeq: 1, isFinalOperation: 1 });
  head(5, 'Stock ledger — production output and dispatch');
  try {
  const ledgerRefs = new Set((await coll('StockLedgerEntry').distinct('referenceId', { referenceType: 'ProductionEntry' })).map(S));
  const pePosted = pes.filter((p) => p.status === 'POSTED');
  const peNoLedger = pePosted.filter((p) => entryNeedsLedger(p, woById.get(S(p.workOrder))) && !ledgerRefs.has(S(p._id)));
  const rankOf = (s) => ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'].includes(s);
  const peDraftDone = pes.filter((p) => p.status === 'DRAFT' && Number(p.okQty) > 0 && rankOf(woById.get(S(p.workOrder))?.productionStage));
  note(`production entries: ${pes.length} (${pePosted.length} posted, ${pes.filter((p) => p.status === 'DRAFT').length} draft)`);
  (peDraftDone.length ? bad : ok)(`${peDraftDone.length} draft entr(ies) with good output on work orders already completed — that output never went into stock${peDraftDone.length ? `: ${list(peDraftDone, 6, (p) => `${p.number} (${woById.get(S(p.workOrder))?.number})`)}` : ''}`);
  (peNoLedger.length ? bad : ok)(`${peNoLedger.length} posted final-operation / scrap entr(ies) with no ledger row${peNoLedger.length ? ` (the ledger rebuild folded them into opening rows): ${list(peNoLedger, 6, (p) => p.number)}` : ''}`);
  const fgRefs = new Set((await coll('StockLedgerEntry').distinct('referenceId', { referenceType: 'WorkOrder' })).map(S));
  const fgNoLedger = wos.filter((w) => Number(w.releasedToFgQty) > 0 && !fgRefs.has(S(w._id)));
  (fgNoLedger.length ? bad : ok)(`${fgNoLedger.length} work order(s) released quarantine → FG with no transfer rows in the ledger${fgNoLedger.length ? ` (folded into opening rows by the rebuild): ${list(fgNoLedger, 6, (w) => `${w.number} ${w.releasedToFgQty}`)}` : ''}`);
  const outTypes = ['Shipment', 'DeliveryChallan', 'SalesInvoice'];
  const dispatchOut = await coll('StockLedgerEntry').countDocuments({ direction: 'OUT', referenceType: { $in: outTypes } });
  const shippedWos = wos.filter((w) => w.shipment || w.productionStage === 'CLOSED');
  const shippedUnits = r3(shippedWos.reduce((s, w) => s + Number(w.quantity || 0), 0));
  (shippedWos.length && !dispatchOut ? bad : ok)(`${shippedWos.length} work order(s) dispatched / closed (${shippedUnits} units); stock-out rows from dispatch or invoicing: ${dispatchOut}${shippedWos.length && !dispatchOut ? ' — the goods left the gate but are still in stock' : ''}`);
  const rebuilt = await coll('StockLedgerEntry').aggregate([{ $match: { rebuildRun: { $exists: true } } }, { $group: { _id: '$movementType', n: { $sum: 1 } } }]).toArray();
  if (rebuilt.length) note(`rebuilt ledger rows (10 Oct): ${rebuilt.map((x) => `${x.n} ${String(x._id).toLowerCase()}`).join(', ')}`);
  touched[5] = peDraftDone.length + peNoLedger.length + fgNoLedger.length + (dispatchOut ? 0 : shippedWos.length);
  } catch (e) { failed(5, e); }

  /* ---------------------------------- 6 ---------------------------------- */
  head(6, 'Status drift — stored status against the facts');
  try {
  const goodBy = new Map();
  for (const p of pes.filter((x) => x.status !== 'CANCELLED')) goodBy.set(S(p.workOrder), r3((goodBy.get(S(p.workOrder)) || 0) + Number(p.okQty || 0)));
  const woFindings = []; const woInfo = []; const woByCode = {};
  for (const w of wos) {
    const f = workOrderDrift(w, { good: Math.max(Number(w.producedQty || 0), goodBy.get(S(w._id)) || 0), invoiced: Boolean(w.invoice || w.invoiceNumber), shipped: Boolean(w.shipment) });
    f.forEach(([code, text]) => {
      if (INFO_CODES.has(code)) { woInfo.push(`${w.number} ${text}`); return; }
      woFindings.push(`${w.number}: ${text}`); woByCode[code] = (woByCode[code] || 0) + 1;
    });
  }
  (woFindings.length ? bad : ok)(`work orders: ${wos.length} · contradictions ${woFindings.length}${woFindings.length ? ` (${Object.entries(woByCode).map(([c, n]) => `${c} ${n}`).join(', ')}): ${list(woFindings, 6)}` : ''}`);
  if (woInfo.length) note(`${woInfo.length} completed short (allowed, recorded — not counted): ${list(woInfo, 4)}`);
  const sos = await rows('SalesOrder', { status: { $ne: 'CANCELLED' } }, { number: 1, status: 1, billingStatus: 1, deliveryStatus: 1, lines: 1 });
  const invoices = await rows('SalesInvoice', { status: { $nin: ['DRAFT', 'CANCELLED'] } }, { number: 1, salesOrder: 1, soBilling: 1, woBilling: 1, lines: 1 });
  const billed = new Map(); // soLine → qty
  for (const inv of invoices) {
    for (const l of inv.soBilling?.lines || []) billed.set(S(l.soLine), (billed.get(S(l.soLine)) || 0) + Number(l.quantity || 0));
    const wo = inv.woBilling?.workOrder && woById.get(S(inv.woBilling.workOrder));
    if (wo?.salesOrderLine) billed.set(S(wo.salesOrderLine), (billed.get(S(wo.salesOrderLine)) || 0) + (inv.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0));
  }
  const shipped = new Map();
  for (const w of wos.filter((x) => x.shipment && x.salesOrderLine)) shipped.set(S(w.salesOrderLine), (shipped.get(S(w.salesOrderLine)) || 0) + Number(w.quantity || 0));
  for (const dc of await rows('DeliveryChallan', { status: { $ne: 'CANCELLED' } }, { lines: 1 })) for (const l of dc.lines || []) if (l.salesOrderLine) shipped.set(S(l.salesOrderLine), (shipped.get(S(l.salesOrderLine)) || 0) + Number(l.quantity || 0));
  const soFindings = []; let lineCounterDrift = 0;
  const wosBySo = new Map();
  for (const w of wos) if (w.salesOrder) wosBySo.set(S(w.salesOrder), [...(wosBySo.get(S(w.salesOrder)) || []), w]);
  for (const so of sos) {
    const lines = so.lines || [];
    const b = derivedLineStatus(lines, (l) => billed.get(S(l._id)), ['NOT_BILLED', 'PARTIAL', 'BILLED']);
    const d = derivedLineStatus(lines, (l) => shipped.get(S(l._id)), ['NOT_DELIVERED', 'PARTIAL', 'DELIVERED']);
    if ((so.billingStatus || 'NOT_BILLED') !== b) soFindings.push(`${so.number}: billing ${so.billingStatus || '—'} → ${b}`);
    if ((so.deliveryStatus || 'NOT_DELIVERED') !== d) soFindings.push(`${so.number}: delivery ${so.deliveryStatus || '—'} → ${d}`);
    lineCounterDrift += lines.filter((l) => Math.abs(Number(l.invoicedQty || 0) - (billed.get(S(l._id)) || 0)) > 1e-6).length;
    const sw = (wosBySo.get(S(so._id)) || []).filter((w) => w.productionStage !== 'CANCELLED');
    if (['COMPLETED', 'CLOSED'].includes(so.status) && sw.some((w) => w.productionStage !== 'CLOSED')) soFindings.push(`${so.number}: ${so.status} but a work order is still open`);
    if (!['COMPLETED', 'CLOSED'].includes(so.status) && sw.length && sw.every((w) => w.productionStage === 'CLOSED') && b === 'BILLED' && d === 'DELIVERED') soFindings.push(`${so.number}: ${so.status} though fully built, billed and delivered`);
  }
  (soFindings.length ? bad : ok)(`sales orders: ${sos.length} · contradictions ${soFindings.length}${soFindings.length ? `: ${list(soFindings, 6)}` : ''}`);
  if (lineCounterDrift) bad(`${lineCounterDrift} sales-order line(s) whose stored invoiced quantity ≠ what posted invoices bill`);
  const jobs = await rows('Job', {}, { number: 1, status: 1, salesOrder: 1, workOrders: 1 });
  const jobFindings = [];
  for (const j of jobs) {
    const jw = (j.workOrders?.length ? j.workOrders.map((id) => woById.get(S(id))) : wosBySo.get(S(j.salesOrder)) || []).filter(Boolean);
    const dft = jobDrift(j, jw);
    if (dft) jobFindings.push(`${j.number || S(j._id)}: ${dft.stored} while its work orders are at ${dft.expected.toLowerCase()}`);
  }
  if (jobs.length) (jobFindings.length ? bad : ok)(`sales jobs: ${jobs.length} · behind / ahead of their work orders ${jobFindings.length}${jobFindings.length ? `: ${list(jobFindings, 5)}` : ''}`);
  touched[6] = woFindings.length + soFindings.length + lineCounterDrift + jobFindings.length;
  } catch (e) { failed(6, e); }

  /* ---------------------------------- 7 ---------------------------------- */
  head(7, 'Collections no model reads');
  try {
  const modelColls = new Set(Object.values(mongoose.models).map((m) => m.collection.collectionName));
  const KNOWN = new Set(['accesspolicy', 'divisions', 'accessgrants', 'visibilityrules', 'gate_documents', 'register_counters', 'business_document_counters', 'hr_counters', 'procurement_counters', 'idempotency_keys', 'sessions', 'migrations']);
  const strays = names.filter((n) => !n.startsWith('system.') && !modelColls.has(n) && !KNOWN.has(n) && !/_retired_\d{8}$/.test(n));
  const strayCounts = await Promise.all(strays.map(async (n) => [n, await db.collection(n).estimatedDocumentCount()]));
  (strays.length ? bad : ok)(strays.length ? `${strays.length}: ${strayCounts.map(([n, c]) => `${n} (${c})`).join(', ')} — written by hand-typed names, read by nothing` : 'none');
  touched[7] = strayCounts.reduce((a, [, c]) => a + c, 0);
  } catch (e) { failed(7, e); }

  /* ---------------------------------- 8 ---------------------------------- */
  head(8, `Crash atomicity — ${dep.transactions ? 'transactions available' : 'standalone: a crash or dropped connection mid-operation leaves half a write'}`);
  let balanceDriftN = '?';
  try {
  const sums = new Map();
  for await (const r of coll('StockLedgerEntry').find({}, { projection: { item: 1, warehouse: 1, batchNo: 1, direction: 1, quantity: 1 } })) {
    sums.set(ledgerKey(r), (sums.get(ledgerKey(r)) || 0) + (r.direction === 'OUT' ? -1 : 1) * Number(r.quantity || 0));
  }
  const drifted = balanceDrift(await rows('StockBalance', {}, { item: 1, warehouse: 1, batchNo: 1, quantity: 1 }), sums);
  balanceDriftN = drifted.length;
  } catch (e) { bad(`balance vs ledger could not be computed: ${e.message}`); }
  try {
  const halfReceipts = await coll('CustomerReceipt').countDocuments({ status: 'DRAFT', $or: [{ 'allocations.appliedAt': { $exists: true } }, { customerApplied: true }, { journalEntry: { $exists: true, $ne: null } }] });
  const jeInvoiceIds = (await coll('JournalEntry').distinct('referenceId', { referenceType: 'SalesInvoice' })).map(S);
  const invoicesBooksOnly = jeInvoiceIds.length ? await coll('SalesInvoice').countDocuments({ _id: { $in: jeInvoiceIds.map((i) => new mongoose.Types.ObjectId(i)) }, status: { $in: ['DRAFT', 'CANCELLED'] } }) : 0;
  const invoicesErr = await coll('SalesInvoice').countDocuments({ postingError: { $exists: true, $ne: null } });
  const issues = await rows('MaterialIssue', {}, { number: 1, workOrder: 1, direction: 1, lines: 1, status: 1, createdAt: 1, date: 1 });
  const dupIssues = duplicateIssues(issues);
  const evidence = [
    [balanceDriftN, 'stock balance(s) that no longer equal the ledger'],
    [halfReceipts, 'receipt(s) half-posted (still draft, but money already applied)'],
    [invoicesBooksOnly, 'invoice(s) in the books (journal posted) but draft / cancelled on screen'],
    [invoicesErr, 'invoice(s) left with a posting error'],
    [dupIssues.length, `material issue(s) written twice${dupIssues.length ? ` (${list(dupIssues, 4, (d) => `${d.issue} = ${d.twin}`)})` : ''}`],
  ];
  for (const [n, t] of evidence) (n === 0 ? ok : bad)(`${n} ${t}`);
  if (!dep.transactions) note('Not fixable in code while the server is standalone: run MongoDB as a single-node replica set (mongod --replSet rs0; rs.initiate(); ?replicaSet=rs0 in MONGO_URI).');
  touched[8] = evidence.reduce((a, [n]) => a + (Number(n) || 0), 0);
  } catch (e) { failed(8, e); }

  /* ---------------------------------- 9 ---------------------------------- */
  head(9, 'Engineering links — work orders, BOMs, drawings, order lines and order packages');
  try {
    const wos = await rows('WorkOrder', {}, { number: 1, item: 1, customer: 1, status: 1, productionStage: 1, quantity: 1, bom: 1, bomVersion: 1, designPackage: 1, designRevision: 1, salesOrder: 1, salesOrderLine: 1, orderPackage: 1, packageRef: 1 });
    const findings = engineeringFindings({
      wos,
      boms: await rows('Bom', {}, { number: 1, code: 1, version: 1, item: 1, status: 1, isDefault: 1, supersedes: 1, supersededBy: 1 }),
      designs: await rows('DesignPackage', {}, { code: 1, number: 1, item: 1, customer: 1, orderPackage: 1, currentRevision: 1 }),
      revisions: await rows('DesignRevision', {}, { package: 1, revisionNo: 1, sequence: 1, status: 1 }),
      packages: await rows('OrderPackage', {}, { ref: 1, salesOrder: 1, salesOrderLine: 1, item: 1, boms: 1, designs: 1, workOrders: 1 }),
      orders: await rows('SalesOrder', { _id: { $in: [...new Set(wos.map((w) => S(w.salesOrder)).filter(Boolean))].map((i) => new mongoose.Types.ObjectId(i)) } }, { number: 1, lines: 1 }),
    });
    const by = (lvl) => findings.filter((f) => f.level === lvl);
    for (const lvl of ['error', 'warn', 'info']) {
      const fs2 = by(lvl);
      if (!fs2.length) { if (lvl === 'error') ok('no wrong reference between work orders, BOMs, drawings, order lines and packages'); continue; }
      const codes = [...new Set(fs2.map((f) => f.code))];
      for (const c of codes) {
        const these = fs2.filter((f) => f.code === c);
        (lvl === 'error' ? bad : note)(`${these.length} ${c}: ${list(these, 4, (f) => f.text)}`);
      }
    }
    touched[9] = by('error').length;
  } catch (e) { failed(9, e); }

  out('\nRows touched by each fix');
  [['1', 'plant-access collections'], ['2', 'unique indexes (blocking duplicates)'], ['3', 'GSTIN + GST split'], ['4', 'numbered the old way (history kept as issued)'], ['5', 'production / dispatch to the ledger'], ['6', 'status drift'], ['7', 'stray collections (rows)'], ['8', 'half-finished writes'], ['9', 'engineering links (wrong references)']]
    .forEach(([k, l]) => out(`   ${k}  ${l.padEnd(48)} ${touched[k] ?? '—'}`));
  out('');
}

if (process.argv[1] && process.argv[1].endsWith('checkIntegrity.js')) {
  main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
