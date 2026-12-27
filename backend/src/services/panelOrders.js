import { compatible, panelWarning } from './panelChecks.js';
import { materialScope, materialIndex, insertMaterial } from './plantMaterial.js';
import mongoose from 'mongoose';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { recordAudit } from './audit.js';
import { readPanelBoq, panelToSheet, materialKey, panelType, norm } from './panelBoq.js';
import { readPriceList, matchPrices, lineValue, discountOf, checkPriceList } from './panelPrices.js';
import { normalizeSheet } from './costSheet/engine.js';

/**
 * HT / LT panel orders (round 114) — the panel BOM written once, at the quotation (or in the BOQ
 * the customer ordered against), carried to every work order without being typed again.
 *
 *   1. The order's panels.  A quotation line for a panel carries its cost sheet (feeders and
 *      components — services/quotationPanels.js); the order line points back at it
 *      (quotationLine). An order punched from a BOQ workbook carries the sheet on its own line.
 *   2. Materials.  A sheet names components in words ("6A, 10kA 1P MCB - Control", SIEMENS/
 *      SCHNEIDER); a BOM needs Store Master items. Each distinct component of the order is matched
 *      once — to an item, or by creating the item — and remembered (models/materialAlias.js), so the
 *      next order that writes it the same way needs nothing.
 *   3. BOMs.  Per order line, the sheet becomes the line's BOM: components summed per item, for one
 *      panel. It is approved with the order (the sheet is what the customer approved and ordered);
 *      an identical approved BOM of the same product is used instead of a copy. The line keeps it
 *      (line.bom), so every work order opened on the line takes it (services/orderWorkflow.js) and
 *      any work order already open without a BOM gets it now.
 *   4. Work orders.  One per line, opened in one go, through the same openWorkOrder as one at a time
 *      — the same gates (confirmed, handed over, not over-planned).
 *
 * Nothing here changes who does what: Sales punches the order, Production / Design make the BOMs,
 * the planner opens the work orders, the store issues, the floor builds.
 */

const M = (n) => mongoose.model(n);
/**
 * The other services the round-118 actions hand over to, looked up when used. Tests put stand-ins
 * here (test/production/r118.test.js) — the database-free way this suite checks a whole action.
 */
export const seams = {
  punchManual: async (args) => (await import('./orderService.js')).default.punchManual(args),
  saveSheets: async (...a) => (await import('./orderPanelSheets.js')).saveSheets(...a),
  updateOrder: async (args) => (await import('./orderService.js')).updateOrder(args),
  amendOrder: async (args) => (await import('./o2c/amend.js')).amendOrder(args),
  raisePrsFromShortages: async (args) => (await import('./storeRequisition.js')).raisePrsFromShortages(args),
  audit: (payload) => recordAudit(payload),
};
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => mongoose.isValidObjectId(String(v || '')) && /^[a-f0-9]{24}$/i.test(String(v));
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const r6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;
const nameOf = (a) => a?.name || a?.fullName || a?.email || '';
const CONFIRMED = ['CONFIRMED', 'APPROVED', 'RELEASED', 'PARTIAL', 'COMPLETED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED', 'CLOSED'];
/** The same signals as the floor gate (services/orderWorkflow.js floorReadiness). */
export const isConfirmed = (o) => Boolean(o) && o.status !== 'CANCELLED'
  && Boolean(o.confirmedAt || o.workflowStatus || o.job || o.productionHandoff || o.storeHandoff || CONFIRMED.includes(String(o.status || '')));

/* ------------------------------------------------------------------------------------------- *
 * Units
 * ------------------------------------------------------------------------------------------- */

const UNIT_WORDS = {
  NOS: ['no', 'nos', 'number', 'numbers', 'pc', 'pcs', 'piece', 'pieces', 'ea', 'each', 'unit', 'units', 'nr'],
  SET: ['set', 'sets', 'lot', 'lots'],
  MTR: ['m', 'mtr', 'mtrs', 'meter', 'metre', 'meters', 'metres', 'rmt', 'rm'],
  KG: ['kg', 'kgs', 'kilogram', 'kilograms'],
  LTR: ['l', 'ltr', 'ltrs', 'litre', 'liter', 'litres', 'liters'],
};
/** Pure: the unit code a BOQ's unit text means ("NO", "Nos", "Set" …), or null. Tested. */
export function unitCode(t) {
  const n = norm(t).replace(/\./g, '');
  if (!n) return null;
  return Object.keys(UNIT_WORDS).find((c) => c.toLowerCase() === n || UNIT_WORDS[c].includes(n)) || null;
}

/* ------------------------------------------------------------------------------------------- *
 * The order's panel sheets
 * ------------------------------------------------------------------------------------------- */

async function loadOrder(soId) {
  if (!isId(soId)) throw notFound('Sales order not found');
  const so = await M('SalesOrder').findById(soId)
    .select('number customer status confirmedAt workflowStatus job productionHandoff storeHandoff customerPoNumber customerPoDate deliveryDate promisedDate date lines quotation plant subTotal discountTotal taxTotal grandTotal invoiceStatus updatedAt deletedAt')
    .populate('customer', 'name code').lean();
  if (!so) throw notFound('Sales order not found');
  return so;
}

/** lineId → { sheet, title, source ORDER | QUOTATION, quotationNumber, boq }. An order line's sheet
 *  is kept in OrderPanelSheet under lines.panel.sheetKey (round 117); one not moved yet is still on
 *  the line, and is read from there. */
async function sheetsOf(order) {
  const out = new Map();
  const viaQuote = [];
  const inline = (l) => l.panel?.sheet && typeof l.panel.sheet === 'object';
  const keys = (order.lines || []).filter((l) => !inline(l) && l.panel?.sheetKey).map((l) => l.panel.sheetKey);
  const stored = keys.length ? await (await import('./orderPanelSheets.js')).sheetsByKey(order._id, keys) : new Map();
  for (const l of order.lines || []) {
    const sheet = inline(l) ? l.panel.sheet : (l.panel?.sheetKey ? stored.get(l.panel.sheetKey) : null);
    if (sheet && typeof sheet === 'object') {
      out.set(S(l._id), { sheet, title: l.panel.title || sheet.title || l.description, source: 'ORDER', boq: l.panel.boq || null });
    } else if (l.quotationLine) viaQuote.push(l);
  }
  if (viaQuote.length) {
    const ids = viaQuote.map((l) => oid(l.quotationLine));
    const qs = await M('Quotation').find({ 'lines._id': { $in: ids } }).select('number status lines._id lines.panel').lean();
    const byLine = new Map();
    for (const q of qs) for (const ql of q.lines || []) byLine.set(S(ql._id), { q, ql });
    for (const l of viaQuote) {
      const hit = byLine.get(S(l.quotationLine));
      if (hit?.ql?.panel?.sheet) out.set(S(l._id), { sheet: hit.ql.panel.sheet, title: hit.ql.panel.title || l.description, source: 'QUOTATION', quotationNumber: hit.q.number, boq: hit.ql.panel.boq || null });
    }
  }
  return out;
}

