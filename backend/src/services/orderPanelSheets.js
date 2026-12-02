import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { many, dependsOn } from './cache.js';

/**
 * A sales order's panel BOQ sheets, kept beside the order (round 117, models/orderPanelSheet.js).
 *
 *   keyFor()         a new line's key — the order line keeps it as lines.panel.sheetKey
 *   saveSheets()     stores the sheets of an order's panel lines (order from a BOQ)
 *   sheetsByKey()    an order's sheets: sheetKey → sheet
 *   relocateInline() moves sheets still inside order lines (orders punched before round 117) out to
 *                    their own documents. Each one is copied, read back and compared before it is
 *                    taken off the line, so nothing is lost if it stops half way; run again, it
 *                    carries on. Started once at boot (index.js); PANEL_SHEET_RELOCATE=off skips it.
 */

const M = (n) => mongoose.model(n);
const S = (v) => String(v?._id ?? v ?? '');
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };

export const keyFor = () => crypto.randomUUID();

/** entries: [{ sheetKey, title, sheet, source }] for one order. */
export async function saveSheets(order, entries, { session } = {}) {
  if (!entries.length) return 0;
  const ops = entries.map((e) => ({
    updateOne: {
      filter: { salesOrder: order._id, sheetKey: e.sheetKey },
      update: { $set: { sheet: e.sheet, title: e.title, source: e.source, salesOrderNumber: order.number, ...(order.plant ? { plant: order.plant } : {}) } },
      upsert: true,
    },
  }));
  await M('OrderPanelSheet').bulkWrite(ops, { session: session || undefined, ordered: true });
  return entries.length;
}

/*
 * Sheets are cached by content: the key is the sheet document and the moment it was last written,
 * so a changed sheet is a new key and can never be served stale. Kept as JSON text (each reader
 * gets its own copy to work on; the memory budget counts it) for an hour. Any write to the sheets
 * also clears the lot (dependsOn) — belt and braces.
 */
dependsOn('panel:sheet', ['OrderPanelSheet']);

/** sheetKey → sheet, for the keys asked (or every sheet of the order). */
export async function sheetsByKey(orderId, keys = null) {
  const filter = { salesOrder: orderId, ...(keys ? { sheetKey: { $in: [...keys] } } : {}) };
  const heads = await M('OrderPanelSheet').find(filter).select('sheetKey updatedAt').setOptions(SYS).lean();
  if (!heads.length) return new Map();
  const ck = (h) => `${S(h._id)}.${h.updatedAt ? new Date(h.updatedAt).getTime() : 0}`;
  const byCk = new Map(heads.map((h) => [ck(h), h]));
  const texts = await many('panel:sheet', [...byCk.keys()], 3600, async (missing) => {
    const ids = missing.map((k) => byCk.get(k)._id);
    const rows = await M('OrderPanelSheet').find({ _id: { $in: ids } }).select('sheet').setOptions(SYS).lean();
    const byId = new Map(rows.map((r) => [S(r._id), r]));
    return new Map(missing.map((k) => { const r = byId.get(S(byCk.get(k)._id)); return [k, r ? JSON.stringify(r.sheet) : undefined]; }));
  });
  const out = new Map();
  for (const [k, h] of byCk) { const t = texts.get(k); if (t !== undefined) out.set(h.sheetKey, JSON.parse(t)); }
  return out;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Moves sheets still inside order lines to their own documents. Returns what it did. */
export async function relocateInline({ log = () => {} } = {}) {
  const coll = M('SalesOrder').collection;
  const out = { orders: 0, sheets: 0, skipped: 0 };
  const cursor = coll.find({ 'lines.panel.sheet': { $exists: true } }, { projection: { number: 1, plant: 1, 'lines._id': 1, 'lines.panel': 1 } });
  for await (const order of cursor) {
    let moved = 0;
    for (const line of order.lines || []) {
      const sheet = line?.panel?.sheet;
      if (!sheet || typeof sheet !== 'object') continue;
      const sheetKey = line.panel.sheetKey || S(line._id);
      await saveSheets(order, [{ sheetKey, title: line.panel.title, sheet, source: 'Moved from the order line (round 117)' }]);
      const back = await M('OrderPanelSheet').findOne({ salesOrder: order._id, sheetKey }).select('sheet').setOptions(SYS).lean();
      if (!back || !same(back.sheet, sheet)) { out.skipped += 1; continue; }
      /* Only this line, and only while its sheet is still the one copied. */
      await coll.updateOne(
        { _id: order._id },
        { $set: { 'lines.$[l].panel.sheetKey': sheetKey }, $unset: { 'lines.$[l].panel.sheet': '' } },
        { arrayFilters: [{ 'l._id': line._id }] },
      );
      moved += 1;
    }
    if (moved) { out.orders += 1; out.sheets += moved; log(`${order.number}: ${moved} panel sheet(s) moved out of the order`); }
  }
  return out;
}

export default { keyFor, saveSheets, sheetsByKey, relocateInline };
