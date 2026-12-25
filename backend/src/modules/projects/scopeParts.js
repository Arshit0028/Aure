/**
 * Conditional EPC Scope Part detection & Multi-Document Award / PO Value reconciliation.
 *
 * Strictly traces Civil, Supply, Erection, Testing & Commissioning (SITC), and O&M parts
 * ONLY when present in the project's tender/award/BOQ documents — ordinary single-scope
 * contracts remain clean without forced empty buckets.
 */

export const SCOPE_PARTS = Object.freeze(['CIVIL', 'SUPPLY', 'ERECTION', 'SITC', 'OM']);

export const SCOPE_LABELS = Object.freeze({
  CIVIL: 'Civil Works',
  SUPPLY: 'Supply',
  ERECTION: 'Erection / Installation',
  SITC: 'Testing & Commissioning (SITC)',
  OM: 'O&M / Maintenance',
});

export const SCOPE_SUFFIX = Object.freeze({
  CIVIL: 'CIV',
  SUPPLY: 'SUP',
  ERECTION: 'ERC',
  SITC: 'SITC',
  OM: 'OM',
});

const SITC_RE = /\b(?:testing\s*(?:&|and|\/)\s*(?:pre[-\s]*)?commissioning|pre[-\s]*commissioning|commissioning\s+of|sitc\b|erection\s*\/\s*testing\s*\/\s*commissioning|testing,?\s*commissioning|validation\s*(?:&|and)\s*commissioning|iso\s*class\s*\d+\s*validation)\b/i;
const OM_RE = /\b(?:operation\s*(?:&|and)\s*maintenance|o\s*&\s*m\s+(?:of|charges|portion|contract|schedule)|annual\s+maintenance\s+contract|\bamc\b)\b/i;
const CIVIL_RE = /\b(?:civil\s+works?|schedule[-\s]*civil|civil\s+portion|earthwork|excavation|backfilling|pcc\b|rcc\b|reinforced\s+cement|plain\s+cement|brick\s*(?:work|masonry)|plastering|foundation\s+(?:work|bolt|for)|control\s+room\s+building|boundary\s+wall|retaining\s+wall|cable\s+trench\s+civil|road\s+work|storm\s+water\s+drain|chain\s+link\s+fenc|gravel\s+filling|site\s+levelling|structural\s+civil|masonry)\b/i;
const ERECTION_RE = /(?:[—–-]\s*installation\b|[—–-]\s*erection\b|\b(?:erection\b|installation\b|stringing\b|laying\s+(?:of|and)|cable\s+termination(?!\s+kit)|dismantling\b|fixing\s+of|mounting\s+of|earthing\s+installation|erection\s+portion|erection\s+charges|erection\s+contract)\b)/i;
const SUPPLY_RE = /(?:[—–-]\s*supply\b|\b(?:supply\s+portion|supply\s+contract|supply\s+of\b|brought\s+out\s+items|mandatory\s+spares|ex[-\s]*works\s+supply|supply\s+part|supply\s+price|supply\s+material|equipment\s+supply)\b)/i;

/** Detects an EPC scope part from explicit text. Returns '' when none is explicitly present. */
export function detectScopePart(text, { hsnSac = '', fallback = '' } = {}) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const hsn = String(hsnSac || '').replace(/\s+/g, '').trim();
  if (s) {
    if (SITC_RE.test(s)) return 'SITC';
    if (OM_RE.test(s)) return 'OM';
    if (CIVIL_RE.test(s)) return 'CIVIL';
    if (ERECTION_RE.test(s)) return 'ERECTION';
    if (SUPPLY_RE.test(s)) return 'SUPPLY';
  }
  if (/^9954\d*/.test(hsn)) return 'ERECTION';
  if (/^\d{4,8}$/.test(hsn) && !hsn.startsWith('99')) return 'SUPPLY';
  return SCOPE_PARTS.includes(fallback) ? fallback : '';
}