/** The components of a sheet for ONE panel: [{ key, description, make, catalogueNo, unit, qty, feeder, item }]. */
export function sheetComponents(sheet) {
  const s = sheet || {};
  const sections = Array.isArray(s.enclosure?.sections) ? s.enclosure.sections.length : 0;
  const out = [];
  for (const g of Array.isArray(s.groups) ? s.groups : []) {
    if (g?.include === false) continue;
    const count = Number(g?.count ?? 1);
    for (const l of Array.isArray(g?.lines) ? g.lines : []) {
      const desc = String(l?.description || '').replace(/\s+/g, ' ').trim();
      if (!desc) continue;
      const qty = r6(Number(l?.qtyPer || 0) * (Number.isFinite(count) ? count : 1) * (l?.perSection ? Math.max(1, sections) : 1));
      if (!(qty > 0)) continue;
      out.push({
        key: materialKey(desc, l?.make), description: desc, make: String(l?.make || '').trim(),
        catalogueNo: String(l?.catalogueNo || '').trim(), unit: String(l?.uom || '').trim(),
        qty, feeder: String(g?.code || '').trim() || String(g?.title || '').slice(0, 20), item: isId(l?.item) ? S(l.item) : null,
      });
    }
  }
  return out;
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
/** A make that names a maker — "Reputed", "Govt approved" name none. Pure. */
export const isNamedMake = (m) => Boolean(clean(m)) && !/^(reputed|govt\.? approved|as approved|approved|any|equivalent)$/i.test(clean(m));
/** The comparison form of a make: "Salzer / SIEMENS" and "SALZER/Siemens" are the same make. Pure. */
export const makeKey = (m) => clean(m).toUpperCase().replace(/\s+/g, '');

/**
 * The Store Master name of a panel component (round 115): its description, as the BOQ writes it —
 * "6A, 10kA 1P MCB - Control". The make is not part of the name: SIEMENS/SCHNEIDER is who may
 * supply it, kept on the item as its makes and on each BOM line, not a different material. The same
 * name whether the store creates the item here or imports it from Excel first. Pure.
 */
export function itemNameFor(description) {
  return clean(description).slice(0, 240);
}

/** The name rounds 114 gave a panel component — "description (make)" — still matched, so an item
 *  created or imported then is found until the item-name tidy renames it. Pure. */
export function legacyItemName(description, make) {
  const d = clean(description); const m = clean(make);
  return `${d}${isNamedMake(m) ? ` (${m})` : ''}`.slice(0, 240);
}

/**
 * A description or specification with its makes written once: "Make: SIEMENS/SCHNEIDER" becomes
 * "Makes: SIEMENS/SCHNEIDER; ELEMX/CONNECTWELL" when another make is added; the rest of the text
 * ("Cat. no.: …") stays as it is. Pure.
 */
export function withMakes(text, makes = []) {
  const t = clean(text);
  const re = /\bMakes?\s*:\s*([^·|\n]*)/i;
  const hit = t.match(re);
  const seen = new Set();
  const all = [];
  for (const m of [...(hit ? hit[1].split(/\s*;\s*/) : []), ...makes]) {
    const c = clean(m);
    if (!isNamedMake(c) || seen.has(makeKey(c))) continue;
    seen.add(makeKey(c)); all.push(c);
  }
  if (!all.length) return t;
  const seg = `${all.length > 1 ? 'Makes' : 'Make'}: ${all.join('; ')}`;
  const out = hit ? t.replace(re, `${seg} `) : [t, seg].filter(Boolean).join(' · ');
  return clean(out.replace(/\s+·/g, ' ·')).slice(0, 1000);
}

/* ------------------------------------------------------------------------------------------- *
 * Material resolution
 * ------------------------------------------------------------------------------------------- */

/**
 * key → { item, how } for every component that can be told: the sheet's own link to an item
 * (LINKED), the remembered match (REMEMBERED), the catalogue no. being an item code (CATALOGUE),
 * or an item named exactly like the description (NAME). Everything else is unmatched.
 */
export async function resolveMaterials(components) {
  const { filter, owner } = await materialScope();
  const aliasKey = key => owner ? String(owner) + ':' + key : key;
  const keys = [...new Set(components.map((c) => c.key))];
  const linkedIds = [...new Set(components.map((c) => c.item).filter(Boolean))];
  const cats = [...new Set(components.map((c) => c.catalogueNo.toUpperCase()).filter((x) => x && x.length >= 3))];
  /* The description — the Store Master name (itemNameFor) — and the "description (make)" name of
     round 114, for an item not yet tidied. */
  const names = [...new Set(components.flatMap((c) => [itemNameFor(c.description), legacyItemName(c.description, c.make)]))];
  const sel = 'sku name uom isActive isProduct type';
  const [aliases, linked, byCat, byName] = await Promise.all([
    keys.length ? M('MaterialAlias').find({ key: { $in: keys.map(aliasKey) } }).select('key item source').lean() : [],
    linkedIds.length ? M('Item').find({ ...filter, deletedAt: null, _id: { $in: linkedIds.map(oid) } }).select(sel).populate('uom', 'code').lean() : [],
    cats.length ? M('Item').find({ ...filter, deletedAt: null, sku: { $in: cats }, isProduct: { $ne: true }, isActive: { $ne: false } }).select(sel).populate('uom', 'code').lean() : [],
    names.length ? M('Item').find({ ...filter, deletedAt: null, name: { $in: names }, isProduct: { $ne: true }, isActive: { $ne: false } }).collation({ locale: 'en', strength: 2 }).select(sel).populate('uom', 'code').lean() : [],
  ]);
  const aliasItems = aliases.length ? await M('Item').find({ ...filter, deletedAt: null, _id: { $in: aliases.map((a) => a.item) } }).select(sel).populate('uom', 'code').lean() : [];
  const itemById = new Map([...linked, ...aliasItems].map((i) => [S(i._id), i]));
  const aliasByKey = new Map(aliases.map((a) => [a.key, a]));
  const catBySku = new Map(byCat.map((i) => [i.sku.toUpperCase(), i]));
  const byNameN = new Map();
  for (const i of byName) {
    const key = norm(i.name);
    byNameN.set(key, byNameN.has(key) ? null : i);
  }
  const brief = (i) => ({ _id: i._id, sku: i.sku, name: i.name, uom: i.uom?.code || null, active: i.isActive !== false });
  const out = new Map();
  for (const c of components) {
    if (out.has(c.key) && out.get(c.key).how !== 'LINKED') continue;
    const l = c.item && itemById.get(c.item);
    if (compatible(c, l)) { out.set(c.key, { item: brief(l), how: 'LINKED' }); continue; }
    if (out.has(c.key)) continue;
    const a = aliasByKey.get(aliasKey(c.key));
    const ai = a && itemById.get(S(a.item));
    if (compatible(c, ai)) { out.set(c.key, { item: brief(ai), how: a.source === 'CREATED' ? 'CREATED' : 'REMEMBERED' }); continue; }
    const ci = c.catalogueNo && catBySku.get(c.catalogueNo.toUpperCase());
    if (compatible(c, ci)) { out.set(c.key, { item: brief(ci), how: 'CATALOGUE' }); continue; }
    const ni = byNameN.get(norm(itemNameFor(c.description))) || byNameN.get(norm(legacyItemName(c.description, c.make)));
    if (compatible(c, ni)) { out.set(c.key, { item: brief(ni), how: 'NAME' }); continue; }
  }
  return out;
}

/** Up to `limit` Store Master items worded like a description (text search), products excluded. */
/* ------------------------------------------------------------------------------------------- *
 * 1. A BOQ workbook → a sales order
 * ------------------------------------------------------------------------------------------- */

const TYPE_WORDS = {
  'PCC panel': /\bpcc\b|power control/i, 'MCC panel': /\bmcc\b|motor control/i, 'APFC panel': /apfc|capacitor|power factor/i,
  'UPS DB': /ups.*\bdb\b|ups.*distribution/i, 'UPS SDB': /ups.*sdb|sub.?distribution/i, 'UPS PDB': /ups.*pdb|power distribution/i,
  LDB: /\bldb\b|lighting/i, PDB: /\bpdb\b|power distribution/i, 'HT panel': /\bht\b|\bmv\b|vcb|rmu/i,
};

/** Product Master products that can stand for each panel type (HT / LT panel groups first). */
async function productChoices(types) {
  const { groupOf } = await import('./productCatalog.js');
  const products = await M('Item').find({ isProduct: true, isActive: { $ne: false } })
    .select('sku name category subCategory specSheet productStatus isSaleable').sort({ name: 1 }).limit(2000).lean();
  const panels = products.filter((p) => ['C', 'D'].includes(groupOf(p).letter) || /panel|board|\bdb\b|pcc|mcc|apfc/i.test(`${p.name} ${p.category || ''}`))
    .filter((p) => p.productStatus !== 'RETIRED');
  const brief = (p) => ({ _id: p._id, sku: p.sku, name: p.name, group: groupOf(p).label });
  const suggest = {};
  for (const t of types) {
    const rx = TYPE_WORDS[t];
    const hits = rx ? panels.filter((p) => rx.test(`${p.name} ${p.sku} ${p.category || ''} ${p.subCategory || ''}`)) : [];
    suggest[t] = hits.slice(0, 6).map(brief);
  }
  return { options: panels.slice(0, 400).map(brief), suggest };
}

/**
 * The prices for a BOQ's panels (round 118): the price list given with it, else a price sheet inside
 * the BOQ workbook itself. A panel whose quantity was only assumed (no schedule, title or range)
 * takes the price list's quantity — the customer's PO is the commercial fact; any other difference
 * is named. Null when there is no price list. Mutates the panels' quantities, as readPanelBoq does.
 */
export function boqPricing(boq, { buffer, filename, priceBuffer, priceFilename } = {}) {
  const list = (priceBuffer?.length
    ? readPriceList(priceBuffer, priceFilename || 'prices.xlsx', { required: true })
    : (buffer?.length ? readPriceList(buffer, filename || 'workbook.xlsx') : null)) || sheetPriceList(boq);
  if (!list) return null;
  const match = matchPrices(boq.panels.map((p) => ({ key: p.sheet, sheet: p.sheet, name: p.name, alt: p.scheduleName || '' })), list.entries);
  const warnings = [...list.check.warnings];
  for (const p of boq.panels) {
    const x = match.byKey.get(p.sheet);
    if (!x || x.qty == null) continue;
    if (p.quantitySource === 'DEFAULT') { p.quantity = x.qty; p.quantitySource = 'PRICE_LIST'; }
    else if (Math.abs(x.qty - p.quantity) > 1e-9) {
      warnings.push({ kind: 'QTY', message: `${p.name}: the price list orders ${x.qty}, the BOQ ${p.quantity} (from the ${String(p.quantitySource).toLowerCase().replace('_', ' ')}) — ${p.quantity} taken; check it.` });
    }
  }
  for (const p of boq.panels) {
    const x = match.byKey.get(p.sheet);
    if (x?.how === 'CLOSE') warnings.push({ kind: 'CLOSE', message: `${p.name} is priced from "${x.name}" (row ${x.row}) — a close name, not the same one; confirm it.` });
    if (x?.excluded) warnings.push({ kind: 'EXCLUDED', message: `${p.name}: the price list marks "${x.name}" as ${x.status || 'removed'} — left off the order unless you tick it.` });
  }
  return { list, match, warnings };
}

/**
 * The prices written on the panel sheets themselves (round 119) — a BOM import file prepared with the
 * PO's prices carries "Panel price each", "Panel qty" and the discount beside each panel's table
 * (panelBoq.readPanelPrice) — as a price list, each line naming its own sheet. Used when no price
 * list is given and the workbook has no price sheet. Null when no sheet carries a price.
 */
export function sheetPriceList(boq) {
  const priced = boq.panels.filter((p) => p.sheetPrice);
  if (!priced.length) return null;
  const r2 = (n) => Math.round(n * 100) / 100;
  const entries = priced.map((p) => ({
    row: p.sheetPrice.row, sheet: p.sheet, sno: p.sheetPrice.sno != null ? String(p.sheetPrice.sno) : null, name: (p.sheetPrice.name || p.name).slice(0, 200),
    boqSheet: p.sheet, rate: p.sheetPrice.rate, qty: p.sheetPrice.qty, amount: p.sheetPrice.qty != null ? r2(p.sheetPrice.rate * p.sheetPrice.qty) : null, status: null, excluded: false,
  }));
  const list = { file: boq.file, sheet: 'the panel sheets', headerRow: null, entries, skipped: [], totals: {}, fromSheets: true, otherSheets: [] };
  const check = checkPriceList(list);
  const discounts = [...new Set(priced.map((p) => p.sheetPrice.discountPercent).filter((d) => d != null).map((d) => Math.round(d * 1e10) / 1e10))];
  check.discount = discounts.length === 1 ? { percent: discounts[0], printedPercent: null, amount: null, text: 'on the panel sheets', row: null } : null;
  if (discounts.length > 1) check.warnings.push({ kind: 'DISCOUNT', message: `The panel sheets give ${discounts.length} different discounts — set the order's discount yourself.` });
  if (priced.length < boq.panels.length) {
    check.warnings.push({ kind: 'UNPRICED', message: `${boq.panels.length - priced.length} panel sheet(s) carry no price: ${boq.panels.filter((p) => !p.sheetPrice).slice(0, 4).map((p) => p.sheet).join(', ')}${boq.panels.length - priced.length > 4 ? ' …' : ''}.` });
  }
  return { ...list, check };
}

/**
 * Reads the BOQ, and when the file is not one says what it is instead: a price list put in the
 * BOQ box is the commonest mix-up (round 119).
 */
function readBoq(buffer, filename) {
  try { return readPanelBoq(buffer, filename || 'workbook.xlsx'); } catch (e) {
    if (e?.details?.kind === 'NO_PANEL_SHEET') {
      const list = readPriceList(buffer, filename || 'workbook.xlsx');
      if (list) throw badRequest(`"${filename}" is a price list (sheet "${list.sheet}", ${list.entries.length} priced lines), not a panel BOQ. Put it in the price list box, and choose the BOQ workbook — a sheet per panel with its components — as the BOQ.`);
    }
    throw e;
  }
}

/** The pricing part of a preview: what the price list says, what it matched, what is left over. */
function pricingBrief(pricing, panels) {
  if (!pricing) return null;
  const { list, match } = pricing;
  const hows = { SHEET: 0, EXACT: 0, CLOSE: 0 };
  for (const x of match.byKey.values()) hows[x.how] += 1;
  return {
    file: list.file, sheet: list.sheet, headerRow: list.headerRow, entries: list.entries.length, fromSheets: Boolean(list.fromSheets),
    matched: match.byKey.size, how: hows,
    unpriced: panels.filter((p) => !match.byKey.has(p.sheet)).map((p) => p.name),
    unmatched: match.unmatchedEntries,
    skipped: list.skipped.slice(0, 50),
    totals: { grandTotal: list.check.grandTotal, lineTotal: list.check.lineTotal, qtyTotal: list.check.qtyTotal, printedQty: list.totals.grand?.qty ?? null, net: list.check.net },
    discount: list.check.discount,
    warnings: pricing.warnings,
  };
}

/** Reads a BOQ (and its prices) for the "new order from a BOQ" screen. Nothing is saved. */
export async function previewBoq({ buffer, filename, priceBuffer, priceFilename }) {
  if (!buffer?.length) throw badRequest('Choose the BOQ workbook (.xlsx).');
  const boq = readBoq(buffer, filename);
  const pricing = boqPricing(boq, { buffer, filename, priceBuffer, priceFilename });
  const comps = boq.panels.flatMap((p) => p.lines.map((l) => ({ key: materialKey(l.description, l.make), description: l.description, make: l.make, catalogueNo: l.catalogueNo, unit: l.uom, item: null })));
  const known = await resolveMaterials(comps);
  const products = await productChoices(boq.summary.types);
  const units = boq.panels.reduce((t, p) => t + p.quantity, 0);
  const sources = {};
  for (const p of boq.panels) sources[p.quantitySource] = (sources[p.quantitySource] || 0) + 1;
  return {
    file: boq.file, schedule: boq.schedule, spares: boq.spares, warnings: boq.warnings,
    summary: {
      ...boq.summary, units, materialsKnown: known.size, quantitySources: sources,
      /* The totals check shown before anything is created. */
      check: {
        scheduledPanels: boq.schedule ? boq.schedule.entries.filter((e) => e.sheet).reduce((u, e) => u + (Number(e.qty) || 0), 0) : null,
        scheduleNotPanels: boq.schedule ? boq.schedule.entries.filter((e) => !e.sheet).map((e) => `${e.name} (${e.qty})`) : [],
        panelsRead: units,
        componentRows: boq.summary.lines,
        skippedRows: boq.panels.reduce((u, p) => u + p.skipped.length, 0),
        feederHeadings: boq.warnings.filter((w) => w.kind === 'FEEDER').length,
        assumedQuantities: sources.DEFAULT || 0,
      },
    },
    pricing: pricingBrief(pricing, boq.panels),
    panels: boq.panels.map((p, i) => {
      const x = pricing?.match.byKey.get(p.sheet) || null;
      return {
        no: i + 1, sheet: p.sheet, name: p.name, type: p.type, quantity: p.quantity, quantitySource: p.quantitySource, scheduleName: p.scheduleName || null,
        feeders: p.sections.map((s) => ({ code: s.code, title: s.title, sets: s.sets, note: s.note })),
        components: p.lines.length, units: r6(p.lines.reduce((u, l) => u + l.qty, 0)), skipped: p.skipped,
        price: x ? { rate: x.rate, qty: x.qty, amount: x.amount, row: x.row, sheet: x.sheet, name: x.name, how: x.how, score: x.score, excluded: x.excluded, status: x.status } : null,
        lines: p.lines.map((l) => [l.section, l.description, l.make, l.catalogueNo, l.qty, l.uom]),
      };
    }),
    products,
  };
}

/* A request's number: finite, else null. */
const numIn = (v) => (v == null || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : NaN));

/**
 * Punches the sales order from a BOQ: one line per panel (quantity from the schedule), the panel's
 * BOM on the line as its cost sheet, the product chosen per panel type. Read again from the file —
 * what the screen sent is not trusted for the BOM. A DRAFT order, like any punched order; Sales
 * confirms it the usual way.
 *
 * Prices (round 118): each line's rate is what the screen sends — Sales decides — but where it came
 * from is worked out here, from the price list read again: the listed rate (PRICE_LIST, with its
 * row) or a rate typed over it (MANUAL, the listed one kept beside it). The discount is the order's
 * (the price list's, by default) unless a line has its own.
 */
export async function createOrderFromBoq({ buffer, filename, priceBuffer, priceFilename, body = {}, actor, session }) {
  const boq = readBoq(buffer, filename);
  const pricing = boqPricing(boq, { buffer, filename, priceBuffer, priceFilename });
  if (!isId(body.customer)) throw badRequest('Choose the customer.');
  const orderDiscount = discountOf(body.discountPercent, 'The order discount');
  const products = body.products && typeof body.products === 'object' ? body.products : {};
  const perSheet = new Map((Array.isArray(body.lines) ? body.lines : []).map((l) => [String(l.sheet), l]));
  const missing = [];
  const lines = [];
  /* The sheets are stored beside the order (OrderPanelSheet), each under the key its line keeps. */
  const sheetEntries = [];
  const { keyFor } = await import('./orderPanelSheets.js');
  const priced = { list: 0, typed: 0, none: 0 };
  for (const p of boq.panels) {
    const choice = perSheet.get(p.sheet) || {};
    if (choice.include === false) continue;
    const product = choice.product || products[p.type];
    if (!isId(product)) { missing.push(`${p.name} (${p.type})`); continue; }
    const quantity = Number(choice.quantity ?? p.quantity);
    if (!(quantity > 0) || !Number.isFinite(quantity)) throw badRequest(`${p.name}: the quantity must be more than 0.`);
    const listed = pricing?.match.byKey.get(p.sheet) || null;
    const given = numIn(choice.rate);
    const rate = given ?? (listed ? listed.rate : 0);
    if (!(rate >= 0) || !Number.isFinite(rate)) throw badRequest(`${p.name}: the rate cannot be negative.`);
    const ownDiscount = discountOf(choice.discountPercent, `${p.name}: the discount`);
    const discountPercent = ownDiscount ?? orderDiscount;
    let price;
    if (listed && Math.abs(rate - listed.rate) < 0.005) {
      price = { source: 'PRICE_LIST', file: pricing.list.file.slice(0, 200), sheet: listed.sheet, row: listed.row, name: listed.name.slice(0, 200), how: listed.how, listRate: listed.rate, at: new Date() };
      priced.list += 1;
    } else if (rate > 0) {
      price = { source: 'MANUAL', at: new Date(), ...(listed ? { file: pricing.list.file.slice(0, 200), sheet: listed.sheet, row: listed.row, name: listed.name.slice(0, 200), how: listed.how, listRate: listed.rate } : {}) };
      priced.typed += 1;
    } else priced.none += 1;
    let sheet;
    try { sheet = normalizeSheet(panelToSheet(p)); } catch (e) { throw badRequest(`${p.name}: ${e.message}`); }
    const sheetKey = keyFor();
    sheetEntries.push({ sheetKey, title: p.name.slice(0, 120), sheet, source: `BOQ ${boq.file}, sheet "${p.sheet}"` });
    lines.push({
      item: product, quantity, rate,
      ...(discountPercent ? { discountPercent, discountPct: discountPercent } : {}),
      description: `${p.name}${p.scheduleName && norm(p.scheduleName) !== norm(p.name) ? ` (${p.scheduleName.replace(/\.$/, '')})` : ''}`.slice(0, 300),
      /* The BOQ's own figures, kept for the reconciliation: panels on its schedule, component rows, and the
         total of their quantities for one panel. */
      panel: { title: p.name.slice(0, 120), printBom: true, sheetKey,
        boq: { file: boq.file, sheet: p.sheet, name: p.name, quantity: p.quantity, components: p.lines.length, units: r6(p.lines.reduce((u, l) => u + l.qty, 0)) },
        ...(price ? { price } : {}) },
    });
  }
  if (missing.length) throw badRequest(`Choose the product for: ${missing.slice(0, 6).join('; ')}${missing.length > 6 ? ` and ${missing.length - 6} more` : ''}.`);
  if (!lines.length) throw badRequest('No panel is left on the order.');
  const voltageLines = lines.filter(l => /\d\s*kv\b/i.test(l.panel.title));
  if (voltageLines.length) {
    const productsById = await M('Item').find({ _id: { $in: voltageLines.map(l => l.item) }, isProduct: true, isActive: { $ne: false } }).select('name').session(session || null).lean();
    for (const line of voltageLines) {
      const product = productsById.find(p => S(p) === S(line.item));
      if (!product) throw badRequest('Select an active panel product for ' + line.panel.title);
      const warning = panelWarning(line, product);
      if (warning) throw badRequest(line.panel.title + ' — ' + warning);
    }
  }
  const priceNote = pricing ? `Prices from ${pricing.list.file} ("${pricing.list.sheet}"): ${priced.list} line(s) at the listed rate, ${priced.typed} typed${priced.none ? `, ${priced.none} without a rate` : ''}${orderDiscount ? `; discount ${orderDiscount}%` : ''}` : null;
  const payload = {
    customer: body.customer, lines,
    customerPoNumber: body.customerPoNumber || undefined, customerPoDate: body.customerPoDate || undefined,
    deliveryDate: body.deliveryDate || undefined, promisedDate: body.deliveryDate || undefined,
    remarks: [body.remarks, `Panels from BOQ ${boq.file} (${boq.panels.length} sheets, ${lines.reduce((t, l) => t + l.quantity, 0)} panels)`, priceNote].filter(Boolean).join('\n').slice(0, 2000),
  };
  const result = await seams.punchManual({ payload, actor, session });
  /* Only the sheets of the lines that are on the order. */
  const onOrder = new Set((result.order.lines || []).map((l) => l.panel?.sheetKey).filter(Boolean));
  await seams.saveSheets(result.order, sheetEntries.filter((e) => onOrder.has(e.sheetKey)), { session });
  await seams.audit({ action: 'CREATE', module: 'sales', entityType: 'SalesOrder', entityId: result.order._id, entityNumber: result.order.number, actor,
    message: `Punched from panel BOQ ${boq.file}: ${lines.length} panel line(s), ${lines.reduce((t, l) => t + l.quantity, 0)} panel(s), each with its BOM${priceNote ? `. ${priceNote}` : ''}` }).catch(() => {});
  return result;
}

