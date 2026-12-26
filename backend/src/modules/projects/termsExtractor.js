import { digest } from './policy.js';

/**
 * Separates and categorizes Terms & Conditions (T&C) clauses from tender, award,
 * LOA, PO, and annexure PDFs without mixing them into priced BOQ line items.
 *
 * Works deterministically on both Groq Vision text and local PDF/OCR text so every
 * PDF's commercial & technical clauses are immediately filterable by document and topic.
 */

export const TC_CATEGORIES = [
  { key: 'PAYMENT', label: 'Payment Terms' },
  { key: 'DELIVERY', label: 'Delivery & Completion' },
  { key: 'BG_SECURITY', label: 'BG, PBG & Security' },
  { key: 'LD_PENALTY', label: 'LD & Penalties' },
  { key: 'TAXES_GST', label: 'Taxes, GST & Price Basis' },
  { key: 'WARRANTY_DLP', label: 'Warranty & DLP' },
  { key: 'INSPECTION_QC', label: 'Inspection & Testing' },
  { key: 'SCOPE_RESPONSIBILITY', label: 'Scope, Free Issue & Safety' },
  { key: 'GENERAL', label: 'General Conditions' },
];

export const TC_CATEGORY_KEYS = TC_CATEGORIES.map(c => c.key);

const CATEGORY_RULES = [
  {
    key: 'PAYMENT',
    heading: /\b(?:payment\s+terms?|terms?\s+of\s+payment|billing|ra\s+bill|running\s+account|invoic(?:e|ing)|retention|mobilization\s+advance|advance\s+payment|release\s+of\s+payment|paying\s+authority)\b/i,
    body: /\b(?:payment\s+(?:shall|will|terms?)|%\s*(?:against|on|upon|within|advance|after)|running\s+(?:account|bill)|ra\s+bill|retention\s+money|within\s+\d+\s+days?\s+(?:of|from)\s+(?:receipt|submission|invoice|bill))\b/i,
  },
  {
    key: 'BG_SECURITY',
    heading: /\b(?:bank\s+guarantee|performance\s+(?:bank\s+)?guarantee|security\s+deposit|contract\s+performance|pbg|cpg|abg|emd|earnest\s+money|indemnity\s+bond)\b/i,
    body: /\b(?:bank\s+guarantee|performance\s+guarantee|security\s+deposit|\bpbg\b|\bcpg\b|\bemd\b|contract\s+performance\s+guarantee)\b/i,
  },
  {
    key: 'LD_PENALTY',
    heading: /\b(?:liquidated\s+damages?|penalty|penalties|delay\s+deduction|risk\s*(?:&|and)\s*cost|default|forfeiture|compensation\s+for\s+delay)\b/i,
    body: /\b(?:liquidated\s+damages?|\bl\.?d\.?\s*(?:@|at|shall|will|clause)|penalty\s+(?:shall|will|@|at|of)|0\.5\s*%\s*per\s*week|risk\s+and\s+cost)\b/i,
  },
  {
    key: 'DELIVERY',
    heading: /\b(?:delivery|completion\s+(?:period|schedule|date|time)|time\s+(?:of|for)\s+completion|schedule\s+of\s+(?:work|supply|delivery)|mobilization|dispatch\s+schedule|time\s+extension|consignee)\b/i,
    body: /\b(?:completion\s+(?:period|time|schedule|date)|completed\s+within\s+\d+|delivery\s+(?:period|schedule|within)|time\s+is\s+(?:the\s+)?essence|dispatch(?:ed)?\s+to\s+site)\b/i,
  },
  {
    key: 'TAXES_GST',
    heading: /\b(?:taxes?\s*(?:&|and)?\s*duties?|gst|goods\s+and\s+services?\s+tax|price\s+(?:basis|variation|escalation|firm)|firm\s+price|tds|statutory\s+(?:levies|taxes|variation)|freight\s*(?:&|and)\s*insurance)\b/i,
    body: /\b(?:gst\s+(?:extra|inclusive|included|shall|will|@|at)|prices?\s+(?:are|shall\s+remain)\s+firm|price\s+variation|inclusive\s+of\s+(?:all\s+)?(?:taxes|gst|freight)|tds\s+shall\s+be\s+deducted|statutory\s+variation)\b/i,
  },
  {
    key: 'WARRANTY_DLP',
    heading: /\b(?:warranty|guarantee\s+period|defect\s+liability|dlp|maintenance\s+period|workmanship|performance\s+warranty|rectification\s+of\s+defects?)\b/i,
    body: /\b(?:defect\s+liability\s+period|\bdlp\b|warranty\s+(?:period|for|of)|guaranteed?\s+(?:for|against)\s+(?:a\s+period|defects?)|replace\s+free\s+of\s+cost)\b/i,
  },
  {
    key: 'INSPECTION_QC',
    heading: /\b(?:inspection|testing\s*(?:&|and)?\s*commissioning|quality\s+(?:assurance|control|plan)|gtp|guaranteed\s+technical|factory\s+acceptance|fat|sat|dispatch\s+clearance|di\b|material\s+test|type\s+test|routine\s+test)\b/i,
    body: /\b(?:pre-?dispatch\s+inspection|inspection\s+(?:call|shall|will|by)|type\s+test|routine\s+test|quality\s+(?:plan|assurance)|commissioning\s+(?:test|shall)|guaranteed\s+technical\s+particulars|\bgtp\b)\b/i,
  },
  {
    key: 'SCOPE_RESPONSIBILITY',
    heading: /\b(?:scope\s+of\s+(?:work|supply|contract)|free\s+(?:issue|supply)|insurance|safety|esic|epf|pf\b|labour\s+(?:license|laws|compliance)|statutory\s+compliance|sub-?contracting|site\s+(?:facilities|clearance|handover)|right\s+of\s+way)\b/i,
    body: /\b(?:free\s+issue\s+material|transit\s+insurance|workmen\s+compensation|safety\s+(?:norms|rules|measures)|statutory\s+(?:compliance|obligations)|labour\s+(?:laws|licence|license)|sub-?contract(?:ing|or))\b/i,
  },
  {
    key: 'GENERAL',
    heading: /\b(?:terms?\s*(?:&|and)\s*conditions?|general\s+conditions?|special\s+conditions?|commercial\s+terms?|arbitration|jurisdiction|force\s+majeure|termination|cancellation|dispute\s+resolution|governing\s+law|contract\s+agreement|notices?|validity|acceptance\s+of\s+(?:loa|award|order))\b/i,
    body: /\b(?:arbitration|jurisdiction\s+of\s+courts?|force\s+majeure|terminat(?:e|ion)\s+of\s+(?:the\s+)?contract|dispute\s+resolution|subject\s+to\s+the\s+terms|governed\s+by\s+indian\s+law|all\s+other\s+terms\s+and\s+conditions)\b/i,
  },
];

