import { conflict } from '../utils/errors.js';

const id = v => String(v?._id ?? v);
const round = n => Math.round(n * 1e6) / 1e6;
const required = n => Math.round(n * 1000) / 1000;

function group(rows) {
  const groups = new Map();
  for (const line of rows) {
    const key = id(line.item);
    const entry = groups.get(key) || { rows: [], qty: 0, issued: 0 };
    entry.rows.push(line);
    entry.qty = round(entry.qty + Number(line.requiredQty));
    entry.issued = round(entry.issued + Number(line.issuedQty || 0) - Number(line.returnedQty || 0));
    groups.set(key, entry);
  }
  return groups;
}

export function checkChange(current, after, baseline) {
  const live = group(current);
  const target = group(after);
  if (baseline) {
    const original = group(baseline);
    if (original.size !== live.size || [...live].some(([key, item]) => {
      const prior = original.get(key);
      return !prior || item.rows.length !== prior.rows.length ||
        item.rows.some((r, i) => required(r.requiredQty) !== prior.rows[i].requiredQty);
    })) throw conflict('Work order requirements changed since this proposal. Refresh and propose it again.');
  }
  for (const [key, item] of live) {
    const qty = target.get(key)?.qty || 0;
    if (item.issued > qty) {
      throw conflict('Material already issued to this job must be returned first. Keep at least ' + item.issued + ' of ' + (item.rows[0].item?.sku || key) + '.');
    }
    // Repeated rows can carry different operations, units or issue history.
    // A single replacement quantity cannot specify how to redistribute them.
    if (qty && item.rows.length > 1 && required(item.qty) !== qty) {
      throw conflict('Review the repeated component lines before changing their combined quantity.');
    }
  }
  return live;
}

export function applyComponents(current, change, items) {
  const live = checkChange(current, change.after, change.before);
  return change.after.flatMap(line => {
    const existing = live.get(id(line.item));
    if (existing?.rows.length > 1) return existing.rows;
    const base = existing?.rows[0] || {
      item: line.item, uom: items.get(id(line.item))?.uom, issuedQty: 0,
      consumedQty: 0, returnedQty: 0, availableQty: 0, orderedQty: 0, isCritical: false,
    };
    const shortage = line.requiredQty - (existing?.issued || 0) - Number(base.availableQty || 0);
    return [{ ...base, requiredQty: line.requiredQty, shortageQty: Math.max(0, required(shortage)) }];
  });
}
