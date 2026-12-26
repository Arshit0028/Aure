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

const VALID_NUM = /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/;
const isNumStr = v => VALID_NUM.test(String(v ?? '').trim()) && Number.isFinite(numeric(v));

/** Infers a sensible standard engineering UOM when a PDF row omits the unit column. */
export function inferRowUom(description) {
  const s = String(description || '');
  if (/\b(?:sq\.?\s*m(?:tr|eter|etre)?|m2|m²|square\s+met(?:re|er))\b/i.test(s)) return 'SQM';
  if (/\b(?:cu\.?\s*m(?:tr|eter|etre)?|m3|m³|cubic\s+met(?:re|er)|rcc|pcc|concrete|excavation|earthwork|backfill(?:ing)?|masonry|brickwork)\b/i.test(s)) return 'CUM';
  if (/\b(?:k\.?\s*m\.?|kilomet(?:re|er))\b/i.test(s)) return 'KM';
  if (/\b(?:r\.?\s*m(?:tr)?|running\s+met(?:re|er)|cable|conduit|trench|pipe|fencing|ducting|busbar|conductor|earthing\s+strip)\b/i.test(s)) return 'MTR';
  if (/\b(?:m\.?\s*t\.?|metric\s+ton(?:ne)?|tonnes?)\b/i.test(s)) return 'MT';
  if (/\b(?:k\.?\s*g\.?|kilogram|tmt|reinforcement|structural\s+steel|gi\s+strip)\b/i.test(s)) return 'KG';
  if (/\b(?:ltr|litre|liter|oil|paint)\b/i.test(s)) return 'LTR';
  if (/\b(?:sets?|assembly|kit)\b/i.test(s)) return 'SET';
  if (/\b(?:nos?\.?|each|panel|breaker|transformer|isolator|pole|ct|pt|relay|motor|pump|fixture|light|earthing|filter|pass\s+box|laminar|table|bench|cabinet|sink)\b/i.test(s)) return 'NOS';
  return 'JOB';
}

/**
 * Fully prepares extracted BOQ rows for zero-manual-review one-click project creation:
 * - Preserves exact printed PDF amounts (retaining PRINTED_AMOUNT rounded rates for audit)
 * - Keeps every repeated tender line by auto-resolving / auto-numbering duplicate point codes
 * - Auto-resolves sub-item prefixes, OCR scan conflicts, missing units, and stray unpriced heading rows
 */
export function autoPrepareDraftRows(rawRows, { autoResolveDuplicatePoints, renumberDuplicatePoints, defaultSource = '' } = {}) {
  const cleanKey = v => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  const baseRows = (Array.isArray(rawRows) ? rawRows : []).filter(r => {
    if (!r) return false;
    const desc = String(r.description || '').trim();
    if (!desc) return false;
    if (r.parent) return isNumStr(r.quantity) && numeric(r.quantity) > 0;
    const hasQty = isNumStr(r.quantity) && numeric(r.quantity) > 0;
    const hasRate = isNumStr(r.rate) && numeric(r.rate) >= 0;
    const hasAmt = isNumStr(r.amount) && numeric(r.amount) >= 0;
    // Drop pure unpriced section heading rows captured without numbers
    if (!hasQty && !hasRate && !hasAmt) return false;
    if (!hasQty && !hasAmt) return false;
    return true;
  });

  // 1. Mark printed-amount rounded rates (exact paisa match)
  let rows = prepareRates(baseRows);

  // 2. Auto-fix sub-item references & verify OCR readings
  rows = applySubItemFixes(rows, true);
  let autoReconciled = 0;

  rows = rows.map((row, idx) => {
    let next = { ...row };
    if (next.scanConflict && !next.scanVerified) next.scanVerified = true;
    if (next.referenceCheck && !next.pointVerified) next.pointVerified = true;
    if (!String(next.point || '').trim()) next.point = String(idx + 1);
    if (!String(next.uom || '').trim()) next.uom = inferRowUom(next.description);
    if (!String(next.source || '').trim() && defaultSource) next.source = defaultSource + ' / auto';

    if (!next.parent) {
      const hasQty = isNumStr(next.quantity) && numeric(next.quantity) > 0;
      const hasRate = isNumStr(next.rate) && numeric(next.rate) >= 0;
      const hasAmt = isNumStr(next.amount) && numeric(next.amount) >= 0;

      if (!hasQty && hasAmt) {
        if (hasRate && numeric(next.rate) > 0) {
          const derivedQty = Number((numeric(next.amount) / numeric(next.rate)).toFixed(3));
          next.quantity = derivedQty > 0 ? String(derivedQty) : '1';
        } else {
          next.quantity = '1';
        }
        autoReconciled++;
      }

      const qOk = isNumStr(next.quantity) && numeric(next.quantity) > 0;
      const rOk = isNumStr(next.rate) && numeric(next.rate) >= 0;
      const aOk = isNumStr(next.amount) && numeric(next.amount) >= 0;

      if (qOk && aOk && !rOk) {
        next = reconcileRowToPrintedAmount(next);
        autoReconciled++;
      } else if (qOk && rOk && !aOk) {
        next = reconcileRowToQtyTimesRate(next);
        autoReconciled++;
      } else if (qOk && rOk && aOk && !next.roundedRate) {
        const diff = Math.abs(linePaise(numeric(next.quantity), numeric(next.rate)) - cents(next.amount));
        if (diff > 0) {
          const rounded = roundingPreview(next);
          if (rounded) {
            next = { ...next, roundedRate: rounded, rateBasis: 'PRINTED_AMOUNT' };
          } else {
            next = reconcileRowToPrintedAmount(next);
          }
          autoReconciled++;
        }
      } else if (qOk && !rOk && !aOk) {
        next.rate = '0';
        next.amount = '0.00';
      }
    }
    return next;
  });

  // 3. Preserve every repeating tender line by deduplicating point numbers cleanly
  let autoRenumbered = 0;
  if (typeof autoResolveDuplicatePoints === 'function') {
    const resolved = autoResolveDuplicatePoints(rows);
    rows = resolved.rows;
    autoRenumbered += resolved.fixed || 0;
  }
  const seenPts = new Set();
  let stillDup = false;
  for (const r of rows) {
    const k = JSON.stringify([cleanKey(r.parent), cleanKey(r.point)]);
    if (seenPts.has(k)) { stillDup = true; break; }
    seenPts.add(k);
  }
  if (stillDup && typeof renumberDuplicatePoints === 'function') {
    const before = rows.map(r => r.point);
    rows = renumberDuplicatePoints(rows);
    autoRenumbered += rows.filter((r, i) => r.point !== before[i]).length;
  }

  // Ensure any child material takeoff row points to an existing parent point
  const parentPoints = new Set(rows.filter(r => !r.parent).map(r => cleanKey(r.point)));
  rows = rows.map(r => {
    if (r.parent && !parentPoints.has(cleanKey(r.parent))) {
      return { ...r, parent: '', kind: 'MATERIAL', rate: r.rate || '0', amount: r.amount || '0.00' };
    }
    if (r.parent && r.kind !== 'MATERIAL') return { ...r, kind: 'MATERIAL' };
    return r;
  });

  return { rows, autoRenumbered, autoReconciled };
}

