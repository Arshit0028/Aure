import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { withTransaction } from '../config/db.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { recordAudit } from './audit.js';

/**
 * Changing an item's unit on the Item Master (round 112).
 *
 * Every document copies the unit onto its line when the line is made — requisition, enquiry,
 * quotation, purchase order, gate entry, stock movement, vendor bill, BOM, work order, issues, gate
 * passes, sales quotation / order / invoice, challan, shipment … — so a unit corrected on the item
 * used to stay wrong everywhere else. Now the change is carried to every line of that item that is
 * in the item's old unit (or has none), in one transaction, and recorded on the item.
 *
 * It corrects the unit's name; it does not convert: quantities stay exactly as they are. A line kept
 * in another unit on purpose (one of the item's alternate units — 1 BOX = 10 NOS) is left alone.
 *
 * Which documents carry a unit is read from the models themselves, not kept in a list here, so a
 * document type added later is covered without anyone remembering this file.
 */

const LABELS = {
  MaterialRequest: 'Purchase requisitions',
  Rfq: 'Enquiries (RFQ)',
  SupplierQuotation: 'Supplier quotations',
  PurchaseComparison: 'Comparison sheets',
  PurchaseOrder: 'Purchase orders',
  GateEntry: 'Gate entries',
  StockMovement: 'Stock movements (receipts, issues, transfers)',
  VendorBill: 'Vendor bills',
  Bom: 'BOMs',
  WorkOrder: 'Work orders',
  MaterialIssue: 'Material issues',
  MroIssue: 'MRO issues',
  GatePass: 'Gate passes',
  StoreRequisition: 'Store requisitions',
  CostingRequest: 'Costing requests',
  OrderInquiry: 'Order inquiries',
  Quotation: 'Sales quotations',
  ProformaInvoice: 'Proforma invoices',
  SalesOrder: 'Sales orders',
  Job: 'Sales jobs',
  MaterialRequirement: 'Material requirements',
  Handoff: 'Hand-offs',
  Shipment: 'Shipments',
  DeliveryChallan: 'Delivery challans',
  SalesInvoice: 'Sales invoices',
  CreditNote: 'Credit notes',
};

let loaded = null;
/* Every model file, so a document type no route has touched yet is still found. */
async function loadModels() {
  if (!loaded) {
    loaded = (async () => {
      const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'models');
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.js') || f === 'index.js' || f === 'performanceIndexes.js') continue;
        await import(path.join(dir, f));
      }
    })();
  }
  return loaded;
}

/**
 * Where a unit sits next to an item: on the document itself (a BOM's own product) or on each of its
 * lines. `ref` units point at the unit master; `text` units hold the code (shipment, challan …).
 * Measurement units on quality characteristics (mm, kV) are not item units — they have no item.
 */
export async function unitTargets() {
  await loadModels();
  const out = [];
  for (const [name, m] of Object.entries(mongoose.models)) {
    if (name === 'Item') continue;
    const consider = (schema, array) => {
      const p = schema.paths;
      if (!p.uom) return;
      const itemKey = Object.keys(p).find((k) => !k.includes('.') && p[k].options?.ref === 'Item');
      if (!itemKey) return;
      const kind = p.uom.options?.ref === 'Uom' ? 'ref' : p.uom.instance === 'String' ? 'text' : null;
      if (!kind) return;
      const label = LABELS[name] || name.replace(/([a-z])([A-Z])/g, '$1 $2');
      out.push({ model: name, array, itemKey, kind, label: array ? label : `${label} (the ${itemKey} itself)` });
    };
    consider(m.schema, null);
    for (const [k, p] of Object.entries(m.schema.paths)) {
      if (!k.includes('.') && p.$isMongooseDocumentArray && p.schema) consider(p.schema, k);
    }
  }
  return out;
}

const S = (v) => String(v?._id ?? v ?? '');
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const decimalsOf = (n) => { const s = String(Number(n)); const i = s.indexOf('.'); return i < 0 ? 0 : s.length - i - 1; };

/* Is this line's unit the item's old one (or none)? */
const inOldUnit = (t, u, from) => (t.kind === 'ref'
  ? !u || S(u) === S(from._id)
  : !String(u ?? '').trim() || String(u).trim().toUpperCase() === String(from.code).toUpperCase());