/** Detects a file-level scope hint from filename and opening heading lines (never from generic multi-scope subject lines). */
export function detectFileScopeHint(fileName, sheets = []) {
  const name = String(fileName || '');
  // Explicit single-part filename markers (e.g. Award---Thana---SSD-584_Supply.pdf, _Erection.pdf, Civil_BOQ.xlsx)
  const hasSupply = /\bsupply\b/i.test(name);
  const hasErection = /\berection|installation\b/i.test(name);
  const hasCivil = /\bcivil\b/i.test(name);
  const hasSitc = /\bsitc|commissioning\b/i.test(name);
  const count = [hasSupply, hasErection, hasCivil, hasSitc].filter(Boolean).length;
  if (count === 1) {
    if (hasCivil) return 'CIVIL';
    if (hasSitc) return 'SITC';
    if (hasErection) return 'ERECTION';
    if (hasSupply) return 'SUPPLY';
  }
  // Check top heading lines for explicit single-portion headings (like "SCHEDULE OF QUANTITIES & PRICES FOR CIVIL WORKS")
  const topLines = (sheets || [])
    .slice(0, 2)
    .flatMap(s => String(s.topMatter || s.rawText || '').split(/\r?\n/).slice(0, 12))
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  for (const line of topLines) {
    if (/^\(?supply\s+portion\)?$|\bsupply\s+contract\b|\bschedule[^.\n]{0,40}brought\s+out\b/i.test(line)) return 'SUPPLY';
    if (/^\(?erection\s+portion\)?$|\berection\s+contract\b/i.test(line)) return 'ERECTION';
    if (/\bschedule[^.\n]{0,40}civil\s+works?\b|\bannexure[-\s]*iv\b.*\bcivil\b|\bcivil\s+works?\s+boq\b/i.test(line)) return 'CIVIL';
  }
  return '';
}

const normDescKey = text => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 64);

/**
 * Assigns conditional scopePart tags to BOQ rows ONLY when the tender actually exhibits
 * recognizable EPC parts (Civil / Supply / Erection / Testing & Commissioning / O&M).
 * Plain single-scope tenders remain untagged (`scopePart: undefined`).
 */
export function assignRowScopeParts(rows, { fileName = '', sheets = [], scheduleHint = '', annexScopeHint = '' } = {}) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const fileHint =
    (SCOPE_PARTS.includes(annexScopeHint) ? annexScopeHint : '') ||
    detectFileScopeHint(fileName, sheets) ||
    detectScopePart(scheduleHint);

  // Detect paired Supply + Erection composite contracts (e.g. rows 1-38 "Transformer...", rows 39-76 "Erection Transformer...")
  const erectedBases = new Set();
  for (const row of rows) {
    if (row.parent) continue;
    const desc = String(row.description || '').replace(/\s+/g, ' ').trim();
    const m = desc.match(/^(?:erection|installation)\s+(?:of\s+)?(.+)$/i);
    if (m) {
      const k = normDescKey(m[1]);
      if (k.length >= 6) erectedBases.add(k);
    }
  }
  const pairedSupplyMatches = erectedBases.size >= 3
    ? rows.filter(r => !r.parent && !/^(?:erection|installation)\b/i.test(String(r.description || '').trim()) && erectedBases.has(normDescKey(r.description))).length
    : 0;
  const isPairedSupplyErection = pairedSupplyMatches >= 3;

  // First pass: check how many rows have genuine explicit EPC scope signals
  const tagged = rows.map(row => {
    if (row.parent) return row;
    const textPart = detectScopePart(row.description);
    let part = textPart || '';
    if (!part && isPairedSupplyErection) {
      // In a paired Supply + Erection composite works contract, non-"Erection ..." items are Supply lines
      part = 'SUPPLY';
    }
    if (!part) part = detectScopePart('', { hsnSac: row.hsnSac });
    // If file itself is explicitly single-portion (e.g. Annexure-IV Civil Works), inherit fileHint.
    if (!part && fileHint) part = fileHint;
    return { row, part };
  });

  const nonEmptyParts = new Set(tagged.map(x => x?.part).filter(Boolean));
  // Conditional rule ("not for all project"): if no EPC scope signal exists anywhere, leave rows clean.
  if (!nonEmptyParts.size) return rows;

  return tagged.map(entry => {
    if (!entry || !entry.row) return entry;
    const { row, part } = entry;
    if (!part) return row;
    // Refine WORK vs PRODUCT when HSN/SAC or explicit Supply/Erection signal is unambiguous and no explicit kind column forced otherwise
    let kind = row.kind;
    if (part === 'SUPPLY' && kind === 'WORK' && row.hsnSac && /^\d{4,8}$/.test(String(row.hsnSac).trim()) && !String(row.hsnSac).trim().startsWith('99')) {
      kind = 'PRODUCT';
    }
    return { ...row, kind, scopePart: part };
  });
}