/* ------------------------------------------------------------------------------------------- *
 * 2. Materials of an order
 * ------------------------------------------------------------------------------------------- */

/** Every distinct component of the order's panels, matched or not, with suggestions for the rest. */
export async function orderMaterials(soId, { suggest = true, ai = false } = {}) {
  const order = await loadOrder(soId);
  const sheets = await sheetsOf(order);
  const agg = new Map();
  const all = [];
  for (const [i, l] of (order.lines || []).entries()) {
    const sh = sheets.get(S(l._id));
    if (!sh) continue;
    for (const c of sheetComponents(sh.sheet)) {
      all.push(c);
      const a = agg.get(c.key) || { key: c.key, description: c.description, make: c.make, catalogueNo: c.catalogueNo, unit: c.unit, panels: new Set(), perPanel: [], totalQty: 0 };
      a.panels.add(i + 1);
      a.totalQty = r6(a.totalQty + c.qty * (Number(l.quantity) || 1));
      if (!a.catalogueNo && c.catalogueNo) a.catalogueNo = c.catalogueNo;
      agg.set(c.key, a);
    }
  }
  const resolved = await resolveMaterials(all);
  const rows = [...agg.values()].map((a) => {
    const r = resolved.get(a.key);
    return { key: a.key, description: a.description, make: a.make, catalogueNo: a.catalogueNo, unit: a.unit, unitCode: unitCode(a.unit),
      panels: a.panels.size, lineNos: [...a.panels].sort((x, y) => x - y), totalQty: a.totalQty,
      matched: Boolean(r), how: r?.how || null, item: r?.item || null };
  }).sort((x, y) => Number(x.matched) - Number(y.matched) || y.panels - x.panels || x.description.localeCompare(y.description));
  if (suggest) {
    const open = rows.filter((r) => !r.matched);
    if (open.length) {
      const { filter } = await materialScope(order.plant);
      const items = await M('Item').find({ ...filter, deletedAt: null, isActive: { $ne: true }, isProduct: { $ne: true } })
        .select('sku name type uom').populate('uom', 'code').lean();
      const { matchAgainstPlantItems } = await import('./aiWorkOrderBom.js');
      const { groqEnabled } = await import('./groqAI.js');
      const matches = await matchAgainstPlantItems(open.map(r => ({
        rawName: r.description, rawSku: r.catalogueNo, rawUom: r.unitCode || r.unit, make: r.make, quantity: r.totalQty,
      })), { items, useAi: ai && groqEnabled() });
      for (const [i, match] of matches.entries()) {
        const candidates = [match.item, ...match.candidates].filter(Boolean);
        open[i].suggestions = [...new Map(candidates.map(c => [S(c), c])).values()].slice(0, 4);
        open[i].aiPick = match.match === 'AI_NAME_MATCH' ? S(match.item) : null;
      }
    }
  }
  return {
    order: { plant: order.plant, _id: order._id, number: order.number, customer: order.customer, confirmed: isConfirmed(order) },
    materials: rows,
    summary: { total: rows.length, matched: rows.filter((r) => r.matched).length, unmatched: rows.filter((r) => !r.matched).length },
  };
}

/**
 * Saves matches: { key, item } picks a Store Master item; { key, create: true } creates the item
 * (needs Item Master create permission — `mayCreate`) in the chosen material group. Remembered for
 * every later order. Descriptions are taken from the order, not from the request.
 */
export async function saveMaterials({ soId, entries = [], materialGroup, actor, mayCreate = false }) {
  if (!Array.isArray(entries) || !entries.length) throw badRequest('Nothing to save.');
  if (entries.length > 1000) throw badRequest('At most 1000 materials at a time.');
  const view = await orderMaterials(soId, { suggest: false });
  const byKey = new Map(view.materials.map((m) => [m.key, m]));
  const wantsCreate = entries.some((e) => e?.create);
  if (wantsCreate && !mayCreate) throw Object.assign(new Error('Creating items on the Store Master needs the Item Master create permission — ask the store, or match these to existing items.'), { status: 403, statusCode: 403, expose: true, code: 'FORBIDDEN' });
  let group = null;
  if (wantsCreate) {
    if (!isId(materialGroup)) throw badRequest('Choose the material group the new items go in — their codes come from it.');
    group = await M('MaterialGroup').findById(materialGroup).select('code name isActive').lean();
    if (!group || group.isActive === false) throw badRequest('That material group is not available.');
  }
  const pickIds = [...new Set(entries.filter((e) => e?.item).map((e) => S(e.item)))];
  if (pickIds.some((id) => !isId(id))) throw badRequest('An item chosen is not valid.');
  const { filter, owner } = await materialScope(view.order.plant);
  const picked = pickIds.length ? await M('Item').find({ ...filter, deletedAt: null, _id: { $in: pickIds.map(oid) } }).select('sku name isProduct isActive uom').populate('uom','code').lean() : [];
  const pickedById = new Map(picked.map((i) => [S(i._id), i]));
  const uoms = await M('Uom').find({}).select('code').lean();
  const uomByCode = new Map(uoms.map((u) => [u.code, u._id]));
  const index = wantsCreate ? materialIndex(await M('Item').find(filter)
    .select('sku name isProduct isActive deletedAt description uom').populate('uom','code').lean()) : null;
  const out = { matched: 0, created: 0, reused: 0, errors: [] };
  const now = new Date();
  for (const e of entries) {
    const m = byKey.get(String(e?.key || ''));
    if (!m) { out.errors.push({ key: e?.key, message: 'Not a material of this order.' }); continue; }
    let item = null; let source = 'MATCHED';
    if (e.item) {
      const it = pickedById.get(S(e.item));
      if (!it) { out.errors.push({ key: m.key, message: `${m.description}: the item chosen is not on the Store Master.` }); continue; }
      if (it.isProduct) { out.errors.push({ key: m.key, message: `${m.description}: ${it.sku} is a product, not a material.` }); continue; }
      if (it.isActive === false) { out.errors.push({ key: m.key, message: `${m.description}: ${it.sku} is inactive.` }); continue; }
      if (!compatible(m, it)) { out.errors.push({ key: m.key, message: m.description + ' — verify rating, family and stock unit.' }); continue; }
      item = it; out.matched += 1;
    } else if (e.create) {
      if (m.matched) { out.errors.push({ key: m.key, message: m.description + ' already matched. Refresh the list.' }); continue; }
      /* Named by its description alone (round 115): the same component in another make is the same
         item — its makes are listed on it, not put in its name. */
      const name = itemNameFor(m.description);
      let twin;
      try { twin = index.find(m); } catch (err) { out.errors.push({ key: m.key, message: err.message }); continue; }
      if (twin) {
        item = twin; out.reused += 1;
        const desc = withMakes(twin.description, [m.make]);
        if (desc !== clean(twin.description)) await M('Item').updateOne({ _id: twin._id }, { $set: { description: desc, updatedBy: actor?._id } });
      } else {
        const { nextItemCode } = await import('./itemCodes.js');
        const uom = uomByCode.get(m.unitCode);
        if (!uom) { out.errors.push({ key: m.key, message: m.description + ' — unknown unit. Check Store Master.' }); continue; }
        const doc = await insertMaterial(M('Item'), owner, {
          sku: await nextItemCode(group._id), name, type: 'RAW', uom, materialGroup: group._id, category: group.name,
          description: withMakes(m.catalogueNo ? `Cat. no.: ${m.catalogueNo}` : '', [m.make]) || undefined,
          isProduct: false, isActive: true, createdBy: actor?._id,
          notes: `Created from the panel BOM of ${view.order.number} (round 114)`,
        });
        item = doc.toObject(); index.add({ ...item, uom: { code: m.unitCode } }); source = 'CREATED'; out.created += 1;
        await recordAudit({ action: 'CREATE', module: 'inventory', entityType: 'Item', entityId: doc._id, entityNumber: doc.sku, actor,
          message: `Item ${doc.name} created from the panel BOM of ${view.order.number}` }).catch(() => {});
      }
    } else { out.errors.push({ key: m.key, message: `${m.description}: choose an item or create one.` }); continue; }
    await M('MaterialAlias').updateOne({ key: owner ? String(owner) + ':' + m.key : m.key }, {
      $set: { description: m.description, make: m.make, unit: m.unit, item: item._id, itemSku: item.sku, itemName: item.name, source, setBy: actor?._id, setByName: nameOf(actor), setAt: now, updatedBy: actor?._id },
      $setOnInsert: { firstSeenOn: view.order.number, createdBy: actor?._id },
    }, { upsert: true });
  }
  await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'SalesOrder', entityId: view.order._id, entityNumber: view.order.number, actor,
    message: `Panel materials matched: ${out.matched} to existing items, ${out.created} item(s) created${out.reused ? `, ${out.reused} already on the master` : ''}${out.errors.length ? `; ${out.errors.length} not saved` : ''}` }).catch(() => {});
  return { ...out, ...(await orderMaterials(soId)) };
}

/* ------------------------------------------------------------------------------------------- *
 * 3. BOMs from the panel sheets
 * ------------------------------------------------------------------------------------------- */

/**
 * One component per item for a panel sheet's components: the same item in several feeders is summed;
 * the feeders and the makes the BOQ allows are noted on the line (the make is not part of the item —
 * round 115). `missing` are the descriptions not matched to the Store Master. Pure but for the
 * resolved map it is given.
 */
export function panelComponents(cs, resolved) {
  const missing = [...new Set(cs.filter((c) => !resolved.get(c.key)).map((c) => c.description))];
  if (missing.length) return { components: null, missing };
  const byItem = new Map();
  for (const c of cs) {
    const it = resolved.get(c.key).item;
    const x = byItem.get(S(it._id)) || { item: it._id, quantity: 0, feeders: new Set(), makes: new Map() };
    x.quantity = r6(x.quantity + c.qty);
    if (c.feeder) x.feeders.add(c.feeder);
    if (isNamedMake(c.make)) x.makes.set(makeKey(c.make), clean(c.make));
    byItem.set(S(it._id), x);
  }
  const components = [...byItem.values()].map((x) => ({
    item: x.item, quantity: x.quantity, scrapPct: 0,
    remarks: [x.makes.size ? `${x.makes.size > 1 ? 'Makes' : 'Make'}: ${[...x.makes.values()].join('; ')}` : '', x.feeders.size ? `Feeders ${[...x.feeders].join(', ')}` : '']
      .filter(Boolean).join(' · ').slice(0, 300) || undefined,
  }));
  return { components, missing: [] };
}

/** What differs between two component lists, item by item: [{ item, a, b }]. Pure. Tested. */
export function componentDiff(a = [], b = []) {
  const qa = new Map(); const qb = new Map();
  for (const c of a) qa.set(S(c.item), r6((qa.get(S(c.item)) || 0) + (Number(c.quantity) || 0)));
  for (const c of b) qb.set(S(c.item), r6((qb.get(S(c.item)) || 0) + (Number(c.quantity) || 0)));
  return [...new Set([...qa.keys(), ...qb.keys()])].filter((k) => Math.abs((qa.get(k) || 0) - (qb.get(k) || 0)) > 1e-6).map((k) => ({ item: k, a: qa.get(k) || 0, b: qb.get(k) || 0 }));
}

/**
 * The approved BOM already made for this panel (round 120): the same product, exactly these items and
 * quantities (bomNumbering.fingerprint). A panel ordered again — the same BOQ on a new order, a
 * repeat order — takes the BOM it was built to, instead of a new version of the same thing. Of
 * several, the customer's own first, then the newest. Only APPROVED counts: a draft or a revision
 * under review is not a BOM anyone builds to yet (findIdenticalBom returned the newest of any status,
 * so an identical draft hid the approved one).
 */
export async function findApprovedTwin({ item, components, customer }) {
  const { fingerprint } = await import('./bomNumbering.js');
  const fp = fingerprint(components.map((c) => ({ item: c.item, quantity: c.quantity, scrapPct: 0 })));
  const cands = await M('Bom').find({ item, status: 'APPROVED' })
    .select('number code version status fingerprint components.item components.quantity components.scrapPct customer customerName salesOrderNumber').sort({ version: -1 }).lean();
  const same = cands.filter((b) => (b.fingerprint || fingerprint(b.components)) === fp);
  return same.find((b) => customer && S(b.customer) === S(customer)) || same[0] || null;
}

/**
 * Why no approved BOM matched, for the screen: the nearest approved BOM of the product (the customer's
 * first) and what differs; or an identical approved BOM that belongs to another product. Null when
 * there is neither.
 */
