import { groqEnabled, groqRespond } from '../groqAI.js';

/**
 * Groq AI HSN / SAC code verification for Purchase Comparison Sheet uploads.
 *
 * Purely advisory and fill-only for blank HSNs:
 *  - Checks every uploaded line's description (plus optional make / catalogue no. / UOM)
 *    against Indian GST HSN / SAC tariff classifications via Groq AI in compact batches.
 *  - Existing Item Master HSNs are NEVER silently overwritten: matches show as VERIFIED,
 *    while different 4-digit tariff headings are flagged as MISMATCH for review.
 *  - New items (or existing master items with blank HSN) receive a validated 4–8 digit
 *    suggested HSN code that the buyer can review/edit before importing.
 *  - Gracefully degrades when GROQ_API_KEY is unset, rate-limited, or unreachable so
 *    comparison uploads and existing business flows are never blocked.
 */

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 600;
const VALID_GST_SLABS = new Set([0, 5, 12, 18, 28]);
const hsnCache = new Map();

export function clearHsnCache() {
  hsnCache.clear();
}

/** Normalize a raw HSN/SAC string into 4–8 digits, or "" if invalid. */
export function cleanHsn(raw) {
  if (raw == null) return '';
  const digits = String(raw).replace(/[\s.-]+/g, '').trim();
  return /^\d{4,8}$/.test(digits) ? digits : '';
}

/**
 * Two valid HSN/SAC codes match when equal, one refines the other (prefix),
 * or both belong to the same 4-digit Indian GST tariff heading.
 */
export function hsnCodesMatch(a, b) {
  const ca = cleanHsn(a);
  const cb = cleanHsn(b);
  if (!ca || !cb) return false;
  return ca === cb || ca.startsWith(cb) || cb.startsWith(ca) || ca.slice(0, 4) === cb.slice(0, 4);
}

function normKey(item = {}) {
  const desc = String(item.description || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 220);
  const make = String(item.catalogueMake || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 40);
  const uom = String(item.uom || '').trim().toUpperCase().slice(0, 12);
  return `${desc}|${make}|${uom}`;
}

function cacheGet(k) {
  const hit = hsnCache.get(k);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    hsnCache.delete(k);
    return null;
  }
  return hit.value;
}

function cacheSet(k, value) {
  if (hsnCache.size >= CACHE_MAX) {
    const oldest = hsnCache.keys().next().value;
    if (oldest !== undefined) hsnCache.delete(oldest);
  }
  hsnCache.set(k, { at: Date.now(), value });
}

function normalizeGst(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && VALID_GST_SLABS.has(n) ? n : null;
}

function normalizeConfidence(raw) {
  const c = String(raw || '').trim().toUpperCase();
  return ['HIGH', 'MEDIUM', 'LOW'].includes(c) ? c : 'MEDIUM';
}

/**
 * Pure: derive deterministic verification status from master HSN, sheet HSN,
 * and Groq AI's suggested HSN without blindly trusting AI labels.
 */
export function evaluateHsnResult({
  currentHsn = '',
  sheetHsn = '',
  suggestedHsn = '',
  gstRate = null,
  confidence = 'MEDIUM',
  reason = '',
  model = null,
  fromCache = false,
} = {}) {
  const master = cleanHsn(currentHsn);
  const sheet = cleanHsn(sheetHsn);
  const ai = cleanHsn(suggestedHsn);
  const gst = normalizeGst(gstRate);
  const conf = normalizeConfidence(confidence);
  const cleanReason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 160);

  if (master) {
    if (!ai) {
      return {
        status: 'UNCHECKED',
        currentHsn: master,
        sheetHsn: sheet || null,
        suggestedHsn: null,
        gstRate: gst,
        confidence: conf,
        reason: cleanReason || null,
        source: model ? 'GROQ_AI' : null,
        cached: Boolean(fromCache),
      };
    }
    const matched = hsnCodesMatch(master, ai);
    return {
      status: matched ? 'VERIFIED' : 'MISMATCH',
      currentHsn: master,
      sheetHsn: sheet || null,
      suggestedHsn: ai,
      gstRate: gst,
      confidence: conf,
      reason: cleanReason || (matched ? `Matches GST heading ${master.slice(0, 4)}` : `Master ${master} differs from AI suggestion ${ai}`),
      source: 'GROQ_AI',
      cached: Boolean(fromCache),
    };
  }

  if (ai) {
    const sheetMismatch = Boolean(sheet && !hsnCodesMatch(sheet, ai));
    return {
      status: 'SUGGESTED',
      currentHsn: null,
      sheetHsn: sheet || null,
      suggestedHsn: ai,
      sheetMismatch,
      gstRate: gst,
      confidence: conf,
      reason: cleanReason || `Suggested GST HSN ${ai}`,
      source: 'GROQ_AI',
      cached: Boolean(fromCache),
    };
  }

  if (sheet) {
    return {
      status: 'SHEET',
      currentHsn: null,
      sheetHsn: sheet,
      suggestedHsn: sheet,
      gstRate: gst,
      confidence: 'MEDIUM',
      reason: 'Read from workbook HSN column',
      source: 'WORKBOOK',
      cached: false,
    };
  }

  return {
    status: 'UNCHECKED',
    currentHsn: null,
    sheetHsn: null,
    suggestedHsn: null,
    gstRate: null,
    confidence: 'LOW',
    reason: null,
    source: null,
    cached: false,
  };
}