const BOQ_NUMERIC_LINE = /^(?:\d{1,4}(?:\.\d+|[a-z]|\([a-z0-9]+\))?\s+)?.*?\b(?:NOS|PCS|SET|SETS|LOT|JOB|MTR|KM|SQM|CUM|KG|MT|TON|LTR|HR|DAY|KVA|KW)\b.*\d[\d,]*(?:\.\d{1,3})?\s+\d[\d,]*(?:\.\d{1,3})?/i;
const SUMMARY_ROW_LINE = /^(?:sub\s*total|grand\s*total|total\s+basic|taxable\s+value|cgst|sgst|igst|page\s+\d+\s+of\s+\d+|s\.?\s*no\.?\s+description|sr\.?\s*no\.?\s+item)/i;
const CLAUSE_START = /^(?:(?:clause|article|section|para|point)\s*)?(\d{1,2}(?:\.\d{1,2}){0,2}|[a-z]\)|[ivxl]+\.)\s*[).:-]?\s+(.+)$/i;

function classifyClause(title, text) {
  const h = String(title || '');
  const b = String(text || '');
  for (const rule of CATEGORY_RULES) {
    if (rule.heading.test(h)) return rule.key;
  }
  for (const rule of CATEGORY_RULES) {
    if (rule.heading.test(b) || rule.body.test(b)) return rule.key;
  }
  return null;
}