async function nearestApproved({ item, components, customer }) {
  const { fingerprint } = await import('./bomNumbering.js');
  const cands = await M('Bom').find({ item, status: 'APPROVED' })
    .select('number code version components.item components.quantity customer customerName salesOrderNumber').sort({ version: -1 }).limit(200).lean();
  let best = null;
  for (const b of cands) {
    const d = componentDiff(components, b.components).length;
    const mine = customer && S(b.customer) === S(customer);
    if (!best || d < best.d || (d === best.d && mine && !best.mine)) best = { b, d, mine };
  }
  const fp = fingerprint(components.map((c) => ({ item: c.item, quantity: c.quantity, scrapPct: 0 })));
  const other = await M('Bom').findOne({ fingerprint: fp, status: 'APPROVED', item: { $ne: item } }).select('number code version item salesOrderNumber').populate('item', 'sku name').lean();
  if (!best && !other) return null;
  return {
    nearest: best && best.d <= 25 ? { _id: best.b._id, label: `${best.b.number || best.b.code} v${best.b.version}`, salesOrderNumber: best.b.salesOrderNumber || null, customerName: best.b.customerName || null, differences: best.d,
      examples: componentDiff(components, best.b.components).slice(0, 5) } : null,
    otherProduct: other ? { _id: other._id, label: `${other.number || other.code} v${other.version}`, product: other.item ? `${other.item.sku} — ${other.item.name}` : null, salesOrderNumber: other.salesOrderNumber || null } : null,
  };
}

/** For a panel line without a BOM: the approved BOM it can take, or why there is none (round 120). */
export async function bomSuggestion({ order, line, sheet }) {
  const cs = sheetComponents(sheet);
  const { components, missing } = panelComponents(cs, await resolveMaterials(cs));
  if (missing.length) return { kind: 'UNMATCHED', missing: missing.length };
  const customer = order.customer?._id || order.customer;
  const twin = await findApprovedTwin({ item: line.item, components, customer });
  if (twin) {
    return { kind: 'TWIN', bom: { _id: twin._id, label: `${twin.number || twin.code} v${twin.version}`, salesOrderNumber: twin.salesOrderNumber || null, customerName: twin.customerName || null, sameCustomer: Boolean(customer) && S(twin.customer) === S(customer) }, items: components.length };
  }
  const near = await nearestApproved({ item: line.item, components, customer });
  if (!near) return { kind: 'NONE', items: components.length };
  const ids = (near.nearest?.examples || []).map((d) => d.item);
  const names = ids.length ? new Map((await M('Item').find({ _id: { $in: ids.map(oid) } }).select('sku name').lean()).map((i) => [S(i._id), `${i.sku} ${i.name}`])) : new Map();
  if (near.nearest) near.nearest.examples = near.nearest.examples.map((d) => ({ ...d, name: names.get(S(d.item)) || S(d.item) }));
  return { kind: 'NEAR', items: components.length, ...near };
}

/**
 * The BOM of each panel line (all, or `lineIds`) from its sheet.
 *
 *   an identical approved BOM exists   the line takes it (REUSED) — on a draft order too: nothing new
 *                                      is approved, the line points at what was approved before
 *   none, the order confirmed          the BOM is made, approved with the order (MADE)
 *   none, the order a draft            left (WAITS): a new BOM is approved with the order, so it is
 *                                      made when the order is confirmed; the nearest one is named
 *   a material not on the Store Master left (UNMATCHED), named
 *   the line already has its BOM       kept (a change is a revision of it)
 *
 * On a confirmed order every line's BOM is also in its order package, and work orders already open
 * on the line without a BOM take it. `onlyExisting` links twins and makes nothing (the punch does
 * this straight after creating the order).
 */
export async function makePanelBoms({ soId, lineIds, actor, onlyExisting = false }) {
  const order = await loadOrder(soId);
  const confirmed = isConfirmed(order);
  const sheets = await sheetsOf(order);
  const want = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(String)) : null;
  const targets = (order.lines || []).map((l, i) => ({ l, no: i + 1 })).filter(({ l }) => (!want || want.has(S(l._id))) && sheets.has(S(l._id)));
  if (!targets.length) throw badRequest('None of the lines chosen carries a panel BOM.');
  const comps = new Map(targets.map(({ l }) => [S(l._id), sheetComponents(sheets.get(S(l._id)).sheet)]));
  const resolved = await resolveMaterials([...comps.values()].flat());
  const existingIds = targets.map(({ l }) => l.bom).filter(Boolean);
  const existing = existingIds.length ? await M('Bom').find({ _id: { $in: existingIds } }).select('number code version status components.item').lean() : [];
  const exById = new Map(existing.map((b) => [S(b._id), b]));
  const productIds = [...new Set(targets.map(({ l }) => S(l.item)))];
  const products = await M('Item').find({ _id: { $in: productIds.map(oid) } }).select('sku name uom').lean();
  const productById = new Map(products.map((p) => [S(p._id), p]));
  const { fingerprint, bomNumberFor } = await import('./bomNumbering.js');
  const op = await import('./orderPackages.js');
  const { attachEngineering } = await import('./orderWorkflow.js');
  const customer = order.customer?._id || order.customer;

  /* On a confirmed order: the BOM in the line's order package, and open work orders without a BOM take it. */
  const settle = async (l, bom, source) => {
    if (!confirmed) return { attached: [], notAttached: [] };
    const pkg = await op.ensurePackage({ salesOrder: order._id, lineId: l._id, actor });
    if (pkg) {
      await op.noteBom(pkg._id, bom._id, { source, actor, note: "The order's panel BOM" });
      if (source === 'ORDER') await M('Bom').collection.updateOne({ _id: bom._id }, { $set: { orderPackage: pkg._id, packageRef: pkg.ref } });
    }
    const open = await M('WorkOrder').find({ salesOrder: order._id, salesOrderLine: l._id, bom: null, pendingBom: null, status: { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED'] } }).select('number').lean();
    const attached = []; const notAttached = [];
    for (const w of open) {
      try { await attachEngineering({ workOrderId: w._id, bomId: bom._id, actor }); attached.push(w.number); }
      catch (err) { notAttached.push(`${w.number}: ${err.message}`); }
    }
    return { attached, notAttached };
  };

  const results = [];
  for (const { l, no } of targets) {
    const sh = sheets.get(S(l._id));
    const label = sh.title || l.description || `line ${no}`;
    const base = { lineId: l._id, lineNo: no, name: label };
    const warning = panelWarning(l, productById.get(S(l.item)));
    if (warning) { results.push({ ...base, state: 'SKIPPED', message: warning }); continue; }
    if (l.bom) {
      const b = exById.get(S(l.bom));
      const done = b && b.status === 'APPROVED' && !onlyExisting ? await settle(l, b, 'LIBRARY') : { attached: [], notAttached: [] };
      results.push({ ...base, state: 'HAS_BOM', bom: b ? { _id: b._id, label: `${b.number || b.code} v${b.version}`, status: b.status, components: (b.components || []).length } : null, ...done, message: 'Already has its BOM — a change is a revision of it.' });
      continue;
    }
    const product = productById.get(S(l.item));
    if (!product) { results.push({ ...base, state: 'SKIPPED', message: 'The line has no product.' }); continue; }
    const { components: found, missing } = panelComponents(comps.get(S(l._id)), resolved);
    if (missing.length) { results.push({ ...base, state: 'UNMATCHED', missing: missing.length, message: `${missing.length} material(s) not matched to the Store Master: ${missing.slice(0, 3).join('; ')}${missing.length > 3 ? ' …' : ''}` }); continue; }
    const itemDocs = await M('Item').find({ _id: { $in: found.map((c) => c.item) } }).select('uom').lean();
    const uomOf = new Map(itemDocs.map((i) => [S(i._id), i.uom]));
    const components = found.map((c) => ({ ...c, uom: uomOf.get(S(c.item)) || undefined }));

    let bom = await findApprovedTwin({ item: product._id, components, customer });
    let state = bom ? 'REUSED' : 'MADE';
    if (!bom && (!confirmed || onlyExisting)) {
      const why = await nearestApproved({ item: product._id, components, customer });
      results.push({ ...base, state: 'WAITS', near: why,
        message: `No approved BOM of ${product.sku} has exactly these ${components.length} items${why?.nearest ? ` — nearest ${why.nearest.label}${why.nearest.salesOrderNumber ? ` (${why.nearest.salesOrderNumber})` : ''} differs in ${why.nearest.differences}` : ''}${why?.otherProduct ? `; an identical one is on product ${why.otherProduct.product} (${why.otherProduct.label})` : ''}. ${confirmed ? 'Make it from the board.' : 'It is made when the order is confirmed.'}` });
      continue;
    }
    if (!bom) {
      const sourceText = sh.source === 'QUOTATION' ? `quotation ${sh.quotationNumber}` : sh.boq?.file ? `BOQ ${sh.boq.file}, sheet "${sh.boq.sheet}"` : 'the order line';
      const now = new Date();
      for (let attempt = 0; attempt < 4 && !bom; attempt += 1) {
        const top = await M('Bom').find({ item: product._id }).select('version').sort({ version: -1 }).limit(1).lean();
        try {
          const doc = await M('Bom').create({
            fingerprint: fingerprint(components.map((c) => ({ item: c.item, quantity: c.quantity, scrapPct: 0 }))),
            code: `BOM-${product.sku}`, item: product._id, version: (top[0]?.version || 0) + 1, kind: 'MANUFACTURING', quantity: 1, uom: product.uom,
            components, status: 'APPROVED',
            approval: { status: 'APPROVED', approvedBy: actor?._id, approvedAt: now },
            activatedBy: actor?._id, activatedAt: now,
            customer: order.customer?._id, customerName: order.customer?.name, customerCode: order.customer?.code,
            salesOrder: order._id, salesOrderNumber: order.number,
            importSource: `Panel BOM of ${order.number} line ${no} — ${label} (from ${sourceText})`.slice(0, 300),
            changeReason: `The order's panel BOM (${sourceText}), approved with ${order.number}`,
            notes: `${label}: made from the panel BOM written at ${sh.source === 'QUOTATION' ? 'the quotation' : 'order entry'}, one panel. Approved with the order ${order.number}; changes are a revision.`,
            createdBy: actor?._id,
          });
          bom = doc.toObject();
        } catch (err) {
          if (err?.code !== 11000) throw err;
        }
      }
      if (!bom) { results.push({ ...base, state: 'SKIPPED', message: 'The BOM could not be numbered — try again.' }); continue; }
      bom.number = await bomNumberFor({ item: product._id, plant: bom.plant });
      await M('Bom').collection.updateOne({ _id: bom._id }, { $set: { number: bom.number } });
      await recordAudit({ action: 'CREATE', module: 'production', entityType: 'Bom', entityId: bom._id, entityNumber: bom.number, actor,
        message: `${bom.number} v${bom.version} made from the panel BOM of ${order.number} line ${no} (${label}, from ${sourceText}): ${components.length} component(s), approved with the order` }).catch(() => {});
      state = 'MADE';
    }
    await M('SalesOrder').collection.updateOne({ _id: order._id, 'lines._id': l._id }, { $set: { 'lines.$.bom': bom._id, 'lines.$.bomVersion': bom.version } });
    const done = await settle(l, bom, state === 'MADE' ? 'ORDER' : 'LIBRARY');
    results.push({ ...base, state, bom: { _id: bom._id, label: `${bom.number || bom.code} v${bom.version}`, status: 'APPROVED', components: (bom.components || components).length, salesOrderNumber: bom.salesOrderNumber || null }, ...done });
  }
  const made = results.filter((r) => r.state === 'MADE').length;
  const reused = results.filter((r) => r.state === 'REUSED').length;
  if (made || reused) {
    await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor,
      message: `Panel BOMs: ${made} made, ${reused} identical approved BOM(s) used, ${results.length - made - reused} left` }).catch(() => {});
  }
  return { results, summary: { made, reused, hasBom: results.filter((r) => r.state === 'HAS_BOM').length, waits: results.filter((r) => r.state === 'WAITS').length, unmatched: results.filter((r) => r.state === 'UNMATCHED').length, skipped: results.filter((r) => r.state === 'SKIPPED').length } };
}

/* ------------------------------------------------------------------------------------------- *
 * 4. Work orders for many lines
 * ------------------------------------------------------------------------------------------- */

/** Opens one work order per line for what is left to plan, through the normal gate. */
export async function openPanelWorkOrders({ soId, lineIds, priority, requiredBy, actor }) {
  const order = await loadOrder(soId);
  const ow = await import('./orderWorkflow.js');
  const ready = ow.floorReadiness(order);
  if (!ready.ready) throw conflict(ready.reason);
  const want = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(String)) : null;
  const targets = (order.lines || []).map((l, i) => ({ l, no: i + 1 })).filter(({ l }) => !want || want.has(S(l._id)));
  if (!targets.length) throw badRequest('Choose the lines to open work orders for.');
  if (targets.length > 300) throw badRequest('At most 300 lines at a time.');
  const results = [];
  for (const { l, no } of targets) {
    try {
      const wo = await ow.openWorkOrder({ orderId: order._id, lineId: l._id, payload: { priority: priority || undefined, requiredBy: requiredBy || undefined }, actor });
      results.push({ lineId: l._id, lineNo: no, name: l.description, state: 'OPENED', workOrder: { _id: wo._id, number: wo.number, quantity: wo.quantity, bom: Boolean(wo.bom) } });
    } catch (err) {
      const planned = /fully planned/i.test(err.message);
      results.push({ lineId: l._id, lineNo: no, name: l.description, state: planned ? 'PLANNED' : 'FAILED', message: err.message });
    }
  }
  const opened = results.filter((r) => r.state === 'OPENED');
  if (opened.length) {
    await recordAudit({ action: 'CREATE', module: 'production', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor,
      message: `${opened.length} work order(s) opened in one go: ${opened.slice(0, 8).map((r) => r.workOrder.number).join(', ')}${opened.length > 8 ? ' …' : ''}` }).catch(() => {});
  }
  return { results, summary: { opened: opened.length, withBom: opened.filter((r) => r.workOrder.bom).length, planned: results.filter((r) => r.state === 'PLANNED').length, failed: results.filter((r) => r.state === 'FAILED').length } };
}

/* ------------------------------------------------------------------------------------------- *
 * 5. The panels board — every line of the order, where it stands
 * ------------------------------------------------------------------------------------------- */

const STAGE_WORDS = {
  ORDER_RECEIVED: 'Opened', ENGINEERING: 'Engineering', READY_FOR_PRODUCTION: 'Ready', MATERIAL_CHECK: 'Store check', MATERIAL_SHORTAGE: 'Shortage',
  MATERIAL_READY: 'Material ready', IN_PRODUCTION: 'In production', COMPLETED: 'Built', INSPECTION: 'Quality', QC_PASSED: 'QC passed',
  INVOICING: 'Accounts', CLOSED: 'Closed', CANCELLED: 'Cancelled',
};
const STAGE_RANK = Object.fromEntries(Object.keys(STAGE_WORDS).map((k, i) => [k, i]));