function parseIndianNumber(raw) {
  const cleaned = String(raw ?? '').replace(/,/g, '').replace(/\/-$/, '').trim();
  if (!/^\d+(?:\.\d{1,3})?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toFixed2(n) {
  return (Math.round(Number(n) * 100) / 100).toFixed(2);
}

function normAnnexure(raw) {
  const m = String(raw || '').match(/\bannexure[\s.:_-]*([ivxl]+|\d+)\b/i);
  if (!m) return '';
  return 'Annexure-' + m[1].toUpperCase();
}

/**
 * Extracts structured Award / PO contract value, tax basis, and part-wise summary rows
 * (Civil / Supply / Erection / Testing & Commissioning / O&M) from an Award or Work Order PDF.
 */
export function extractAwardDocumentSummary(name, sheets = [], role = 'AWARD', { parsedTotals = [] } = {}) {
  const rawPages = (sheets || []).map(s => String(s.rawText || '')).join('\n');
  const fileScope = detectFileScopeHint(name, sheets);

  // Detect tax basis cleanly
  const taxBases = new Set();
  if (/\b(?:all\s+taxes\s+(?:and|&)\s+duties\s+are\s+included|inclusive\s+of\s+(?:all\s+)?(?:applicable\s+)?(?:gst|taxes|duties)|incl\.?\s*(?:of\s+)?gst|including\s+(?:all\s+)?(?:gst|taxes))\b/i.test(rawPages)) {
    taxBases.add('INCL_GST');
  }
  if (/\b(?:exclusive\s+of\s+(?:all\s+)?(?:gst|taxes)|excl\.?\s*(?:of\s+)?gst|excluding\s+(?:all\s+)?(?:gst|taxes)|gst\s+(?:shall\s+be\s+)?extra|taxes?\s+(?:and\s+duties\s+)?(?:are|shall\s+be)\s+extra)\b/i.test(rawPages)) {
    taxBases.add('EXCL_GST');
  }
  const taxBasis = taxBases.size === 1 ? [...taxBases][0] : 'UNSPECIFIED';

  const exactTotals = [];
  const roundedTotals = [];
  const summaryParts = [];
  const seenPartKeys = new Set();

  const pushTotal = (rawAmt, priority = 1) => {
    const num = parseIndianNumber(rawAmt);
    if (!num || num <= 0) return;
    const isExact = /\.\d{2}$/.test(String(rawAmt).replace(/,/g, '').trim());
    const target = isExact ? exactTotals : roundedTotals;
    const existing = target.find(t => Math.abs(t.num - num) < 0.005);
    if (existing) {
      if (priority > existing.priority) existing.priority = priority;
    } else {
      target.push({ num, amount: toFixed2(num), priority });
    }
  };

  // For SCHEDULE Work Orders (e.g. NPCL BOP Work Orders), pick up explicit parsed grand order values first
  if (role === 'SCHEDULE' && Array.isArray(parsedTotals)) {
    for (const t of parsedTotals) {
      if (
        t?.kind === 'grand' &&
        t?.value &&
        /\b(?:order\s+value|grand\s+total|contract\s+(?:value|price|amount)|award\s+(?:value|price|amount)|(?:po|wo)\s+(?:value|total))\b/i.test(String(t.label || ''))
      ) {
        pushTotal(t.value, 4);
      }
    }
  }

  for (const sheet of sheets || []) {
    const lines = String(sheet.rawText || '').split(/\r?\n/);
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];

    // 1. Inspect tabular rows (great for Award Summary Tables like Schedule E / H / F / CIVIL / D)
    if (role === 'AWARD') {
      for (const cells of rows) {
        const clean = (cells || []).map(c => String(c ?? '').replace(/\s+/g, ' ').trim());
        const joined = clean.filter(Boolean).join(' ');
        if (!joined) continue;

        // Portion total row inside table: e.g. "3 | Total Supply Portion | | 19,62,92,626.06 |"
        if (/\b(?:total\s+(?:supply|erection|civil|sitc|contract|award|order|o\s*&\s*m)\s*(?:portion|part|value|amount|price)?|grand\s+total)\b/i.test(joined)) {
          const nums = clean.map(parseIndianNumber).filter(n => n && n >= 100);
          if (nums.length) pushTotal(clean.find(c => parseIndianNumber(c) === nums[nums.length - 1]), 3);
          continue;
        }

        // Schedule breakdown row inside Award summary table: e.g. "Schedule of Quantities & Prices for Civil Works | CIVIL | 48744085.94 | Annexure-IV"
        if (/\b(?:schedule\s+of\s+quantit|brought\s+out|mandatory\s+spares|civil\s+works?|erection|testing|commissioning|operation\s*(?:&|and)\s*maintenance|annexure[\s.:_-]*(?:[ivxl]+|\d+))\b/i.test(joined)) {
          const amtCell = [...clean].reverse().find(c => {
            const n = parseIndianNumber(c);
            return n && n >= 1000 && !/^\d{4}$/.test(c); // avoid years like 2026
          });
          const num = amtCell ? parseIndianNumber(amtCell) : null;
          if (!num) continue;
          const annex = normAnnexure(joined);
          const descCell = clean.find(c => c.length >= 8 && !parseIndianNumber(c) && !/^annexure/i.test(c)) || joined;
          const scopePart = detectScopePart(descCell, { fallback: fileScope }) || fileScope || undefined;
          const label = descCell.replace(/^schedule\s+of\s+quantit(?:y|ies)\s*(?:&|and)\s*prices?\s*(?:for\s+)?/i, '').trim() || descCell;
          const key = `${annex}|${toFixed2(num)}`;
          if (!seenPartKeys.has(key)) {
            seenPartKeys.add(key);
            summaryParts.push({
              label: annex ? `${label} (${annex})` : label,
              source: name,
              amount: toFixed2(num),
              ...(scopePart ? { scopePart } : {}),
              ...(annex ? { annexure: annex } : {}),
            });
          }
        }
      }
    }

    // 2. Inspect raw lines for Award/PO/Order total declarations (works on both AWARD & SCHEDULE Work Orders)
    for (const rawLine of lines) {
      const line = rawLine.replace(/\s+/g, ' ').trim();
      if (!line) continue;

      // Table or footer portion totals: "Total Supply Portion 19,62,92,626.06", "Total Erection Portion (1+2+3) 6,08,65,998.94", "Total Order Value 12,960,249.91"
      const mExplicit = line.match(
        /\b(?:grand\s+total|total\s+(?:supply|erection|civil|sitc|contract|award|order|po|wo)\s*(?:portion|part|value|amount|price)?)(?:\s*\([^)]{0,30}\))?[^\n\d]{0,45}(?:(?:₹|INR|Rs\.?)\s*)?(\d[\d,]*\.\d{2})(?:\s*\/-)?/i
      );
      if (mExplicit) {
        pushTotal(mExplicit[1], 3);
        continue;
      }

      if (role === 'AWARD') {
        const mGenericTotal = line.match(
          /\b(?:grand\s+)?total\b[^\n]{0,70}?\s(?:(?:₹|INR|Rs\.?)\s*)?(\d[\d,]*\.\d{2})(?:\s*\/-)?(?:\s*\([^)]{0,40}\))?(?:\s*only\.?)?\s*$/i
        );
        if (mGenericTotal) {
          pushTotal(mGenericTotal[1], 3);
          continue;
        }

        // Prose award amounts: "quoted rates amounting to Rs. 19,62,92,626/-", "Say Rs. 6,08,65,999/-", "Award / Contract / Order Value: Rs. ..."
        const mProse = line.match(
          /\b(?:amounting\s+to|say|award(?:ed)?\s+(?:price|value|amount|total)|loa\s+(?:price|value|amount)|contract\s+(?:price|value|amount)|order\s+(?:price|value|amount))\s*[:.-]?\s*(?:₹|INR|Rs\.?)\s*(\d[\d,]*(?:\.\d{1,2})?)(?:\s*\/-)?/i
        );
        if (mProse) {
          pushTotal(mProse[1], 2);
          continue;
        }

        // Line-based schedule breakdown fallback when OCR didn't produce grid rows
        if (/\bannexure[\s.:_-]*(?:[ivxl]+|\d+)\b/i.test(line) && !/\b(?:enclosed|attached|herewith)\b/i.test(line)) {
          const mAmt = line.match(/(\d[\d,]{3,}\.\d{2})/);
          if (mAmt) {
            const num = parseIndianNumber(mAmt[1]);
            const annex = normAnnexure(line);
            const key = `${annex}|${toFixed2(num)}`;
            if (num && !seenPartKeys.has(key)) {
              seenPartKeys.add(key);
              const cleanLabel = line
                .replace(mAmt[0], '')
                .replace(/\bannexure[\s.:_-]*(?:[ivxl]+|\d+)\b/i, '')
                .replace(/^\d+\s+/, '')
                .replace(/^schedule\s+of\s+quantit(?:y|ies)\s*(?:&|and)\s*prices?\s*(?:for\s+)?/i, '')
                .replace(/\s+/g, ' ')
                .trim();
              const scopePart = detectScopePart(cleanLabel, { fallback: fileScope }) || fileScope || undefined;
              summaryParts.push({
                label: annex ? `${cleanLabel || annex} (${annex})` : cleanLabel || name.replace(/\.pdf$/i, ''),
                source: name,
                amount: toFixed2(num),
                ...(scopePart ? { scopePart } : {}),
                ...(annex ? { annexure: annex } : {}),
              });
            }
          }
        }
      }
    }
  }

  // Reconcile exact vs rounded totals & component sums cleanly
  const partsSum = summaryParts.length
    ? summaryParts.reduce((s, p) => s + Math.round(Number(p.amount) * 100), 0) / 100
    : 0;

  let docTotal = null;
  if (exactTotals.length === 1) {
    docTotal = exactTotals[0].amount;
  } else if (exactTotals.length > 1) {
    // 1. Prefer exact total that reconciles with the sum of extracted schedule sub-parts
    const sumMatch = partsSum > 0 ? exactTotals.find(t => Math.abs(t.num - partsSum) <= 1.05) : null;
    if (sumMatch) {
      docTotal = sumMatch.amount;
    } else {
      // 2. Prefer strictly unambiguous highest-priority exact total; leave null on conflicting equal-priority totals
      const maxPrio = Math.max(...exactTotals.map(t => t.priority));
      const top = exactTotals.filter(t => t.priority === maxPrio);
      docTotal = top.length === 1 ? top[0].amount : null;
    }
  } else if (partsSum > 0) {
    // If rounded prose total (e.g. Say Rs. 6,08,65,999/-) matches partsSum (6,08,65,998.94) within ₹1, keep exact partsSum!
    docTotal = toFixed2(partsSum);
  } else if (roundedTotals.length === 1) {
    docTotal = roundedTotals[0].amount;
  } else if (roundedTotals.length > 1) {
    const maxPrio = Math.max(...roundedTotals.map(t => t.priority));
    const top = roundedTotals.filter(t => t.priority === maxPrio);
    docTotal = top.length === 1 ? top[0].amount : null;
  }

  // If summaryParts sum cleanly matches docTotal (within ₹1.05), keep detailed sub-parts; otherwise collapse to 1 doc-level part
  const verifiedParts =
    summaryParts.length && docTotal && Math.abs(partsSum - Number(docTotal)) <= 1.05
      ? summaryParts
      : docTotal
        ? [{
            label: name.replace(/\.[^.]+$/, ''),
            source: name,
            amount: docTotal,
            ...(fileScope ? { scopePart: fileScope } : {}),
          }]
        : [];

  return {
    name,
    role,
    docTotal,
    taxBasis,
    fileScope,
    parts: verifiedParts,
  };
}