function splitHeadingAndBody(line) {
  const clean = String(line || '').replace(/\s+/g, ' ').trim();
  const colonIdx = clean.search(/\s*[:–—-]\s+/);
  if (colonIdx > 2 && colonIdx <= 68) {
    const left = clean.slice(0, colonIdx).trim();
    const right = clean.slice(colonIdx).replace(/^\s*[:–—-]\s+/, '').trim();
    if (left.length >= 3 && !/\d{4,}/.test(left)) {
      return { heading: left, body: right || clean };
    }
  }
  return { heading: '', body: clean };
}

function isLikelyTcPage(rawText, hasBoqRows) {
  const text = String(rawText || '');
  if (!text || text.length < 40) return false;
  let hits = 0;
  for (const rule of CATEGORY_RULES) {
    if (rule.heading.test(text) || rule.body.test(text)) hits += 1;
  }
  if (!hasBoqRows && hits >= 1) return true;
  if (hasBoqRows && hits >= 2 && /\b(?:terms?\s*(?:&|and)\s*conditions?|payment\s+terms?|liquidated\s+damages?|warranty|bank\s+guarantee|arbitration)\b/i.test(text)) {
    return true;
  }
  return false;
}

function extractClausesFromPage({ rawText, sourceId, sourceName, pageName, annexure, hasBoqRows }) {
  const text = String(rawText || '');
  if (!isLikelyTcPage(text, hasBoqRows)) return [];

  const rawLines = text
    .split(/\r?\n/)
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const clauses = [];
  let current = null;
  let inTcZone = !hasBoqRows;

  const flush = () => {
    if (!current) return;
    const body = current.lines.join(' ').replace(/\s+/g, ' ').trim();
    const cat = classifyClause(current.title, body);
    if (cat && body.length >= 18) {
      const title = (current.title || TC_CATEGORIES.find(c => c.key === cat)?.label || 'Term').slice(0, 120);
      clauses.push({
        category: cat,
        clauseNo: current.clauseNo.slice(0, 24),
        title,
        text: body.slice(0, 1200),
        sourceId,
        sourceName,
        page: pageName,
        annexure: annexure || '',
      });
    }
    current = null;
  };

  for (const line of rawLines) {
    if (line.length < 4 || SUMMARY_ROW_LINE.test(line)) continue;
    if (BOQ_NUMERIC_LINE.test(line)) {
      flush();
      continue;
    }

    if (/^(?:terms?\s*(?:&|and)\s*conditions?|general\s+terms?|commercial\s+terms?|special\s+conditions?|notes?\s*(?:&|and)?\s*conditions?)/i.test(line)) {
      flush();
      inTcZone = true;
      if (line.length > 45) {
        const { heading, body } = splitHeadingAndBody(line);
        current = { clauseNo: '', title: heading || 'Terms & Conditions', lines: [body] };
      }
      continue;
    }

    const cm = line.match(CLAUSE_START);
    if (cm) {
      const clauseNo = cm[1].replace(/[.):]+$/, '').trim();
      const rest = cm[2].trim();
      const { heading, body } = splitHeadingAndBody(rest);
      const isHeadingLike = Boolean(heading) || Boolean(classifyClause(rest, rest));
      if (inTcZone || isHeadingLike) {
        flush();
        inTcZone = true;
        current = {
          clauseNo,
          title: heading || (rest.length <= 70 ? rest : ''),
          lines: [body || rest],
        };
        continue;
      }
    }

    const { heading, body } = splitHeadingAndBody(line);
    const headingCat = heading ? classifyClause(heading, '') : null;
    if (headingCat) {
      flush();
      inTcZone = true;
      current = { clauseNo: '', title: heading, lines: [body] };
      continue;
    }

    // Standalone T&C section heading (e.g. "PAYMENT TERMS" or "LIQUIDATED DAMAGES")
    if (line.length <= 72 && classifyClause(line, '') && !/[.!?]$/.test(line)) {
      flush();
      inTcZone = true;
      current = { clauseNo: '', title: line, lines: [] };
      continue;
    }

    if (current) {
      if (current.lines.join(' ').length < 1100) {
        current.lines.push(line);
      }
    } else if (inTcZone && classifyClause('', line) && line.length >= 22) {
      current = { clauseNo: '', title: '', lines: [line] };
    }
  }
  flush();
  return clauses;
}