export async function orderPanels(soId) {
  const order = await loadOrder(soId);
  const [sheets, wos, pkgs] = await Promise.all([
    sheetsOf(order),
    M('WorkOrder').find({ salesOrder: order._id, status: { $ne: 'CANCELLED' } })
      .select('number quantity producedQty scrapQty status productionStage materialStatus salesOrderLine bom pendingBom qcApprovedAt releasedToFgQty dispatchedQty actualStart sentToInspectionAt designRevision designApprovalRequired')
      .sort({ createdAt: 1 }).lean(),
    M('OrderPackage').find({ salesOrder: order._id }).select('ref salesOrderLine').lean(),
  ]);
  /* The purchase requisitions raised for its work orders (round 118). */
  const prs = wos.length ? await M('MaterialRequest').find({ workOrder: { $in: wos.map((w) => w._id) }, status: { $ne: 'CANCELLED' } })
    .select('number status procurementStatus workOrder').sort({ createdAt: 1 }).lean() : [];
  const prsByWo = new Map();
  for (const r of prs) { const k = S(r.workOrder); if (!prsByWo.has(k)) prsByWo.set(k, []); prsByWo.get(k).push({ _id: r._id, number: r.number, status: r.status, procurementStatus: r.procurementStatus || null }); }
  const bomIds = [...new Set((order.lines || []).map((l) => l.bom).filter(Boolean).map(S))];
  const [boms, items] = await Promise.all([
    bomIds.length ? M('Bom').find({ _id: { $in: bomIds.map(oid) } }).select('number code version status components.item').lean() : [],
    M('Item').find({ _id: { $in: [...new Set((order.lines || []).map((l) => S(l.item)))].filter(isId).map(oid) } }).select('sku name category subCategory specSheet').lean(),
  ]);
  const { shopfloorOf } = await import('./shopfloors.js');
  const bomById = new Map(boms.map((b) => [S(b._id), b]));
  const itemById = new Map(items.map((i) => [S(i._id), i]));
  const pkgByLine = new Map(pkgs.map((p) => [S(p.salesOrderLine), p.ref]));
  const allComps = [];
  const compsByLine = new Map();
  for (const l of order.lines || []) {
    const sh = sheets.get(S(l._id));
    if (!sh) continue;
    const cs = sheetComponents(sh.sheet);
    compsByLine.set(S(l._id), cs);
    allComps.push(...cs);
  }
  const resolved = await resolveMaterials(allComps);
  const unmatchedKeys = new Set(allComps.filter((c) => !resolved.get(c.key)).map((c) => c.key));
  const wosByLine = new Map();
  for (const w of wos) { const k = S(w.salesOrderLine); if (!wosByLine.has(k)) wosByLine.set(k, []); wosByLine.get(k).push(w); }

  const rows = (order.lines || []).map((l, i) => {
    const sh = sheets.get(S(l._id));
    const cs = compsByLine.get(S(l._id)) || [];
    const keys = new Set(cs.map((c) => c.key));
    const unmatched = [...keys].filter((k) => unmatchedKeys.has(k)).length;
    const b = l.bom ? bomById.get(S(l.bom)) : null;
    const lw = wosByLine.get(S(l._id)) || [];
    const qty = Number(l.quantity) || 0;
    const planned = lw.reduce((t, w) => t + (Number(w.quantity) || 0), 0);
    const built = lw.reduce((t, w) => t + (Number(w.producedQty) || 0), 0);
    const qcPassed = lw.filter((w) => w.qcApprovedAt || ['QC_PASSED', 'INVOICING', 'CLOSED'].includes(w.productionStage)).reduce((t, w) => t + (Number(w.quantity) || 0), 0);
    const dispatched = lw.reduce((t, w) => t + (Number(w.dispatchedQty) || 0), 0);
    const item = itemById.get(S(l.item));
    const floor = item ? shopfloorOf(item) : null;
    let state;
    if (!sh) state = { key: 'NO_PANEL', label: 'No panel BOM' };
    else if (!b && unmatched) state = { key: 'MATCH', label: `${unmatched} material(s) to match` };
    else if (!b) state = { key: 'BOM', label: 'Ready to make the BOM' };
    else if (planned < qty) state = { key: 'WO', label: planned ? `${qty - planned} to put on a work order` : 'Open the work order' };
    else if (dispatched >= qty && qty > 0) state = { key: 'DONE', label: 'Dispatched' };
    else if (qcPassed >= qty && qty > 0) state = { key: 'DISPATCH', label: 'QC passed — to dispatch' };
    else if (built >= qty && qty > 0) state = { key: 'QUALITY', label: 'Built — with quality' };
    else {
      const low = lw.reduce((m, w) => (STAGE_RANK[w.productionStage] ?? 0) < (STAGE_RANK[m] ?? 99) ? w.productionStage : m, 'CLOSED');
      state = { key: 'PRODUCTION', label: STAGE_WORDS[low] || low };
    }
    return {
      lineId: l._id, lineNo: i + 1, description: l.description, quantity: qty,
      item: item ? { _id: item._id, sku: item.sku, name: item.name } : null,
      floor: floor ? { key: floor.key, label: floor.label } : null,
      type: panelType(sh?.title || l.description || item?.name || ''),
      panel: sh ? {
        title: sh.title, source: sh.source, quotationNumber: sh.quotationNumber || null, boq: sh.boq || null,
        feeders: Array.isArray(sh.sheet?.groups) ? sh.sheet.groups.length : 0, components: cs.length,
      } : null,
      materials: { distinct: keys.size, unmatched },
      bom: b ? { _id: b._id, label: `${b.number || b.code} v${b.version}`, status: b.status, components: (b.components || []).length } : null,
      packageRef: pkgByLine.get(S(l._id)) || null,
      workOrders: lw.map((w) => ({
        _id: w._id, number: w.number, quantity: w.quantity, stage: w.productionStage, stageLabel: STAGE_WORDS[w.productionStage] || w.productionStage,
        status: w.status, material: w.materialStatus, produced: Number(w.producedQty) || 0, bom: Boolean(w.bom), pendingBom: Boolean(w.pendingBom),
        drawing: Boolean(w.designRevision) || w.designApprovalRequired === false, fg: Number(w.releasedToFgQty) || 0, dispatched: Number(w.dispatchedQty) || 0,
        requisitions: prsByWo.get(S(w._id)) || [],
      })),
      /* The line's price (round 118): rate, discount, value before tax, where the rate came from. */
      rate: Number(l.rate) || 0, discountPercent: Number(l.discountPercent ?? l.discountPct ?? 0) || 0,
      value: lineValue(l.rate, qty, l.discountPercent ?? l.discountPct ?? 0),
      price: l.panel?.price?.source ? { source: l.panel.price.source, file: l.panel.price.file || null, row: l.panel.price.row || null, how: l.panel.price.how || null, listRate: l.panel.price.listRate ?? null } : null,
      planned, built, qcPassed, dispatched, state,
    };
  });
  const panelRows = rows.filter((r) => r.panel);
  const sum = (f) => rows.reduce((t, r) => t + f(r), 0);
  const summary = {
    lines: rows.length, units: sum((r) => r.quantity), panelLines: panelRows.length,
    materialsUnmatched: unmatchedKeys.size, materialsDistinct: new Set(allComps.map((c) => c.key)).size,
    withBom: rows.filter((r) => r.bom).length, linesWithWo: rows.filter((r) => r.workOrders.length).length,
    unitsPlanned: sum((r) => Math.min(r.planned, r.quantity)), built: sum((r) => Math.min(r.built, r.quantity)),
    qcPassed: sum((r) => Math.min(r.qcPassed, r.quantity)), dispatched: sum((r) => Math.min(r.dispatched, r.quantity)),
    /* Money and purchasing (round 118). */
    unpriced: rows.filter((r) => !(r.rate > 0)).length,
    value: Math.round(sum((r) => r.value) * 100) / 100,
    requisitions: prs.length,
    workOrdersOpen: wos.filter((w) => !['CANCELLED', 'CLOSED', 'COMPLETED'].includes(w.status)).length,
    workOrdersWithPr: wos.filter((w) => prsByWo.has(S(w._id))).length,
  };
  const { floorReadiness } = await import('./orderWorkflow.js');
  const handover = floorReadiness(order);
  let next;
  if (!isConfirmed(order)) next = { key: 'CONFIRM', label: 'Sales confirms the order', who: 'Sales' };
  else if (summary.materialsUnmatched) next = { key: 'MATCH', label: `Match ${summary.materialsUnmatched} material(s) to the Store Master`, who: 'Production / Design' };
  else if (panelRows.some((r) => !r.bom)) next = { key: 'BOM', label: `Make the BOM of ${panelRows.filter((r) => !r.bom).length} panel line(s)`, who: 'Production / Design' };
  else if (!handover.ready) next = { key: 'HANDOVER', label: handover.reason, who: 'Design' };
  else if (rows.some((r) => r.planned < r.quantity)) next = { key: 'WO', label: `Open work orders for ${rows.filter((r) => r.planned < r.quantity).length} line(s)`, who: 'Production planning' };
  else if (summary.dispatched >= summary.units && summary.units) next = { key: 'DONE', label: 'Every panel dispatched', who: '' };
  else next = { key: 'PRODUCTION', label: `${summary.built} of ${summary.units} built · ${summary.qcPassed} QC passed · ${summary.dispatched} dispatched`, who: 'Store / floor / quality' };
  return {
    order: {
      _id: order._id, number: order.number, customer: order.customer, status: order.status, confirmed: isConfirmed(order),
      customerPoNumber: order.customerPoNumber, deliveryDate: order.deliveryDate || order.promisedDate || null, handedOver: handover.ready, handoverReason: handover.ready ? null : handover.reason,
      subTotal: order.subTotal ?? null, discountTotal: order.discountTotal ?? null, taxTotal: order.taxTotal ?? null, grandTotal: order.grandTotal ?? null,
      invoiceStatus: order.invoiceStatus || 'NOT_INVOICED', updatedAt: order.updatedAt, reprice: repriceMode(order),
    },
    summary, next, rows,
    types: [...new Set(rows.map((r) => r.type))],
  };
}

/* ------------------------------------------------------------------------------------------- *
 * 6. A product's BOMs by customer — which customer, which BOM, which work orders
 * ------------------------------------------------------------------------------------------- */

export async function productBomTracker(itemId) {
  if (!isId(itemId)) throw notFound('Product not found');
  const product = await M('Item').findById(itemId).select('sku name category subCategory specSheet isProduct').lean();
  if (!product) throw notFound('Product not found');
  const [boms, wos, orders] = await Promise.all([
    M('Bom').find({ item: product._id }).select('number code version status customer customerName salesOrder salesOrderNumber packageRef importSource components.item createdAt').sort({ createdAt: -1 }).limit(2000).lean(),
    M('WorkOrder').find({ item: product._id }).select('number quantity producedQty productionStage status salesOrder salesOrderNumber salesOrderLine customer bom dispatchedQty createdAt').sort({ createdAt: -1 }).limit(3000).lean(),
    M('SalesOrder').find({ 'lines.item': product._id }).select('number customer status date confirmedAt lines._id lines.item lines.description lines.quantity lines.bom').sort({ date: -1 }).limit(1000).lean(),
  ]);
  const custIds = [...new Set([...orders.map((o) => S(o.customer)), ...boms.map((b) => S(b.customer)), ...wos.map((w) => S(w.customer))].filter(isId))];
  const customers = custIds.length ? await M('Customer').find({ _id: { $in: custIds.map(oid) } }).select('name code').lean() : [];
  const custById = new Map(customers.map((c) => [S(c._id), c]));
  const bomById = new Map(boms.map((b) => [S(b._id), b]));
  const bomBrief = (b) => (b ? { _id: b._id, label: `${b.number || b.code} v${b.version}`, status: b.status, components: (b.components || []).length, source: b.importSource || null, orderSpecific: Boolean(b.salesOrder) } : null);
  const woBrief = (w) => ({ _id: w._id, number: w.number, quantity: w.quantity, produced: Number(w.producedQty) || 0, dispatched: Number(w.dispatchedQty) || 0, stage: STAGE_WORDS[w.productionStage] || w.productionStage, bom: w.bom ? S(w.bom) : null });
  const byCustomer = new Map();
  const ensure = (cid) => {
    const k = cid || 'NONE';
    if (!byCustomer.has(k)) byCustomer.set(k, { customer: cid ? (custById.get(cid) || { _id: cid, name: '—' }) : null, orders: new Map(), boms: 0, workOrders: 0, units: 0 });
    return byCustomer.get(k);
  };
  const seenWo = new Set();
  for (const o of orders) {
    const c = ensure(S(o.customer));
    for (const [i, l] of (o.lines || []).entries()) {
      if (S(l.item) !== S(product._id)) continue;
      const lw = wos.filter((w) => S(w.salesOrder) === S(o._id) && S(w.salesOrderLine) === S(l._id));
      lw.forEach((w) => seenWo.add(S(w._id)));
      const b = l.bom ? bomById.get(S(l.bom)) : null;
      const ord = c.orders.get(S(o._id)) || { _id: o._id, number: o.number, status: o.status, date: o.date, lines: [] };
      ord.lines.push({ lineId: l._id, lineNo: i + 1, description: l.description, quantity: l.quantity, bom: bomBrief(b) || (lw[0]?.bom ? bomBrief(bomById.get(S(lw[0].bom))) : null), workOrders: lw.map(woBrief) });
      c.orders.set(S(o._id), ord);
      c.units += Number(l.quantity) || 0;
      c.workOrders += lw.length;
    }
  }
  /* Work orders not tied to an order line seen above (stock orders, older data). */
  const loose = wos.filter((w) => !seenWo.has(S(w._id)));
  for (const w of loose) {
    const c = ensure(isId(w.customer) ? S(w.customer) : null);
    const key = w.salesOrder ? S(w.salesOrder) : 'STOCK';
    const ord = c.orders.get(key) || { _id: w.salesOrder || null, number: w.salesOrderNumber || 'Without a sales order', lines: [] };
    ord.lines.push({ lineId: null, lineNo: null, description: '', quantity: w.quantity, bom: bomBrief(w.bom ? bomById.get(S(w.bom)) : null), workOrders: [woBrief(w)] });
    c.orders.set(key, ord); c.workOrders += 1;
  }
  for (const b of boms) if (b.customer) ensure(S(b.customer)).boms += 1;
  const list = [...byCustomer.values()].map((c) => ({ ...c, orders: [...c.orders.values()] }))
    .sort((a, b) => (a.customer ? 0 : 1) - (b.customer ? 0 : 1) || String(a.customer?.name || '').localeCompare(String(b.customer?.name || '')));
  const { groupOf } = await import('./productCatalog.js');
  return {
    product: { _id: product._id, sku: product.sku, name: product.name, group: groupOf(product).label },
    summary: { customers: list.filter((c) => c.customer).length, boms: boms.length, approved: boms.filter((b) => b.status === 'APPROVED').length, workOrders: wos.length, open: wos.filter((w) => !['CLOSED', 'CANCELLED'].includes(w.productionStage)).length },
    customers: list,
    library: boms.filter((b) => !b.customer && !b.salesOrder).map(bomBrief),
  };
}