async function loadItemAndUnits(itemId, toUomId, session = null) {
  if (!mongoose.isValidObjectId(S(itemId))) throw badRequest('Unknown item.');
  if (!mongoose.isValidObjectId(S(toUomId))) throw badRequest('Choose the new unit.');
  const Item = mongoose.models.Item;
  const Uom = mongoose.models.Uom;
  const item = await Item.findById(itemId).select('sku name uom purchaseUom uomConversions isProduct').session(session).lean();
  if (!item) throw notFound('Item not found.');
  const [from, to] = await Promise.all([
    item.uom ? Uom.findById(item.uom).select('code name decimals').session(session).lean() : null,
    Uom.findById(toUomId).select('code name decimals isActive').session(session).lean(),
  ]);
  if (!to || to.isActive === false) throw badRequest('That unit is not on the unit master.');
  return { item, from: from || { _id: item.uom, code: '', decimals: 3 }, to };
}

/**
 * What changing this item's unit would touch — shown before anything is saved.
 */
export async function unitChangePreview({ itemId, toUomId }) {
  const { item, from, to } = await loadItemAndUnits(itemId, toUomId);
  const targets = await unitTargets();
  const id = oid(item._id);
  const usage = [];
  const fractional = [];
  for (const t of targets) {
    const M = mongoose.models[t.model];
    const qtyFields = ['quantity', 'requiredQty', 'qty'];
    let docs;
    if (t.array) {
      docs = await M.aggregate([
        { $match: { [`${t.array}.${t.itemKey}`]: id } },
        { $project: { number: 1, code: 1, name: 1, lines: { $filter: { input: `$${t.array}`, as: 'l', cond: { $eq: [`$$l.${t.itemKey}`, id] } } } } },
      ]);
    } else {
      docs = (await M.find({ [t.itemKey]: id }).select({ number: 1, code: 1, name: 1, uom: 1, ...Object.fromEntries(qtyFields.map((f) => [f, 1])) }).lean())
        .map((d) => ({ ...d, lines: [d] }));
    }
    if (!docs.length) continue;
    let lines = 0;
    let other = 0;
    const touched = [];
    for (const d of docs) {
      const mine = (d.lines || []).filter((l) => inOldUnit(t, l.uom, from));
      other += (d.lines || []).length - mine.length;
      if (!mine.length) continue;
      lines += mine.length;
      touched.push(d.number || d.code || d.name || `…${S(d._id).slice(-6)}`);
      for (const l of mine) {
        for (const f of qtyFields) {
          if (typeof l[f] === 'number' && decimalsOf(l[f]) > (to.decimals ?? 3)) { fractional.push(`${d.number || d.code || ''} ${l[f]}`.trim()); break; }
        }
      }
    }
    if (lines || other) usage.push({ key: `${t.model}${t.array ? `.${t.array}` : ''}`, label: t.label, documents: touched.length, lines, numbers: touched.slice(0, 6), more: Math.max(0, touched.length - 6), otherUnitLines: other });
  }
  usage.sort((a, b) => a.label.localeCompare(b.label));
  const onHand = await mongoose.models.StockBalance?.aggregate([{ $match: { item: id } }, { $group: { _id: null, q: { $sum: '$quantity' } } }]);
  const stockOnHand = Math.round(((onHand && onHand[0]?.q) || 0) * 1000) / 1000;
  const blocked = (item.uomConversions || []).some((c) => S(c.uom) === S(to._id))
    ? `${to.code} is set up as an alternate unit of ${item.sku} (1 ${to.code} = a factor × ${from.code}). Remove that conversion on the item first, or choose another unit — otherwise the item would be converted to itself.`
    : null;
  const warnings = [];
  if (fractional.length) warnings.push(`${fractional.length} line${fractional.length === 1 ? ' has' : 's have'} a quantity with more decimals than ${to.code} allows (${fractional.slice(0, 3).join(', ')}${fractional.length > 3 ? ' …' : ''}) — kept as ${fractional.length === 1 ? 'it is' : 'they are'}.`);
  if (decimalsOf(stockOnHand) > (to.decimals ?? 3)) warnings.push(`Stock on hand is ${stockOnHand} — more decimals than ${to.code} allows; kept as it is.`);
  const otherUnitLines = usage.reduce((t, u) => t + u.otherUnitLines, 0);
  if (otherUnitLines) warnings.push(`${otherUnitLines} line${otherUnitLines === 1 ? ' is' : 's are'} in another unit on purpose (an alternate unit of the item) — left as ${otherUnitLines === 1 ? 'it is' : 'they are'}.`);
  return {
    item: { _id: item._id, sku: item.sku, name: item.name, isProduct: Boolean(item.isProduct) },
    from: { _id: from._id, code: from.code, decimals: from.decimals },
    to: { _id: to._id, code: to.code, decimals: to.decimals },
    same: S(from._id) === S(to._id),
    blocked,
    usage,
    totals: { documents: usage.reduce((t, u) => t + u.documents, 0), lines: usage.reduce((t, u) => t + u.lines, 0) },
    stockOnHand,
    warnings,
  };
}