/**
 * Extracts, categorizes, and deduplicates Terms & Conditions across all inspected tender files.
 */
export function extractPackageTerms(parts = [], partAnnexId = new Map()) {
  const multi = parts.length > 1;
  const all = [];
  const seen = new Set();
  const tcPages = new Set();

  for (const [idx, part] of (parts || []).entries()) {
    const sourceId = 'S' + (idx + 1);
    const prefix = multi ? sourceId + ' / ' : '';
    const sourceName = String(part?.name || sourceId);
    const annexure = partAnnexId.has(idx) ? 'Annexure-' + partAnnexId.get(idx) : '';
    const sheets = part?.result?.sheets || [];
    const coverageByName = new Map((part?.result?.coverage || []).map(c => [c.name, c]));

    for (const sheet of sheets) {
      const cov = coverageByName.get(sheet.name);
      const hasBoqRows = Boolean(cov?.tableDetected && cov?.extracted > 0);
      const pageName = prefix + sheet.name;
      const rawText = sheet.rawText || (Array.isArray(sheet.rows) ? sheet.rows.map(r => r.map(c => String(c?.value ?? c ?? '')).join(' ')).join('\n') : '');
      const extracted = extractClausesFromPage({
        rawText,
        sourceId,
        sourceName,
        pageName,
        annexure,
        hasBoqRows,
      });
      if (extracted.length && !hasBoqRows) tcPages.add(pageName);

      for (const item of extracted) {
        const sig = digest([item.category, item.sourceId, item.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 220)]).slice(0, 16);
        if (seen.has(sig)) continue;
        seen.add(sig);
        all.push({ id: 'TC-' + sig.toUpperCase(), ...item });
        if (all.length >= 400) break;
      }
      if (all.length >= 400) break;
    }
  }

  const byCategory = {};
  const bySource = {};
  for (const item of all) {
    byCategory[item.category] = (byCategory[item.category] || 0) + 1;
    bySource[item.sourceId] = (bySource[item.sourceId] || 0) + 1;
  }

  return {
    terms: all,
    summary: {
      total: all.length,
      byCategory,
      bySource,
      tcPages: [...tcPages],
    },
  };
}

/** Sanitizes client-submitted T&C clauses before persisting on NationalProject. */
export function sanitizeTerms(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const validCat = new Set(TC_CATEGORY_KEYS);
  const out = [];
  const seen = new Set();
  for (const raw of list.slice(0, 400)) {
    if (!raw || typeof raw !== 'object') continue;
    const text = String(raw.text || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
    if (text.length < 5) continue;
    const category = validCat.has(String(raw.category || '').toUpperCase()) ? String(raw.category).toUpperCase() : 'GENERAL';
    const sourceId = String(raw.sourceId || '').trim().slice(0, 20);
    const sig = digest([category, sourceId, text.toLowerCase()]).slice(0, 16);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({
      id: String(raw.id || ('TC-' + sig.toUpperCase())).slice(0, 40),
      category,
      clauseNo: String(raw.clauseNo || '').trim().slice(0, 24),
      title: String(raw.title || '').trim().slice(0, 140),
      text,
      sourceId,
      sourceName: String(raw.sourceName || '').trim().slice(0, 200),
      page: String(raw.page || '').trim().slice(0, 120),
      annexure: String(raw.annexure || '').trim().slice(0, 40),
    });
  }
  return out;
}