/* ------------------------------------------------------------------------------------------- *
 * 7. Orders with panels — the list production works from
 * ------------------------------------------------------------------------------------------- */

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function panelOrderList({ q, limit = 100 } = {}) {
  const lim = Math.min(300, Math.max(1, Number(limit) || 100));
  const match = { status: { $ne: 'CANCELLED' }, $or: [{ 'lines.panel.sheet': { $exists: true } }, { 'lines.panel.sheetKey': { $exists: true } }, { 'lines.quotationLine': { $exists: true } }] };
  const text = String(q || '').trim();
  if (text) {
    const rx = new RegExp(esc(text), 'i');
    const cust = await M('Customer').find({ name: rx }).select('_id').limit(200).lean();
    match.$and = [{ $or: [{ number: rx }, { customerPoNumber: rx }, ...(cust.length ? [{ customer: { $in: cust.map((c) => c._id) } }] : [])] }];
  }
  const orders = await M('SalesOrder').find(match)
    .select('number customer status confirmedAt workflowStatus job productionHandoff storeHandoff date deliveryDate promisedDate customerPoNumber lines._id lines.quantity lines.bom lines.panel.title lines.panel.boq lines.quotationLine')
    .populate('customer', 'name').sort({ date: -1, _id: -1 }).limit(lim * 3).lean();
  const qLines = orders.flatMap((o) => (o.lines || []).filter((l) => !l.panel?.title && l.quotationLine).map((l) => l.quotationLine));
  const quoted = new Set();
  if (qLines.length) {
    const rows = await M('Quotation').aggregate([
      { $match: { 'lines._id': { $in: qLines } } }, { $unwind: '$lines' },
      { $match: { 'lines._id': { $in: qLines }, 'lines.panel.sheet': { $exists: true } } }, { $project: { id: '$lines._id' } },
    ]);
    rows.forEach((r) => quoted.add(S(r.id)));
  }
  const isPanel = (l) => Boolean(l.panel?.title || l.panel?.boq) || quoted.has(S(l.quotationLine));
  const withPanels = orders.filter((o) => (o.lines || []).some(isPanel)).slice(0, lim);
  const ids = withPanels.map((o) => o._id);
  const wo = ids.length ? await M('WorkOrder').aggregate([
    { $match: { salesOrder: { $in: ids }, status: { $ne: 'CANCELLED' } } },
    { $group: { _id: '$salesOrder', lines: { $addToSet: '$salesOrderLine' }, planned: { $sum: '$quantity' }, built: { $sum: { $ifNull: ['$producedQty', 0] } }, dispatched: { $sum: { $ifNull: ['$dispatchedQty', 0] } }, count: { $sum: 1 } } },
  ]) : [];
  const woBy = new Map(wo.map((w) => [S(w._id), w]));
  return withPanels.map((o) => {
    const pl = (o.lines || []).filter(isPanel);
    const w = woBy.get(S(o._id));
    const units = (o.lines || []).reduce((t, l) => t + (Number(l.quantity) || 0), 0);
    return {
      _id: o._id, number: o.number, customer: o.customer, customerPoNumber: o.customerPoNumber, date: o.date, deliveryDate: o.deliveryDate || o.promisedDate || null,
      confirmed: isConfirmed(o), source: pl.some((l) => l.panel?.boq) ? 'BOQ' : 'QUOTATION',
      lines: (o.lines || []).length, panelLines: pl.length, units, withBom: pl.filter((l) => l.bom).length,
      workOrders: w?.count || 0, linesWithWo: w?.lines?.length || 0, planned: w?.planned || 0, built: w?.built || 0, dispatched: w?.dispatched || 0,
    };
  });
}

/* ------------------------------------------------------------------------------------------- *
 * 8. Reconciliation — the BOQ, the BOM and the work orders agree, panel by panel, item by item
 * ------------------------------------------------------------------------------------------- */

const close = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) < 1e-6;

/**
 * For every panel line: the panel BOM as written (the order line's sheet or its quotation line),
 * the BOM the line carries, and the work orders on the line — compared item by item:
 *
 *   BOQ per panel  = the sum of the sheet's component rows of that item (all feeders)
 *   BOM per panel  = the BOM's quantity of the item                      → must equal the BOQ
 *   work orders    = the required quantity on the line's work orders, less any rounding the unit
 *                    added                                               → must equal BOM × panels on them
 *
 * and the line itself: panels on the order = panels in the BOQ schedule; panels on work orders =
 * panels ordered. Read-only. Nothing is corrected here — a difference is named for the person who
 * owns it (a BOM revision, a work order, the order line).
 */
export async function reconcileOrder(soId, { lineIds = null, detail = false } = {}) {
  const order = await loadOrder(soId);
  const sheets = await sheetsOf(order);
  const want = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(String)) : null;
  const targets = (order.lines || []).map((l, i) => ({ l, no: i + 1 })).filter(({ l }) => sheets.has(S(l._id)) && (!want || want.has(S(l._id))));
  const comps = new Map(targets.map(({ l }) => [S(l._id), sheetComponents(sheets.get(S(l._id)).sheet)]));
  const resolved = await resolveMaterials([...comps.values()].flat());
  const bomIds = [...new Set(targets.map(({ l }) => l.bom).filter(Boolean).map(S))];
  const [boms, wos] = await Promise.all([
    bomIds.length ? M('Bom').find({ _id: { $in: bomIds.map(oid) } }).select('number code version status components.item components.quantity components.scrapPct').lean() : [],
    M('WorkOrder').find({ salesOrder: order._id, status: { $ne: 'CANCELLED' } }).select('number quantity salesOrderLine bom components.item components.requiredQty components.roundingQty').lean(),
  ]);
  const bomById = new Map(boms.map((b) => [S(b._id), b]));
  const itemIds = new Set();
  for (const r of resolved.values()) itemIds.add(S(r.item._id));
  for (const b of boms) for (const c of b.components || []) itemIds.add(S(c.item));
  const items = itemIds.size ? await M('Item').find({ _id: { $in: [...itemIds].map(oid) } }).select('sku name uom').populate('uom', 'code').lean() : [];
  const itemById = new Map(items.map((i) => [S(i._id), i]));
  const label = (id) => { const i = itemById.get(S(id)); return i ? { _id: i._id, sku: i.sku, name: i.name, uom: i.uom?.code || '' } : { _id: id, sku: '?', name: 'Item not found', uom: '' }; };

  const lines = [];
  const rows = [];
  const totals = new Map();
  for (const { l, no } of targets) {
    const sh = sheets.get(S(l._id));
    const cs = comps.get(S(l._id));
    const qty = Number(l.quantity) || 0;
    const unmatched = [...new Set(cs.filter((c) => !resolved.get(c.key)).map((c) => c.description))];
    const sheetBy = new Map();
    for (const c of cs) {
      const r = resolved.get(c.key);
      if (!r) continue;
      const k = S(r.item._id);
      const x = sheetBy.get(k) || { qty: 0, rows: 0, feeders: new Set(), written: new Set(), units: new Set(), makes: new Map(), descs: new Set() };
      x.descs.add(c.description);
      x.qty = r6(x.qty + c.qty); x.rows += 1; if (c.feeder) x.feeders.add(c.feeder); x.written.add(`${c.description}${c.make ? ` (${c.make})` : ''}`); if (c.unit) x.units.add(c.unit);
      if (isNamedMake(c.make)) x.makes.set(makeKey(c.make), clean(c.make));
      sheetBy.set(k, x);
    }
    const bom = l.bom ? bomById.get(S(l.bom)) : null;
    const bomBy = new Map();
    for (const c of bom?.components || []) bomBy.set(S(c.item), r6((bomBy.get(S(c.item)) || 0) + Number(c.quantity || 0) * (1 + (Number(c.scrapPct) || 0) / 100)));
    const lw = wos.filter((w) => S(w.salesOrderLine) === S(l._id));
    const withBom = lw.filter((w) => w.bom);
    const planned = lw.reduce((u, w) => u + (Number(w.quantity) || 0), 0);
    const plannedWithBom = withBom.reduce((u, w) => u + (Number(w.quantity) || 0), 0);
    const woBy = new Map();
    for (const w of withBom) {
      const wbom = S(w.bom) === S(l.bom) ? bomBy : null;
      for (const c of w.components || []) {
        const k = S(c.item);
        const x = woBy.get(k) || { required: 0, rounding: 0, other: !wbom };
        x.required = r6(x.required + Number(c.requiredQty || 0)); x.rounding = r6(x.rounding + Number(c.roundingQty || 0));
        woBy.set(k, x);
      }
    }
    const keys = new Set([...sheetBy.keys(), ...bomBy.keys(), ...woBy.keys()]);
    const diffs = [];
    let sheetUnits = 0; let bomUnits = 0; let woUnits = 0;
    for (const k of keys) {
      const s = sheetBy.get(k); const bq = bomBy.get(k) ?? 0; const w = woBy.get(k);
      const sq = s?.qty ?? 0;
      const woNet = w ? r6(w.required - w.rounding) : 0;
      const expected = r6(bq * plannedWithBom);
      sheetUnits = r6(sheetUnits + sq); bomUnits = r6(bomUnits + bq); woUnits = r6(woUnits + woNet);
      const bomOk = !bom || close(sq, bq);
      const woOk = !withBom.length || close(woNet, expected);
      const row = {
        lineNo: no, panel: sh.title || l.description, panelsOrdered: qty, item: label(k),
        written: s ? [...s.written].join(' / ') : '', feeders: s ? [...s.feeders].join(', ') : '', boqUnit: s ? [...s.units].join('/') : '',
        makes: s ? [...s.makes.values()] : [], descriptions: s ? [...s.descs] : [], boqRows: s?.rows || 0, lineId: l._id,
        boqPerPanel: sq, boqTotal: r6(sq * qty), bomPerPanel: bom ? bq : null,
        woPanels: plannedWithBom, woRequired: withBom.length ? woNet : null, woRounding: w?.rounding || 0,
        ok: bomOk && woOk,
      };
      rows.push(row);
      if (!row.ok) diffs.push(row);
      const tot = totals.get(k) || { item: label(k), boqTotal: 0, woRequired: 0 };
      tot.boqTotal = r6(tot.boqTotal + sq * qty); tot.woRequired = r6(tot.woRequired + woNet);
      totals.set(k, tot);
    }
    const boqQty = sh.boq?.quantity ?? null;
    const checks = {
      qtyMatchesBoq: boqQty == null ? null : close(boqQty, qty),
      componentsRead: sh.boq?.components ?? null, componentsOnLine: cs.length,
      boqUnits: sh.boq?.units ?? null, sheetUnits: r6(cs.reduce((u, c) => u + c.qty, 0)),
    };
    let status;
    if (unmatched.length) status = { key: 'UNMATCHED', label: `${unmatched.length} material(s) not matched yet` };
    else if (!bom) status = { key: 'NO_BOM', label: 'No BOM yet' };
    else if (diffs.length) status = { key: 'DIFF', label: `${diffs.length} item(s) differ` };
    else if (checks.qtyMatchesBoq === false) status = { key: 'DIFF', label: `Order says ${qty}, the BOQ ${boqQty}` };
    else if (checks.componentsRead != null && (checks.componentsRead !== checks.componentsOnLine || !close(checks.boqUnits, checks.sheetUnits))) status = { key: 'DIFF', label: 'The line no longer carries every BOQ row' };
    else status = { key: 'OK', label: withBom.length ? 'BOQ = BOM = work orders' : 'BOQ = BOM' };
    lines.push({
      lineId: l._id, lineNo: no, panel: sh.title || l.description, source: sh.source, sheet: sh.boq?.sheet || null, quotationNumber: sh.quotationNumber || null,
      quantity: qty, boqQuantity: boqQty, planned, plannedWithBom,
      bom: bom ? { _id: bom._id, label: `${bom.number || bom.code} v${bom.version}`, items: bomBy.size } : null,
      items: sheetBy.size, sheetUnits, bomUnits, woUnits, checks, unmatched: unmatched.length, diffs, status,
      /* The BOQ rows not matched to an item yet, as written — for the line's own view. */
      ...(detail ? { unmatchedRows: cs.filter((c) => !resolved.get(c.key)).map((c) => ({ description: c.description, make: c.make, qty: c.qty, unit: c.unit, feeder: c.feeder })) } : {}),
    });
  }
  const count = (k) => lines.filter((x) => x.status.key === k).length;
  const sum = (f) => r6(lines.reduce((u, x) => u + f(x), 0));
  return {
    order: { _id: order._id, number: order.number, customer: order.customer },
    summary: {
      lines: lines.length, ok: count('OK'), diff: count('DIFF'), noBom: count('NO_BOM'), unmatched: count('UNMATCHED'),
      panelsOrdered: sum((x) => x.quantity), panelsInBoq: lines.every((x) => x.boqQuantity != null) ? sum((x) => x.boqQuantity) : null,
      panelsOnWorkOrders: sum((x) => Math.min(x.planned, x.quantity)),
      componentRows: sum((x) => x.checks.componentsOnLine), boqUnitsAll: sum((x) => x.checks.sheetUnits * x.quantity),
      differences: lines.reduce((u, x) => u + x.diffs.length, 0),
    },
    lines,
    rows,
    totals: [...totals.values()].sort((a, b) => b.boqTotal - a.boqTotal),
  };
}

/* ------------------------------------------------------------------------------------------- *
 * 9. One line's BOM, reconciled — under a sales-order line (the ▼ of the line) and on its work order
 * ------------------------------------------------------------------------------------------- */

const WO_SEL = 'number quantity productionStage status bom salesOrder salesOrderNumber salesOrderLine item components.item components.requiredQty components.roundingQty';

/** A work order's components per item: required, and the rounding up the stock unit added. */
function woTotals(w) {
  const m = new Map();
  for (const c of w?.components || []) {
    const k = S(c.item);
    const x = m.get(k) || { required: 0, rounding: 0 };
    x.required = r6(x.required + Number(c.requiredQty || 0)); x.rounding = r6(x.rounding + Number(c.roundingQty || 0));
    m.set(k, x);
  }
  return m;
}

async function bomOf(id, cache) {
  const k = S(id);
  if (!isId(k)) return null;
  if (!cache.has(k)) cache.set(k, await M('Bom').findById(k).select('number code version status quantity components').lean());
  return cache.get(k);
}

