import { linePaise, matchesPrintedRate } from './annexure.js';

const numeric = v => Number(String(v ?? '').replaceAll(',', ''));
const cents = v => Math.round(numeric(v) * 100);
const printed = v => /^\d+(?:\.\d{1,2})?$/.test(String(v ?? '').replaceAll(',', ''));

// Propose the printed amount basis only when it reproduces the displayed
// rate exactly. Keep the original printed rate in the payload for the audit.
export function roundingPreview(r) {
  if (r.parent || !r.quantity || !r.rate || !printed(r.amount)) return;
  const q = numeric(r.quantity), rate = numeric(r.rate), amount = numeric(r.amount);
  const digits = String(r.rate).split('.')[1]?.length || 0;
  const paise = cents(r.amount);
  if (linePaise(q, rate) === paise || !matchesPrintedRate(q, paise, rate, digits)) return;
  const effective = Number((amount / q).toFixed(12));
  if (linePaise(q, effective) === paise) return String(effective);
}

export function prepareRates(rows) {
  return rows.map(row => {
    const roundedRate = roundingPreview(row);
    return roundedRate ? { ...row, roundedRate, rateBasis: 'PRINTED_AMOUNT' } : row;
  });
}

// Prepare a single, explicit attestation for unchanged page counts. Unmapped
// files and changed counts still require an individual explanation. No
// confirmation or explanation is recorded until the operator accepts it.
export function coveragePlan(inspection, rows, reasons, reconciled) {
  const pages = inspection?.coverage || [];
  const byName = new Map(pages.map(page => [page.name, { ...page, count: 0 }]));
  let unlinked = 0;
  const totals = new Map();
  for (const row of rows) {
    const source = String(row.source || '');
    let match;
    for (let i = source.indexOf(' / '); i >= 0; i = source.indexOf(' / ', i+3)) {
      match = byName.get(source.slice(0, i));
      if (match) break;
    }
    if (!match || !source.slice(match.name.length + 3).trim()) {
      unlinked++;
      continue;
    }
    match.count++;
    if (!row.parent) {
      const id = match.sourceId;
      totals.set(id, (totals.get(id) ?? 0) + (printed(row.amount) ? cents(row.amount) : NaN));
    }
  }
  const files = new Map((inspection?.sources || []).map(s => [s.id, s]));
  const groups = [], manual = [];
  const coverage = [...byName.values()].map(page => {
    const reason = String(reasons[page.name] ?? '').trim();
    const item = { ...page, reason };
    const same = page.count === page.extracted;
    if (reason.length >= 5) return item;
    // A vision discrepancy requires its own explanation even when the totals match.
    if (page.visionReview) {
      manual.push(item);
      return item;
    }
    if (same && page.tableDetected && !page.uncertainSections) return item;
    const source = files.get(page.sourceId);
    if (!reason && same && page.role === 'AWARD' && !page.tableDetected &&
        !page.count && !page.uncertainSections && source?.role === 'AWARD' && !source.lines) {
      item.proposed = 'Award reference page. No additional priced BOQ lines on this page.';
    } else if (!reason && same && reconciled && !page.tableDetected && !page.count &&
        !page.uncertainSections && page.role === 'SCHEDULE' && source?.lines > 0 &&
        printed(source?.subtotal) && totals.get(page.sourceId) === cents(source.subtotal)) {
      item.proposed = 'Non-BOQ cover or terms page. Schedule subtotal reconciles completely with the extracted BOQ pages.';
    } else if (!reason && same && reconciled && page.count > 0 && page.tableDetected &&
        page.role === 'SCHEDULE' && printed(source?.subtotal) &&
        totals.get(page.sourceId) === cents(source.subtotal) &&
        page.uncertainSections > 0 && page.sectionEvidence?.length === page.uncertainSections &&
        page.sectionEvidence.every(e => e.point === 'Header' ||
          !/^\s*[\d,]+(?:\.\d+)?\s*$/.test(e.amount || '') || numeric(e.amount) === 0)) {
      item.proposed = 'Confirmed printed layout and section headings. No omitted priced work. Page count and printed schedule subtotal reconcile.';
    }
    if (item.proposed) groups.push(item);
    else manual.push(item);
    return item;
  });
  return { coverage, groups, manual, unlinked, ready: coverage.length > 0 && !manual.length && !unlinked };
}

