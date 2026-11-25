/**
 * What changed between two quotation revisions.
 *
 * A revision history that only records "Rev-2 was raised on the 14th" answers nothing useful
 * a month later. The question people actually ask is "what did we change when they pushed
 * back?" — so this produces a line-by-line and field-by-field account, computed once when
 * the revision is created and stored on it.
 *
 * Computed at creation rather than on demand because both documents are immutable by then:
 * the answer can never change, and recomputing it on every screen load would mean loading
 * the whole chain to render one panel.
 */

const num = (v) => Number(v || 0);
const money = (v) => Math.round(num(v) * 100) / 100;
const idOf = (v) => String(v?._id || v || '');

/** Fields worth reporting at document level, with how to describe each. */
const HEADER_FIELDS = [
  ['grandTotal', 'Grand total', 'money'],
  ['subTotal', 'Subtotal', 'money'],
  ['discountTotal', 'Discount', 'money'],
  ['taxTotal', 'Tax', 'money'],
  ['freightCharges', 'Freight', 'money'],
  ['packingCharges', 'Packing', 'money'],
  ['otherCharges', 'Other charges', 'money'],
  ['validUntil', 'Valid until', 'date'],
  ['deliveryDate', 'Delivery date', 'date'],
  ['paymentTerms', 'Payment terms', 'text'],
  ['deliveryTerms', 'Delivery terms', 'text'],
  ['warrantyTerms', 'Warranty', 'text'],
  ['placeOfSupply', 'Place of supply', 'text'],
  ['currency', 'Currency', 'text'],
  ['notes', 'Notes to customer', 'text']
];

const asDay = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/** A stable key for matching a line across revisions. */
const lineKey = (line) => idOf(line.item) || `text:${String(line.description || '').trim().toLowerCase()}`;

/** Human label for a line, for when the item reference is gone. */
const lineLabel = (line) => line.item?.name || line.item?.sku || line.description || 'Unnamed line';

/**
 * Compares the line tables.
 *
 * Lines are matched on the item they point at, falling back to their description for
 * free-text lines. Matching on array position would report every line as changed the moment
 * someone inserts one at the top, which is precisely when an accurate diff matters most.
 */
function diffLines(before = [], after = []) {
  const beforeByKey = new Map(before.map((l) => [lineKey(l), l]));
  const afterByKey = new Map(after.map((l) => [lineKey(l), l]));

  const added = [];
  const removed = [];
  const changed = [];

  for (const [key, line] of afterByKey) {
    if (!beforeByKey.has(key)) {
      added.push({
        label: lineLabel(line),
        quantity: num(line.quantity),
        rate: money(line.rate),
        amount: money(line.lineTotal)
      });
    }
  }

  for (const [key, line] of beforeByKey) {
    if (!afterByKey.has(key)) {
      removed.push({
        label: lineLabel(line),
        quantity: num(line.quantity),
        rate: money(line.rate),
        amount: money(line.lineTotal)
      });
      continue;
    }

    const now = afterByKey.get(key);
    const fields = [];

    const compare = (field, label, format = money) => {
      const a = format(line[field]);
      const b = format(now[field]);
      if (a !== b) fields.push({ field, label, from: a, to: b });
    };

    compare('quantity', 'Quantity', num);
    compare('rate', 'Rate');
    compare('discountPercent', 'Discount %', num);
    compare('discountAmount', 'Discount');
    compare('taxRate', 'GST %', num);
    compare('lineTotal', 'Amount');
    /* An HT / LT panel line: the price its cost sheet calculates (services/quotationPanels.js). */
    if (line.panel?.calculatedRate != null || now.panel?.calculatedRate != null) {
      const a = money(line.panel?.calculatedRate);
      const b = money(now.panel?.calculatedRate);
      if (a !== b) fields.push({ field: 'panel.calculatedRate', label: 'Calculated price (cost sheet)', from: a, to: b });
    }

    const beforeSpec = String(line.remarks || line.specification || '').trim();
    const afterSpec = String(now.remarks || now.specification || '').trim();
    if (beforeSpec !== afterSpec) {
      fields.push({ field: 'specification', label: 'Specification', from: beforeSpec || null, to: afterSpec || null });
    }

    if (fields.length) changed.push({ label: lineLabel(now), fields });
  }

  return { added, removed, changed };
}