/** item → quantity, from a BOM for `qty` units, by the engine that writes work orders (bomRequirement):
 *  `requiredQty` (rounded up to the stock unit) or the exact `grossQty`. */
async function exploded(bom, qty, field = 'requiredQty') {
  const m = new Map();
  if (!bom) return m;
  const { explodeBom } = await import('./bomRequirement.js');
  const ex = await explodeBom(bom, Number(qty) || 0);
  for (const l of ex.lines) if (l.ok) m.set(S(l.item), r6((m.get(S(l.item)) || 0) + Number(l[field] || 0)));
  return m;
}

const bomLabel = (b) => (b ? `${b.number || b.code} v${b.version}` : null);

/**
 * A line whose BOM is not a panel sheet (a transformer, a spare): the BOM per unit, for the order
 * quantity, and every work order on the line against the BOM it was opened with.
 */
async function bomOnlyRows({ bom, qty, wos, cache, label }) {
  const [perUnit, total] = await Promise.all([exploded(bom, 1, 'grossQty'), exploded(bom, qty, 'grossQty')]);
  const req = new Map(); const exp = new Map();
  let planned = 0;
  for (const w of wos.filter((x) => x.bom)) {
    planned += Number(w.quantity) || 0;
    for (const [k, v] of woTotals(w)) req.set(k, r6((req.get(k) || 0) + v.required));
    for (const [k, v] of await exploded(await bomOf(w.bom, cache), w.quantity)) exp.set(k, r6((exp.get(k) || 0) + v));
  }
  const keys = [...new Set([...perUnit.keys(), ...req.keys(), ...exp.keys()])];
  const items = keys.length ? await M('Item').find({ _id: { $in: keys.map(oid) } }).select('sku name uom').populate('uom', 'code').lean() : [];
  const byId = new Map(items.map((i) => [S(i._id), i]));
  const hasWo = wos.some((w) => w.bom);
  return {
    planned,
    rows: keys.map((k) => {
      const i = byId.get(k);
      const required = hasWo ? (req.get(k) || 0) : null;
      const expected = hasWo ? (exp.get(k) || 0) : null;
      return {
        item: i ? { _id: i._id, sku: i.sku, name: i.name, uom: i.uom?.code || '' } : { _id: k, sku: '?', name: 'Item not found', uom: '' },
        written: '', descriptions: [], makes: [], feeders: '', boqRows: 0,
        perUnit: { boq: null, bom: perUnit.has(k) ? perUnit.get(k) : null },
        orderTotal: total.get(k) ?? null,
        wo: { panels: planned, required, expected },
        ok: !hasWo || close(required, expected),
        from: label,
      };
    }).sort((a, b) => String(a.item.sku).localeCompare(String(b.item.sku))),
  };
}

/**
 * One order line's BOM, reconciled (round 115) — what the ▼ under a sales-order line and the work
 * order's "Reconciled BOM" show:
 *
 *   a panel line   the BOQ (or quotation) per panel = the BOM per panel; the work orders = the BOM ×
 *                  the panels on them (the same figures as the order's reconciliation) — and the BOQ
 *                  rows not matched to an item yet, as written;
 *   another line   the BOM per unit and for the order quantity; each work order against its BOM;
 *   no BOM yet     said so, with the line's work orders.
 *
 * `workOrderId` adds that work order's own column: what it requires against its BOM × its quantity.
 * Read-only.
 */
export async function lineBom({ soId, lineId, workOrderId = null }) {
  const order = await loadOrder(soId);
  const idx = (order.lines || []).findIndex((l) => S(l._id) === S(lineId));
  if (idx < 0) throw notFound('That line is not on this order.');
  const l = order.lines[idx];
  const qty = Number(l.quantity) || 0;
  const [product, wos, sheets] = await Promise.all([
    isId(l.item) ? M('Item').findById(l.item).select('sku name').lean() : null,
    M('WorkOrder').find({ salesOrder: order._id, salesOrderLine: l._id, status: { $ne: 'CANCELLED' } }).select(WO_SEL).sort({ createdAt: 1 }).lean(),
    sheetsOf({ ...order, lines: [l] }),
  ]);
  const sh = sheets.get(S(l._id));
  const cache = new Map();
  const focus = workOrderId ? wos.find((w) => S(w._id) === S(workOrderId)) || null : null;
  const lineBomDoc = l.bom ? await bomOf(l.bom, cache) : null;
  const out = {
    order: { _id: order._id, number: order.number, customer: order.customer },
    line: { lineId: l._id, lineNo: idx + 1, description: l.description, quantity: qty, product: product ? { _id: product._id, sku: product.sku, name: product.name } : null },
    workOrders: wos.map((w) => ({
      _id: w._id, number: w.number, quantity: Number(w.quantity) || 0, stage: STAGE_WORDS[w.productionStage] || w.productionStage || w.status,
      hasBom: Boolean(w.bom), sameBom: Boolean(w.bom) && S(w.bom) === S(l.bom), focus: Boolean(focus) && S(focus._id) === S(w._id),
    })),
    focus: null, unmatched: [], rows: [],
  };
  /* The focus work order: what it requires, item by item, against its own BOM × its quantity. */
  let focusCell = null;
  if (focus) {
    const fb = focus.bom ? await bomOf(focus.bom, cache) : null;
    const req = woTotals(focus);
    const exp = fb ? await exploded(fb, focus.quantity) : null;
    const diff = fb ? [...new Set([...req.keys(), ...exp.keys()])].filter((k) => !close(req.get(k)?.required || 0, exp.get(k) || 0)).length : null;
    out.focus = { _id: focus._id, number: focus.number, quantity: Number(focus.quantity) || 0, bom: fb ? { _id: fb._id, label: bomLabel(fb), status: fb.status } : null, differences: diff, sameBomAsLine: Boolean(fb) && S(fb._id) === S(l.bom) };
    focusCell = (k) => ({ required: req.get(k)?.required ?? 0, expected: exp ? (exp.get(k) ?? 0) : null, ok: exp ? close(req.get(k)?.required || 0, exp.get(k) || 0) : null });
  }

  if (sh) {
    const rec = await reconcileOrder(soId, { lineIds: [S(l._id)], detail: true });
    const x = rec.lines[0];
    out.kind = 'PANEL';
    out.source = sh.source === 'QUOTATION'
      ? { key: 'QUOTATION', label: `Quotation ${sh.quotationNumber}` }
      : { key: 'BOQ', label: sh.boq?.file ? `BOQ ${sh.boq.file}, sheet "${sh.boq.sheet}"` : 'The order line' };
    out.panel = sh.title || l.description;
    out.bom = x.bom ? { ...x.bom, status: lineBomDoc?.status || null } : null;
    out.status = x.status;
    out.facts = {
      quantity: x.quantity, boqQuantity: x.boqQuantity, planned: x.planned, plannedWithBom: x.plannedWithBom,
      items: x.items, boqRows: x.checks.componentsOnLine, boqRowsInFile: x.checks.componentsRead,
      perUnit: { boq: x.checks.sheetUnits, bom: x.bom ? x.bomUnits : null }, unmatched: x.unmatched, differences: x.diffs.length,
    };
    out.unmatched = x.unmatchedRows || [];
    /* No BOM on the line yet (round 120): an approved BOM with exactly these items is offered — or,
       when there is none, the nearest one and what differs, so nobody makes the same BOM twice. */
    if (!l.bom && isId(l.item)) out.suggest = await bomSuggestion({ order, line: l, sheet: sh.sheet }).catch(() => null);
    out.rows = rec.rows.map((r) => ({
      item: r.item, written: r.written, descriptions: r.descriptions, makes: r.makes, feeders: r.feeders, boqUnit: r.boqUnit, boqRows: r.boqRows,
      perUnit: { boq: r.boqPerPanel, bom: r.bomPerPanel }, orderTotal: r.boqTotal,
      wo: { panels: r.woPanels, required: r.woRequired, expected: r.woRequired == null ? null : r6((r.bomPerPanel || 0) * r.woPanels) },
      ok: r.ok,
      ...(focusCell ? { thisWo: focusCell(S(r.item._id)) } : {}),
    }));
    return out;
  }

  /* Not a panel sheet: the line's BOM, or the BOM its first work order was opened with. */
  const firstWoBom = wos.find((w) => w.bom);
  const bom = lineBomDoc || (firstWoBom ? await bomOf(firstWoBom.bom, cache) : null);
  if (!bom) {
    out.kind = 'NONE';
    out.source = null; out.bom = null;
    out.status = { key: 'NONE', label: wos.length ? 'No BOM on this line or its work orders yet' : 'No BOM on this line yet' };
    out.facts = { quantity: qty, planned: wos.reduce((u, w) => u + (Number(w.quantity) || 0), 0) };
    return out;
  }
  const r = await bomOnlyRows({ bom, qty, wos, cache, label: bomLabel(bom) });
  out.kind = 'BOM';
  out.source = { key: 'BOM', label: lineBomDoc ? `The line's BOM ${bomLabel(bom)}` : `The BOM of ${firstWoBom.number}, ${bomLabel(bom)}` };
  out.bom = { _id: bom._id, label: bomLabel(bom), status: bom.status, items: (bom.components || []).length };
  out.rows = r.rows.map((x) => (focusCell ? { ...x, thisWo: focusCell(S(x.item._id)) } : x));
  const diffs = out.rows.filter((x) => !x.ok).length;
  out.status = diffs ? { key: 'DIFF', label: `${diffs} item(s) differ` }
    : r.planned ? { key: 'OK', label: 'BOM = work orders' } : { key: 'OK', label: 'The BOM — no work order on it yet' };
  out.facts = { quantity: qty, planned: wos.reduce((u, w) => u + (Number(w.quantity) || 0), 0), plannedWithBom: r.planned, items: out.rows.length, differences: diffs };
  return out;
}

/** The work order's line BOM, reconciled, with the work order's own column. A work order not on an
 *  order line (a stock build) is checked against its own BOM. */
export async function workOrderBom(woId) {
  if (!isId(woId)) throw notFound('Work order not found');
  const w = await M('WorkOrder').findById(woId).select(WO_SEL).lean();
  if (!w) throw notFound('Work order not found');
  if (w.salesOrder && w.salesOrderLine) {
    try { return await lineBom({ soId: w.salesOrder, lineId: w.salesOrderLine, workOrderId: w._id }); }
    catch (e) { if (e?.status !== 404) throw e; }
  }
  const cache = new Map();
  const product = isId(w.item) ? await M('Item').findById(w.item).select('sku name').lean() : null;
  const bom = w.bom ? await bomOf(w.bom, cache) : null;
  const base = {
    order: null, line: { lineId: null, lineNo: null, description: product?.name || '', quantity: Number(w.quantity) || 0, product: product ? { _id: product._id, sku: product.sku, name: product.name } : null },
    workOrders: [{ _id: w._id, number: w.number, quantity: Number(w.quantity) || 0, stage: STAGE_WORDS[w.productionStage] || w.productionStage || w.status, hasBom: Boolean(w.bom), sameBom: true, focus: true }],
    unmatched: [],
  };
  if (!bom) return { ...base, kind: 'NONE', source: null, bom: null, rows: [], focus: { _id: w._id, number: w.number, quantity: Number(w.quantity) || 0, bom: null, differences: null }, status: { key: 'NONE', label: 'No BOM on this work order yet' }, facts: { quantity: Number(w.quantity) || 0 } };
  const r = await bomOnlyRows({ bom, qty: w.quantity, wos: [w], cache, label: bomLabel(bom) });
  const diffs = r.rows.filter((x) => !x.ok).length;
  return {
    ...base, kind: 'BOM', source: { key: 'BOM', label: `The work order's BOM ${bomLabel(bom)}` },
    bom: { _id: bom._id, label: bomLabel(bom), status: bom.status, items: (bom.components || []).length },
    rows: r.rows.map((x) => ({ ...x, thisWo: { required: x.wo.required, expected: x.wo.expected, ok: x.ok } })),
    focus: { _id: w._id, number: w.number, quantity: Number(w.quantity) || 0, bom: { _id: bom._id, label: bomLabel(bom), status: bom.status }, differences: diffs, sameBomAsLine: true },
    status: diffs ? { key: 'DIFF', label: `${diffs} item(s) differ from the BOM` } : { key: 'OK', label: 'BOM = work order' },
    facts: { quantity: Number(w.quantity) || 0, planned: Number(w.quantity) || 0, plannedWithBom: Number(w.quantity) || 0, items: r.rows.length, differences: diffs },
  };
}

/** The reconciliation as a workbook: Panels, Items (line × item), Order totals. */
export async function reconcileWorkbook(soId) {
  const XLSX = (await import('xlsx')).default;
  const r = await reconcileOrder(soId);
  const wb = XLSX.utils.book_new();
  const panels = [['Line', 'Panel', 'BOQ sheet / quotation', 'Panels ordered', 'Panels in BOQ', 'On work orders', 'BOM', 'BOQ component rows', 'Items', 'BOQ qty, one panel', 'BOM qty, one panel', 'Work-order required', 'Result']];
  for (const x of r.lines) panels.push([x.lineNo, x.panel, x.sheet || x.quotationNumber || '', x.quantity, x.boqQuantity ?? '', x.planned, x.bom?.label || '', x.checks.componentsOnLine, x.items, x.sheetUnits, x.bom ? x.bomUnits : '', x.plannedWithBom ? x.woUnits : '', x.status.label]);
  const itemsRows = [['Line', 'Panel', 'Panels ordered', 'Item code', 'Item', 'Unit', 'As the BOQ writes it', 'Feeders', 'BOQ unit', 'BOQ qty, one panel', 'BOQ total (× panels)', 'BOM qty, one panel', 'Panels on work orders', 'Work-order required', 'Rounding added', 'Agrees']];
  for (const x of r.rows) itemsRows.push([x.lineNo, x.panel, x.panelsOrdered, x.item.sku, x.item.name, x.item.uom, x.written, x.feeders, x.boqUnit, x.boqPerPanel, x.boqTotal, x.bomPerPanel ?? '', x.woPanels, x.woRequired ?? '', x.woRounding || '', x.ok ? 'Yes' : 'NO']);
  const tot = [['Item code', 'Item', 'Unit', 'BOQ total for the order', 'Work-order required', 'Difference']];
  for (const x of r.totals) tot.push([x.item.sku, x.item.name, x.item.uom, x.boqTotal, x.woRequired, r6(x.woRequired - x.boqTotal)]);
  const s1 = XLSX.utils.aoa_to_sheet(panels); s1['!cols'] = [{ wch: 6 }, { wch: 34 }, { wch: 16 }, { wch: 9 }, { wch: 9 }, { wch: 9 }, { wch: 20 }, { wch: 10 }, { wch: 7 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 28 }];
  const s2 = XLSX.utils.aoa_to_sheet(itemsRows); s2['!cols'] = [{ wch: 6 }, { wch: 28 }, { wch: 8 }, { wch: 16 }, { wch: 46 }, { wch: 6 }, { wch: 50 }, { wch: 22 }, { wch: 8 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 9 }, { wch: 11 }, { wch: 9 }, { wch: 7 }];
  const s3 = XLSX.utils.aoa_to_sheet(tot); s3['!cols'] = [{ wch: 16 }, { wch: 50 }, { wch: 6 }, { wch: 14 }, { wch: 14 }, { wch: 11 }];
  XLSX.utils.book_append_sheet(wb, s1, 'Panels');
  XLSX.utils.book_append_sheet(wb, s2, 'Items by panel');
  XLSX.utils.book_append_sheet(wb, s3, 'Order totals');
  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), filename: `Reconciliation-${String(r.order.number).replace(/[^A-Z0-9-]+/gi, '-')}.xlsx`, summary: r.summary };
}