/**
 * Summarizes detected EPC scope parts (Civil / Supply / Erection / Testing & Commissioning / O&M)
 * across BOQ lines AND Award portions. Returns null when the project has no detected EPC parts.
 */
export function summarizeScopeParts(rows = [], awardItems = []) {
  const byPart = new Map();
  const ensure = part => {
    if (!byPart.has(part)) {
      byPart.set(part, {
        part,
        label: SCOPE_LABELS[part] || part,
        boqCount: 0,
        boqBasicPaise: 0,
        boqTaxPaise: 0,
        awardPaise: 0,
        annexures: [],
      });
    }
    return byPart.get(part);
  };

  for (const r of rows || []) {
    if (r.parent || !r.scopePart || !SCOPE_PARTS.includes(r.scopePart)) continue;
    const bucket = ensure(r.scopePart);
    const amt = typeof r.amount === 'number' && Number.isSafeInteger(r.amount)
      ? r.amount
      : Math.round((parseIndianNumber(r.amount) || 0) * 100);
    const tax = typeof r.tax === 'number' && Number.isSafeInteger(r.tax)
      ? r.tax
      : r.gst != null && String(r.gst).trim() !== ''
        ? Math.round((amt * Number(String(r.gst).replace(/%$/, ''))) / 100)
        : 0;
    bucket.boqCount += 1;
    bucket.boqBasicPaise += amt;
    bucket.boqTaxPaise += tax;
  }

  for (const item of awardItems || []) {
    const part = item.scopePart && SCOPE_PARTS.includes(item.scopePart)
      ? item.scopePart
      : detectScopePart(item.label || item.name || '');
    if (!part) continue;
    const bucket = ensure(part);
    const amt = typeof item.amount === 'number' && Number.isSafeInteger(item.amount)
      ? item.amount
      : Math.round((parseIndianNumber(item.amount) || 0) * 100);
    bucket.awardPaise += amt;
    if (item.annexure && !bucket.annexures.includes(item.annexure)) {
      bucket.annexures.push(item.annexure);
    }
  }

  if (!byPart.size) return null;
  return SCOPE_PARTS.filter(k => byPart.has(k)).map(k => byPart.get(k));
}