const HSN_SYSTEM_PROMPT = [
  'You are an Indian GST tariff (HSN/SAC) classification specialist for an electrical switchgear, control panel, and industrial manufacturing ERP (NEMR).',
  'For each item in the input array, determine the most accurate standard 4, 6, or 8 digit Indian GST HSN code (or 6-digit SAC code for pure services) and standard Indian GST rate (0, 5, 12, 18, or 28).',
  'Rules:',
  '1. Return ONLY real Indian GST HSN/SAC digits (4 to 8 digits, numbers only, no spaces or punctuation).',
  '2. Prefer 6 or 8 digit HSN codes when standard (e.g. 853620 for ACB/MCCB/MCB circuit breakers, 853649 for relays, 853650 for switches/rotary handles, 853690 for terminals/lugs/spreaders, 850431/850421 for transformers, 854449/854460 for insulated cables, 903031/902830 for electrical meters, 853710 for control panels/enclosures, 853540/853630 for surge arresters/SPD, 740710 for copper busbars, 731815 for fasteners).',
  '3. If an item already has a currentHsn, verify it carefully against the item description — return the correct standard HSN in suggestedHsn (if currentHsn is accurate and standard, return the same code or its 6/8-digit refinement).',
  '4. Keep `reason` concise (under 100 characters), naming the HSN chapter/product category.',
  '5. Return valid JSON matching the exact schema with one entry per input `idx`.',
].join('\n');

const HSN_RESPONSE_SCHEMA = {
  name: 'hsn_verification_batch',
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            idx: { type: 'integer' },
            hsn: { type: 'string' },
            gstRate: { type: ['number', 'null'] },
            confidence: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
            reason: { type: 'string' },
          },
          required: ['idx', 'hsn'],
        },
      },
    },
    required: ['items'],
  },
};

async function runBatch(batch, { fetchImpl }) {
  const payload = batch.map((entry, idx) => ({
    idx,
    description: String(entry.description || '').slice(0, 240),
    ...(entry.catalogueMake ? { make: String(entry.catalogueMake).slice(0, 60) } : {}),
    ...(entry.catalogueNo ? { catalogueNo: String(entry.catalogueNo).slice(0, 60) } : {}),
    ...(entry.uom ? { uom: String(entry.uom).slice(0, 12) } : {}),
    ...(entry.currentHsn ? { currentHsn: entry.currentHsn } : {}),
    ...(entry.sheetHsn ? { sheetHsn: entry.sheetHsn } : {}),
  }));

  const res = await groqRespond({
    system: HSN_SYSTEM_PROMPT,
    input: { items: payload },
    jsonSchema: HSN_RESPONSE_SCHEMA,
    temperature: 0.1,
    maxTokens: 2800,
    fetchImpl,
  });

  const list = Array.isArray(res?.data?.items) ? res.data.items : [];
  const byIdx = new Map();
  for (const row of list) {
    const idx = Number(row?.idx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length) continue;
    const hsn = cleanHsn(row.hsn ?? row.suggestedHsn ?? row.hsnSac);
    if (!hsn) continue;
    byIdx.set(idx, {
      suggestedHsn: hsn,
      gstRate: normalizeGst(row.gstRate),
      confidence: normalizeConfidence(row.confidence),
      reason: String(row.reason || '').replace(/\s+/g, ' ').trim().slice(0, 140),
      model: res.model || null,
    });
  }
  return { byIdx, model: res.model || null };
}