/** Compares attachments by file reference, so a rename reads as a change rather than a swap. */
function diffAttachments(before = [], after = []) {
  const beforeIds = new Set(before.map((a) => idOf(a.file)));
  const afterIds = new Set(after.map((a) => idOf(a.file)));

  return {
    added: after.filter((a) => !beforeIds.has(idOf(a.file))).map((a) => a.name),
    removed: before.filter((a) => !afterIds.has(idOf(a.file))).map((a) => a.name)
  };
}

/**
 * The full comparison. Returns a structure suited to rendering directly, plus a one-line
 * summary for the timeline, which is where most people will read it.
 */
export function computeRevisionDiff(before, after) {
  const header = [];

  for (const [field, label, kind] of HEADER_FIELDS) {
    const a = kind === 'date' ? asDay(before?.[field])
      : kind === 'money' ? money(before?.[field])
        : (before?.[field] ?? null);
    const b = kind === 'date' ? asDay(after?.[field])
      : kind === 'money' ? money(after?.[field])
        : (after?.[field] ?? null);

    if (String(a ?? '') !== String(b ?? '')) header.push({ field, label, kind, from: a, to: b });
  }

  const lines = diffLines(before?.lines, after?.lines);
  const attachments = diffAttachments(before?.attachments, after?.attachments);

  const termsBefore = (before?.terms || []).map((t) => `${t.heading}:${t.body}`).join('|');
  const termsAfter = (after?.terms || []).map((t) => `${t.heading}:${t.body}`).join('|');
  const termsChanged = termsBefore !== termsAfter;

  const valueDelta = money(after?.grandTotal) - money(before?.grandTotal);

  const counts = {
    header: header.length,
    linesAdded: lines.added.length,
    linesRemoved: lines.removed.length,
    linesChanged: lines.changed.length,
    attachmentsAdded: attachments.added.length,
    attachmentsRemoved: attachments.removed.length,
    terms: termsChanged ? 1 : 0
  };

  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  return {
    header,
    lines,
    attachments,
    termsChanged,
    valueDelta,
    counts,
    changeCount: total,
    summary: summarise({ counts, valueDelta, currency: after?.currency })
  };
}

/** One sentence, for the timeline row and the revision list. */
function summarise({ counts, valueDelta, currency = 'INR' }) {
  const parts = [];

  if (counts.linesAdded) parts.push(`${counts.linesAdded} line${counts.linesAdded > 1 ? 's' : ''} added`);
  if (counts.linesRemoved) parts.push(`${counts.linesRemoved} removed`);
  if (counts.linesChanged) parts.push(`${counts.linesChanged} amended`);
  if (counts.header) parts.push(`${counts.header} header field${counts.header > 1 ? 's' : ''}`);
  if (counts.terms) parts.push('terms rewritten');
  if (counts.attachmentsAdded) parts.push(`${counts.attachmentsAdded} annexure${counts.attachmentsAdded > 1 ? 's' : ''} added`);
  if (counts.attachmentsRemoved) parts.push(`${counts.attachmentsRemoved} annexure${counts.attachmentsRemoved > 1 ? 's' : ''} removed`);

  if (!parts.length) return 'Nothing changed';

  const fmt = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 0 }).format(Math.abs(n));
  const money = valueDelta === 0 ? 'value unchanged'
    : `value ${valueDelta > 0 ? 'up' : 'down'} ${fmt(valueDelta)}`;

  return `${parts.join(', ')} · ${money}`;
}

export default computeRevisionDiff;