export function confirmedCoverage(plan, confirmed) {
  if (!plan.ready || !confirmed) return [];
  return plan.coverage.map(({ name, count, reason, proposed }) => ({ name, count, reason: reason || proposed || '' }));
}

// The server marks ambiguous amounts only when every compatible candidate
// must lie at the same exact subtotal boundary. Edits cancel the group.
export function matchedScans(inspection, rows) {
  if (!inspection?.declaredTotal || rows.length !== inspection.rows?.length) return [];
  const matched = [];
  let total = 0;
  for (const [index, row] of rows.entries()) {
    const source = inspection.rows[index];
    if (['source','quantity','rate','amount','parent'].some(k => String(source[k] ?? '') !== String(row[k] ?? ''))) return [];
    if (row.parent) continue;
    if (!printed(row.amount)) return [];
    total += cents(row.amount);
    if (!source.scanConflict || row.scanVerified) continue;
    if (source.visionNote) continue;
    if (!source.subtotalMatch || Object.keys(source.scanChoices || {}).length !== 1 ||
        !source.scanChoices.amount?.includes(row.amount)) return [];
    matched.push(row);
  }
  return total === cents(inspection.declaredTotal) ? matched : [];
}

/** Extracts an unambiguous heading-prefixed sub-item point (e.g. 14(c) under heading 44 -> 44(c)). */
export function suggestedSubItemPoint(row) {
  const hint = String(row?.referenceHint || '');
  const pt = String(row?.point || '').trim();
  const sub = pt.match(/^((?:S\d+-)?)(\d+)(\([a-z]\))$/i);
  if (!sub) return '';
  const headingMatch = hint.match(/under heading (\d+)/i);
  if (headingMatch && headingMatch[1] !== sub[2]) return sub[1] + headingMatch[1] + sub[3];
  const adjMatch = hint.match(/Adjacent points are (?:S\d+-)?(\d+)\([a-z]\) and/i);
  if (adjMatch && adjMatch[1] !== sub[2]) return sub[1] + adjMatch[1] + sub[3];
  return '';
}

/** Reconciles a row's unit rate so quantity × rate equals the printed PDF amount to the exact paisa. */
export function reconcileRowToPrintedAmount(row) {
  if (!row || row.parent) return row;
  const q = numeric(row.quantity), a = numeric(row.amount);
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(a) || a < 0) return row;
  const paise = cents(row.amount);
  let rateStr = '';
  for (const digits of [2, 4, 6, 8, 10, 12]) {
    const candidate = Number((a / q).toFixed(digits));
    if (linePaise(q, candidate) === paise) {
      rateStr = String(candidate);
      break;
    }
  }
  if (!rateStr) return row;
  return { ...row, rate: rateStr, rateBasis: undefined, roundedRate: undefined };
}

/** Reconciles a row's amount to exact quantity × printed rate. */
export function reconcileRowToQtyTimesRate(row) {
  if (!row || row.parent) return row;
  const q = numeric(row.quantity), r = numeric(row.rate);
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(r) || r < 0) return row;
  const paise = linePaise(q, r);
  if (!Number.isSafeInteger(paise)) return row;
  return { ...row, amount: (paise / 100).toFixed(2), rateBasis: undefined, roundedRate: undefined };
}

/** Applies suggested heading prefixes (without collisions) and confirms all pending sub-item reference checks. */
export function applySubItemFixes(rows, applyPrefixes = true) {
  const used = new Set(rows.map(r => `${String(r.parent || '').trim().toUpperCase()}|${String(r.point || '').trim().toUpperCase()}`));
  return rows.map(r => {
    if (!r.referenceCheck || r.pointVerified) return r;
    if (applyPrefixes) {
      const nextPt = suggestedSubItemPoint(r);
      const nextKey = `${String(r.parent || '').trim().toUpperCase()}|${nextPt.toUpperCase()}`;
      if (nextPt && !used.has(nextKey)) {
        used.add(nextKey);
        return { ...r, point: nextPt, pointVerified: true };
      }
    }
    return { ...r, pointVerified: true };
  });
}