/** How many document lines carry this item in its current unit — the item form's guard. */
export async function unitInUse(itemId) {
  const targets = await unitTargets();
  const id = oid(itemId);
  for (const t of targets) {
    const M = mongoose.models[t.model];
    if (await M.exists({ [t.array ? `${t.array}.${t.itemKey}` : t.itemKey]: id })) return true;
  }
  return false;
}

/**
 * Change the item's unit and carry it to every line of the item that is in the old unit (or none),
 * in one transaction. Quantities are not touched. Returns what was changed, per document type.
 */
export async function changeItemUnit({ itemId, toUomId, note, actor }) {
  const targets = await unitTargets();
  return withTransaction(async (session) => {
    const { item, from, to } = await loadItemAndUnits(itemId, toUomId, session);
    if (S(from._id) === S(to._id)) return { item: item._id, from: from.code, to: to.code, unchanged: true, changed: [], totals: { documents: 0, lines: 0 } };
    if ((item.uomConversions || []).some((c) => S(c.uom) === S(to._id))) {
      throw conflict(`${to.code} is set up as an alternate unit of ${item.sku} — remove that conversion on the item first, or choose another unit.`, { code: 'UNIT_IS_CONVERSION' });
    }
    const id = oid(item._id);
    const changed = [];
    for (const t of targets) {
      const M = mongoose.models[t.model];
      const value = t.kind === 'ref' ? to._id : to.code;
      const oldMatch = t.kind === 'ref'
        ? { $in: [from._id, null] }
        : null;
      let res;
      if (t.array) {
        const ident = 'l';
        const unitCond = t.kind === 'ref'
          ? { [`${ident}.uom`]: oldMatch }
          : { $or: [{ [`${ident}.uom`]: { $in: [null, ''] } }, { [`${ident}.uom`]: { $regex: `^\\s*${esc(from.code)}\\s*$`, $options: 'i' } }] };
        /* Straight to the collection: the values are already typed (ObjectId / code), and Mongoose's
           own rewriting of array filters is what we do not want here. No timestamps either — a
           relabel is not an edit of the document; the item's audit line records it. */
        res = await M.collection.updateMany(
          { [`${t.array}.${t.itemKey}`]: id },
          { $set: { [`${t.array}.$[${ident}].uom`]: value } },
          { arrayFilters: [{ [`${ident}.${t.itemKey}`]: id, ...unitCond }], session: session || undefined },
        );
      } else {
        const unitCond = t.kind === 'ref'
          ? { uom: oldMatch }
          : { $or: [{ uom: { $in: [null, ''] } }, { uom: { $regex: `^\\s*${esc(from.code)}\\s*$`, $options: 'i' } }] };
        res = await M.collection.updateMany({ [t.itemKey]: id, ...unitCond }, { $set: { uom: value } }, { session: session || undefined });
      }
      if (res.modifiedCount) changed.push({ label: t.label, documents: res.modifiedCount });
    }
    const itemSet = { uom: to._id };
    if (item.purchaseUom && S(item.purchaseUom) === S(from._id)) itemSet.purchaseUom = to._id;
    if (actor?._id) itemSet.updatedBy = actor._id;
    await mongoose.models.Item.updateOne({ _id: id }, { $set: itemSet }, { session });

    const docs = changed.reduce((t, c) => t + c.documents, 0);
    const text = String(note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    await recordAudit({
      action: 'UPDATE', module: 'inventory', entityType: 'Item', entityId: item._id, entityNumber: item.sku, actor,
      before: { uom: from.code }, after: { uom: to.code },
      changes: [{ field: 'uom', from: from.code, to: to.code }],
      message: `Unit changed ${from.code || '(none)'} → ${to.code} everywhere the item is used (quantities unchanged)`
        + (changed.length ? `: ${changed.map((c) => `${c.label} ${c.documents}`).join(', ')}` : ' — not used on any document yet')
        + (text ? `. Note: ${text}` : ''),
    }, session);
    return { item: item._id, from: from.code, to: to.code, changed, totals: { documents: docs } };
  });
}

export default { unitTargets, unitChangePreview, unitInUse, changeItemUnit };