/* ------------------------------------------------------------------------------------------- *
 * 7. Prices of an order (round 118) — the customer's price list against the order's panel lines
 * ------------------------------------------------------------------------------------------- */

const isInvoiced = (o) => Boolean(o.invoiceStatus) && o.invoiceStatus !== 'NOT_INVOICED';

/** How a change to an order's prices is made, and what stops it. Pure. */
export function repriceMode(order) {
  if (!order || order.deletedAt) return { mode: null, blocker: 'The sales order no longer exists.' };
  if (order.status === 'CANCELLED') return { mode: null, blocker: `${order.number} is cancelled.` };
  if (order.status === 'CLOSED') return { mode: null, blocker: `${order.number} is closed.` };
  if (isInvoiced(order)) return { mode: null, blocker: `${order.number} has been invoiced — a price change now goes through a credit note or a new order.` };
  if (order.confirmedAt) return { mode: 'AMEND', blocker: null };
  return { mode: 'EDIT', blocker: null };
}

/** An order line as something a price line can be matched to: its BOQ sheet and name, its description. */
const lineTarget = (l) => ({
  key: S(l._id), sheet: l.panel?.boq?.sheet || '', name: l.panel?.boq?.name || l.panel?.title || l.description || l.productName || '',
  alt: l.description || l.productName || '',
});
const discountOfLine = (l) => Number(l.discountPercent ?? l.discountPct ?? 0) || 0;

/**
 * A price list read against an order that exists: per line, the rate it has, the rate the list
 * gives and the discount — what would change. Nothing is saved. A draft is edited; a confirmed
 * order is amended (numbered, with a reason, back to Design for review — services/o2c/amend.js).
 */
export async function previewOrderPrices({ soId, buffer, filename }) {
  if (!buffer?.length) throw badRequest('Choose the price list (.xlsx).');
  const order = await loadOrder(soId);
  const list = readPriceList(buffer, filename || 'prices.xlsx', { required: true });
  const lines = order.lines || [];
  const match = matchPrices(lines.map(lineTarget), list.entries);
  const discount = list.check.discount?.percent ?? null;
  const how = repriceMode(order);
  const rows = lines.map((l, i) => {
    const x = match.byKey.get(S(l._id)) || null;
    const qty = Number(l.quantity) || 0;
    const current = { rate: Number(l.rate) || 0, discountPercent: discountOfLine(l) };
    const proposed = { rate: x ? x.rate : current.rate, discountPercent: discount ?? current.discountPercent };
    return {
      lineId: l._id, lineNo: i + 1, description: l.description, quantity: qty, sheet: l.panel?.boq?.sheet || null,
      current: { ...current, value: lineValue(current.rate, qty, current.discountPercent) },
      listed: x ? { rate: x.rate, qty: x.qty, amount: x.amount, row: x.row, name: x.name, how: x.how, excluded: x.excluded, status: x.status } : null,
      proposed: { ...proposed, value: lineValue(proposed.rate, qty, proposed.discountPercent) },
      changed: Math.abs(proposed.rate - current.rate) > 0.004 || Math.abs(proposed.discountPercent - current.discountPercent) > 1e-9,
      qtyNote: x?.qty != null && Math.abs(x.qty - qty) > 1e-9 ? `The price list orders ${x.qty}; the line is for ${qty}. Prices only change here — amend the quantity on the order if it is wrong.` : null,
    };
  });
  const sum = (f) => Math.round(rows.reduce((t, r) => t + f(r), 0) * 100) / 100;
  return {
    order: { _id: order._id, number: order.number, customer: order.customer, status: order.status, confirmed: Boolean(order.confirmedAt), invoiceStatus: order.invoiceStatus || 'NOT_INVOICED', updatedAt: order.updatedAt },
    mode: how.mode, blocker: how.blocker,
    priceList: { file: list.file, sheet: list.sheet, entries: list.entries.length, matched: match.byKey.size, discount: list.check.discount, totals: { grandTotal: list.check.grandTotal, lineTotal: list.check.lineTotal, net: list.check.net }, warnings: list.check.warnings },
    unmatched: match.unmatchedEntries,
    rows,
    summary: { lines: rows.length, priced: rows.filter((r) => r.listed).length, changed: rows.filter((r) => r.changed).length, valueBefore: sum((r) => r.current.value), valueAfter: sum((r) => r.proposed.value) },
  };
}

/**
 * Applies new rates / discounts to an order's lines, through the normal path: a draft through the
 * order edit (services/orderService.js updateOrder — the same checks as the order screen), a
 * confirmed order through a numbered amendment with its reason (services/o2c/amend.js). `updatedAt`
 * is the order as previewed: a change made since is not overwritten. Only lines that change are sent.
 */
export async function applyOrderPrices({ soId, lines = [], discountPercent, updatedAt, reason, customerReference, priceBuffer, priceFilename, actor }) {
  if (!isId(soId)) throw notFound('Sales order not found');
  if (!Array.isArray(lines) || !lines.length) throw badRequest('Send the lines to re-price.');
  if (lines.length > 1000) throw badRequest('Too many lines in one request.');
  const so = await M('SalesOrder').findById(soId);
  const how = repriceMode(so);
  if (!how.mode) throw (so ? conflict(how.blocker) : notFound('Sales order not found'));
  if (updatedAt && new Date(updatedAt).getTime() !== new Date(so.updatedAt).getTime()) {
    throw conflict(`${so.number} changed after the prices were read — read the price list again so nothing is overwritten.`);
  }
  const orderDiscount = discountOf(discountPercent, 'The order discount');
  const changes = [];
  const seen = new Set();
  for (const c of lines) {
    const line = so.lines.id(String(c?.lineId || ''));
    if (!line) throw badRequest(`Line ${c?.lineId} is not on ${so.number}.`);
    if (seen.has(S(line._id))) throw badRequest(`Line ${c.lineId} is sent twice.`);
    seen.add(S(line._id));
    const label = line.description || line.productName || S(line._id).slice(-6);
    const rate = c.rate == null || c.rate === '' ? Number(line.rate) : Number(c.rate);
    if (!Number.isFinite(rate) || rate < 0) throw badRequest(`${label}: the rate cannot be negative.`);
    const disc = discountOf(c.discountPercent, `${label}: the discount`) ?? orderDiscount ?? discountOfLine(line);
    if (Math.abs(rate - Number(line.rate)) < 0.005 && Math.abs(disc - discountOfLine(line)) < 1e-9) continue;
    changes.push({ lineId: S(line._id), rate: Math.round(rate * 100) / 100, discountPercent: disc, label, before: { rate: Number(line.rate), discountPercent: discountOfLine(line) } });
  }
  if (!changes.length) throw badRequest('Every line already has these prices — nothing to change.');
  /* Where each new rate came from: the price list, read again here when it is sent — not what the
     screen says about it. */
  const list = priceBuffer?.length ? readPriceList(priceBuffer, priceFilename || 'prices.xlsx', { required: true }) : null;
  const listed = list ? matchPrices(so.lines.map(lineTarget), list.entries).byKey : new Map();
  const file = list ? list.file.slice(0, 200) : '';
  const provenance = (c) => {
    const x = listed.get(c.lineId);
    const at = new Date();
    if (x && Math.abs(x.rate - c.rate) < 0.005) return { source: 'PRICE_LIST', file, sheet: x.sheet, row: x.row, name: x.name.slice(0, 200), how: x.how, listRate: x.rate, at };
    return { source: 'MANUAL', at, ...(x ? { file, sheet: x.sheet, row: x.row, name: x.name.slice(0, 200), how: x.how, listRate: x.rate } : {}) };
  };
  const byLine = new Map(changes.map((c) => [c.lineId, c]));
  let order;
  let amendment = null;
  if (how.mode === 'EDIT') {
    const payloadLines = so.lines.map((l) => {
      const o = l.toObject();
      const c = byLine.get(S(l._id));
      if (!c) return o;
      o.rate = c.rate;
      o.discountPercent = c.discountPercent; o.discountPct = c.discountPercent;
      if (o.panel) o.panel.price = provenance(c);
      return o;
    });
    order = await seams.updateOrder({ order: so, payload: { lines: payloadLines }, actor });
  } else {
    const why = String(reason || '').trim();
    if (why.length < 10) throw badRequest(`${so.number} is confirmed: the new prices go in as an amendment — say why (at least 10 characters).`);
    const out = await seams.amendOrder({ soId, changes: { lines: changes.map(({ lineId, rate, discountPercent: d }) => ({ lineId, rate, discountPercent: d })) }, reason: why, customerReference, actor });
    order = out.order; amendment = out.amendment ? { number: out.amendment.number, orderValueBefore: out.amendment.orderValueBefore, orderValueAfter: out.amendment.orderValueAfter } : null;
    /* The amendment changes rates; the panel lines also keep where the new rate came from. */
    const panelLines = changes.filter((c) => so.lines.id(c.lineId)?.panel);
    if (panelLines.length) {
      await M('SalesOrder').bulkWrite(panelLines.map((c) => ({ updateOne: { filter: { _id: so._id, 'lines._id': oid(c.lineId) }, update: { $set: { 'lines.$.panel.price': provenance(c) } } } })));
    }
  }
  await seams.audit({ action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor,
    before: Object.fromEntries(changes.map((c) => [c.label, c.before])), after: Object.fromEntries(changes.map((c) => [c.label, { rate: c.rate, discountPercent: c.discountPercent }])),
    message: `${changes.length} line(s) re-priced${file ? ` from ${file}` : ''}${amendment ? ` (amendment ${amendment.number})` : ''}` }).catch(() => {});
  return {
    mode: how.mode, changed: changes.length, amendment,
    order: { _id: order._id, number: order.number, subTotal: order.subTotal, discountTotal: order.discountTotal, taxTotal: order.taxTotal, grandTotal: order.grandTotal, updatedAt: order.updatedAt },
  };
}

/* ------------------------------------------------------------------------------------------- *
 * 8. Purchase requisitions for an order (round 118)
 * ------------------------------------------------------------------------------------------- */

const OPEN_WO = { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED'] };

/**
 * Raises the order's purchase requisitions in one act: one per open work order, for what its BOM is
 * short of — the same raiseRequisition the store uses (services/orderWorkflow.js): locked per work
 * order, the order-to-cash gates checked, free stock and open requisitions netted off, nothing
 * bought twice. Safe to repeat. A requisition is raised against a work order's BOM so that what is
 * bought is what will be built — an order with no work order yet gets none, and is told so.
 * `send` sends each to the purchase desk at once (else they are drafts for the store to send).
 */
export async function raiseOrderRequisitions({ soId, lineIds, send = false, assignTo, note, actor }) {
  const order = await loadOrder(soId);
  if (!isConfirmed(order)) throw conflict(`${order.number} is not confirmed yet — material is bought for a confirmed order.`);
  const lineNo = new Map((order.lines || []).map((l, i) => [S(l._id), { no: i + 1, description: l.description }]));
  const only = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(S)) : null;
  if (only) for (const id of only) if (!lineNo.has(id)) throw badRequest(`Line ${id} is not on ${order.number}.`);
  const wos = await M('WorkOrder').find({ salesOrder: order._id, status: OPEN_WO, ...(only ? { salesOrderLine: { $in: [...only].map(oid) } } : {}) })
    .select('number salesOrderLine status productionStage bom').sort({ createdAt: 1 }).lean();
  if (!wos.length) {
    throw conflict(`${order.number} has no open work order${only ? ' on the chosen lines' : ''} yet. Open the work orders first: a purchase requisition is raised against a work order's BOM, so what is bought is what will be built.`);
  }
  const results = [];
  /* raisePrsFromShortages takes 50 work orders a call; a 64-panel order has more — every one is raised. */
  for (let i = 0; i < wos.length; i += 50) {
    const chunk = wos.slice(i, i + 50);
    const out = await seams.raisePrsFromShortages({ workOrderIds: chunk.map((w) => S(w._id)), send: send === true, assignTo, note, actor });
    results.push(...out.results);
  }
  const woById = new Map(wos.map((w) => [S(w._id), w]));
  const rows = results.map((r) => {
    const w = woById.get(S(r.workOrder));
    const ln = w ? lineNo.get(S(w.salesOrderLine)) : null;
    const nothing = !r.ok && /no shortfall|covered|nothing left|not short/i.test(r.reason || '');
    return {
      workOrder: w ? { _id: w._id, number: w.number } : { _id: r.workOrder }, lineNo: ln?.no || null, description: ln?.description || null,
      ok: Boolean(r.ok), sent: Boolean(r.sent), requisition: r.requisition || null, outcome: r.ok ? (r.sent ? 'SENT' : 'DRAFT') : nothing ? 'NOTHING_SHORT' : 'NOT_RAISED', reason: r.reason || null,
    };
  });
  const count = (k) => rows.filter((r) => r.outcome === k).length;
  await seams.audit({ action: 'CREATE', module: 'purchase', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor,
    message: `Purchase requisitions for ${order.number}: ${count('SENT') + count('DRAFT')} raised (${count('SENT')} sent), ${count('NOTHING_SHORT')} work order(s) not short, ${count('NOT_RAISED')} not raised` }).catch(() => {});
  return { results: rows, summary: { workOrders: wos.length, raised: count('SENT') + count('DRAFT'), sent: count('SENT'), drafts: count('DRAFT'), nothingShort: count('NOTHING_SHORT'), notRaised: count('NOT_RAISED') } };
}

export default { findApprovedTwin, componentDiff, panelComponents, bomSuggestion, previewOrderPrices, applyOrderPrices, raiseOrderRequisitions, repriceMode, boqPricing, sheetPriceList, itemNameFor, legacyItemName, withMakes, isNamedMake, makeKey, lineBom, workOrderBom, reconcileOrder, reconcileWorkbook, panelOrderList, previewBoq, createOrderFromBoq, orderMaterials, saveMaterials, makePanelBoms, openPanelWorkOrders, orderPanels, productBomTracker, resolveMaterials, sheetComponents, unitCode, isConfirmed };
