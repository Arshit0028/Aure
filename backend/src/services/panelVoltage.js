import { badRequest } from '../utils/errors.js';

const voltage = text => [...new Set(Array.from(String(text).matchAll(/\b(\d+(?:\.\d+)?)\s*kv\b/gi), m => Number(m[1])))];
export function panelWarning(line, item) {
  const title = voltage(line?.panel?.title);
  const description = voltage(line?.description);
  const requested = title.length ? title : description.length ? description : voltage(line?.productName);
  const actual = voltage(item?.name);
  if (requested.length === 1 && actual.length === 1 && requested[0] !== actual[0]) {
    return 'Verify product with Design — ' + requested[0] + ' kV ordered, ' + actual[0] + ' kV linked.';
  }
  return null;
}

// Compare a panel's ordered voltage with the catalogue item, never the
// editable snapshot on the order. Avoid interpreting transformer ratios.
export function assertPanelVoltage(line, item) {
  if (!line?.panel?.title && !/\b(panel|vcb|switchgear|rmu|kiosk)\b/i.test(item?.name || '')) return;
  const message = panelWarning(line, item);
  if (message) throw Object.assign(badRequest(message), { code: 'PANEL_VOLTAGE_MISMATCH' });
}

export async function checkPanelLines(lines, Item, session) {
  const candidates = (lines || []).filter(line => line.item &&
    [line.panel?.title, line.description, line.productName].some(text => voltage(text).length));
  if (!candidates.length) return;
  const items = await Item.find({ _id: { $in: candidates.map(l => l.item?._id || l.item) } })
    .select('name').session(session || null).lean();
  const byId = new Map(items.map(item => [String(item._id), item]));
  for (const line of candidates) {
    const item = byId.get(String(line.item?._id || line.item));
    if (!item) throw badRequest('The selected product is unavailable. Check the Product Master before proceeding.');
    assertPanelVoltage(line, item);
  }
}