/**
 * Batch-verify / suggest Indian GST HSN codes for comparison items using Groq AI.
 *
 * @param {Array<{key:string, description:string, catalogueNo?:string, catalogueMake?:string, uom?:string, currentHsn?:string, sheetHsn?:string}>} items
 * @param {{ fetchImpl?: Function, forceEnabled?: boolean, batchSize?: number, maxItems?: number }} [opts]
 * @returns {Promise<{ summary: object, results: Map<string, object> }>}
 */
export async function checkItemsHsn(
  items = [],
  { fetchImpl = globalThis.fetch, forceEnabled = false, batchSize = 25, maxItems = 100 } = {},
) {
  const results = new Map();
  const aiAvailable = forceEnabled || groqEnabled();

  if (!items.length) {
    return {
      results,
      summary: {
        enabled: aiAvailable,
        model: null,
        checked: 0,
        verified: 0,
        suggested: 0,
        mismatches: 0,
        unchecked: 0,
        cached: 0,
        error: null,
      },
    };
  }

  /* Deduplicate identical descriptions so repeated items only consume 1 AI lookup. */
  const uniqueByKey = new Map();
  for (const item of items) {
    const ck = normKey(item);
    if (!uniqueByKey.has(ck)) {
      uniqueByKey.set(ck, {
        cacheKey: ck,
        description: item.description,
        catalogueNo: item.catalogueNo,
        catalogueMake: item.catalogueMake,
        uom: item.uom,
        currentHsn: cleanHsn(item.currentHsn),
        sheetHsn: cleanHsn(item.sheetHsn),
      });
    }
  }

  const aiByCacheKey = new Map();
  const uncached = [];
  let cachedCount = 0;

  for (const entry of uniqueByKey.values()) {
    const hit = cacheGet(entry.cacheKey);
    if (hit) {
      aiByCacheKey.set(entry.cacheKey, { ...hit, fromCache: true });
      cachedCount += 1;
    } else if (aiAvailable) {
      uncached.push(entry);
    }
  }

  let modelUsed = null;
  let errorMsg = null;

  if (aiAvailable && uncached.length > 0) {
    const capped = uncached.slice(0, maxItems);
    const batches = [];
    for (let i = 0; i < capped.length; i += batchSize) {
      batches.push(capped.slice(i, i + batchSize));
    }

    /* Run up to 2 batches at a time to stay fast and friendly to Groq rate limits. */
    for (let i = 0; i < batches.length; i += 2) {
      const slice = batches.slice(i, i + 2);
      const settled = await Promise.allSettled(
        slice.map((batch) => runBatch(batch, { fetchImpl })),
      );
      settled.forEach((outcome, j) => {
        const batch = slice[j];
        if (outcome.status === 'fulfilled') {
          if (outcome.value.model) modelUsed = outcome.value.model;
          for (const [idx, rec] of outcome.value.byIdx.entries()) {
            const entry = batch[idx];
            cacheSet(entry.cacheKey, rec);
            aiByCacheKey.set(entry.cacheKey, { ...rec, fromCache: false });
          }
        } else {
          errorMsg = errorMsg || outcome.reason?.message || 'Groq AI HSN check temporarily unavailable.';
        }
      });
    }
  }

  let verified = 0;
  let suggested = 0;
  let mismatches = 0;
  let unchecked = 0;
  let checked = 0;

  for (const item of items) {
    const ck = normKey(item);
    const ai = aiByCacheKey.get(ck);
    if (!modelUsed && ai?.model) modelUsed = ai.model;
    const evaluated = evaluateHsnResult({
      currentHsn: item.currentHsn,
      sheetHsn: item.sheetHsn,
      suggestedHsn: ai?.suggestedHsn || '',
      gstRate: ai?.gstRate ?? null,
      confidence: ai?.confidence || 'MEDIUM',
      reason: ai?.reason || '',
      model: ai?.model || modelUsed,
      fromCache: Boolean(ai?.fromCache),
    });
    results.set(item.key, evaluated);
    if (evaluated.status === 'VERIFIED') { verified += 1; checked += 1; }
    else if (evaluated.status === 'MISMATCH') { mismatches += 1; checked += 1; }
    else if (evaluated.status === 'SUGGESTED') { suggested += 1; checked += 1; }
    else unchecked += 1;
  }

  return {
    results,
    summary: {
      enabled: aiAvailable,
      model: modelUsed,
      checked,
      verified,
      suggested,
      mismatches,
      unchecked,
      cached: cachedCount,
      error: errorMsg,
    },
  };
}

export default { cleanHsn, hsnCodesMatch, evaluateHsnResult, checkItemsHsn, clearHsnCache };