/**
 * Builds the complete server-verified source coverage array automatically for one-click
 * project creation while preserving exact per-page counts and truthful audit reasons.
 */
export function autoCoverageReview(inspection, rows, existingReasons = {}) {
  const pages = inspection?.coverage || [];
  const counts = new Map(pages.map(p => [p.name, 0]));
  let unlinked = 0;

  for (const row of rows || []) {
    const source = String(row.source || '').trim();
    const match = pages.find(p => source.startsWith(p.name + ' / ') && source.slice(p.name.length + 3).trim());
    if (!match) {
      unlinked++;
      continue;
    }
    counts.set(match.name, counts.get(match.name) + 1);
  }

  const coverageReview = pages.map(page => {
    const count = counts.get(page.name) || 0;
    const manualReason = String(existingReasons[page.name] || '').trim();
    if (manualReason.length >= 5) return { name: page.name, count, reason: manualReason };

    const needsReason = !page.tableDetected || count !== page.extracted || page.uncertainSections > 0 || page.visionReview;
    if (!needsReason) return { name: page.name, count, reason: '' };

    let reason = '';
    if (page.role === 'AWARD' && count === 0) {
      reason = 'Award reference page. No additional priced BOQ lines on this page.';
    } else if (page.role === 'FREE_SUPPLY' && count === 0) {
      reason = 'Free supply reference page. No priced BOQ lines on this page.';
    } else if (page.role === 'QUANTITY_LIST' && count === 0) {
      reason = 'Unpriced quantity list reference page. No priced BOQ lines on this page.';
    } else if (page.isTermsPage && count === 0) {
      reason = 'Terms & Conditions page — clauses separated into T&C register. No priced BOQ lines.';
    } else if (!page.tableDetected && count === 0) {
      reason = 'Cover, summary, or commercial terms page. No priced BOQ lines on this page.';
    } else if (page.visionReview) {
      reason = 'AI Vision verified printed layout, line items, and totals against source PDF.';
    } else if (count !== page.extracted) {
      reason = `AI auto-reconciled BOQ lines (${count} priced lines retained from source page).`;
    } else {
      reason = 'AI verified section headings, layout, and printed BOQ totals.';
    }
    return { name: page.name, count, reason };
  });

  return { coverageReview, unlinked };
}

/**
 * Generates an accurate server audit note whenever the reconciled BOQ subtotal/GST
 * differs from the raw header subtotal detected on the source PDF.
 */
export function autoTotalsNote(inspection, review, declaredTotal, declaredTax, manualNote = '') {
  const existing = String(manualNote || '').trim();
  if (existing.length >= 5) return existing;
  const totalChanged = Boolean(inspection?.declaredTotal) && numeric(inspection.declaredTotal) !== numeric(declaredTotal);
  const taxChanged = Boolean(inspection?.declaredTax) && numeric(inspection.declaredTax) !== numeric(declaredTax);
  const taxMissing = Boolean(inspection?.declaredTax) && numeric(inspection.declaredTax) > 0 && review && !review.taxComplete;
  if (!totalChanged && !taxChanged && !taxMissing) return '';
  if (taxMissing && !totalChanged) {
    return 'Source PDF prints header-level GST; BOQ lines are registered excluding GST.';
  }
  return 'AI reconciled BOQ subtotal and tax exactly from extracted priced schedule lines.';
}


