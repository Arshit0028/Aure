import { groqEnabled, groqRespond, groqApiKey } from '../../services/groqAI.js';
import { extractPdfLocal, reviewImage } from '../projects/pdfLocal.js';
import { readFinanceDocumentBytes } from './vaultStorage.js';
import { sealFinanceSecret, parseDecimalToMinor, minorToDecimalString, currencyDecimals } from './cryptoAndDecimal.js';

/**
 * AI-Assisted Financial Document & Bank Guarantee Extraction.
 *
 * NON-NEGOTIABLE GUARDRAIL:
 * - Never silently assume or fabricate missing financial fields.
 * - Any value not explicitly present in the document MUST be returned as `null`
 *   and enumerated in `missingFields`.
 * - Every extracted result stays `UNVERIFIED_AI_DRAFT` (`isAuthoritative: false`)
 *   until an authorised human explicitly reviews and verifies it.
 */

const REQUIRED_BG_FIELDS = [
  'instrumentType',
  'guaranteeNumber',
  'issuingBank',
  'beneficiary',
  'amount',
  'currency',
  'issueDate',
  'expiryDate',
];

const OPTIONAL_BG_FIELDS = [
  'issuingBranch',
  'issuingBankIfsc',
  'effectiveDate',
  'claimExpiryDate',
  'renewalDueDate',
  'renewalRequirements',
  'contractualTerms',
  'obligationsSummary',
];

function parseDateIso(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? null : s;
  }
  // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
  const dmy = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(s);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    let year = Number(dmy[3]);
    if (year < 100) year += 2000;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const d = new Date(`${iso}T00:00:00Z`);
      if (!Number.isNaN(d.getTime()) && d.getUTCDate() === day) return iso;
    }
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime()) && parsed.getUTCFullYear() >= 2000 && parsed.getUTCFullYear() <= 2100) {
    return parsed.toISOString().slice(0, 10);
  }
  return null;
}

function normalizeInstrumentType(raw, fullText = '') {
  const s = `${raw || ''} ${fullText.slice(0, 1200)}`.toUpperCase();
  if (/\bABG\b|ADVANCE\s+PAYMENT\s+BANK\s+GUARANTEE|ADVANCE\s+BANK\s+GUARANTEE/.test(s)) return 'ABG';
  if (/\bPBG\b|PERFORMANCE\s+BANK\s+GUARANTEE|PERFORMANCE\s+SECURITY/.test(s)) return 'PBG';
  if (/\bEMD\b|EARNEST\s+MONEY/.test(s)) return 'EMD';
  if (/RETENTION\s+(MONEY\s+)?(BANK\s+)?GUARANTEE|RETENTION_BG/.test(s)) return 'RETENTION_BG';
  if (/LETTER\s+OF\s+CREDIT|\bL\.?C\.?\b/.test(s)) return 'LC';
  if (/INSURANCE\s+BOND|SURETY\s+BOND/.test(s)) return 'INSURANCE_BOND';
  if (/BANK\s+GUARANTEE|\bBG\b/.test(s)) return 'OTHER_BG';
  return null;
}

function normalizeAmount(raw, currency = 'INR') {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const decimals = currencyDecimals(currency || 'INR');
    const minor = parseDecimalToMinor(raw, decimals);
    if (minor === null || minor <= 0n) return null;
    return minorToDecimalString(minor, decimals);
  } catch {
    return null;
  }
}

/**
 * Pure deterministic fallback extractor for Indian & international Bank Guarantees.
 * Strictly returns `null` for any field not explicitly matched — NEVER invents values.
 */
export function extractGuaranteeDeterministic(text = '') {
  const src = String(text || '');
  const evidenceQuotes = {};
  const pick = (field, regex, group = 1) => {
    const m = regex.exec(src);
    if (!m || !m[group]) return null;
    evidenceQuotes[field] = m[0].replace(/\s+/g, ' ').trim().slice(0, 180);
    return m[group].replace(/\s+/g, ' ').trim();
  };

  const instrumentType = normalizeInstrumentType('', src);
  const guaranteeNumber = pick(
    'guaranteeNumber',
    /(?:bank\s+guarantee|guarantee|bg|abg|pbg)\s*(?:no\.?|number|#)\s*[:\-]?\s*([A-Z0-9][A-Z0-9/\-_.]{3,45})/i,
  );
  const issuingBank = pick(
    'issuingBank',
    /(?:issuing\s+bank|name\s+of\s+bank|bank\s+name)\s*[:\-]?\s*([A-Za-z0-9 &.,()\-]{3,120})/i,
  ) || pick(
    'issuingBank',
    /\b((?:State Bank of India|HDFC Bank|ICICI Bank|Axis Bank|Punjab National Bank|Bank of Baroda|Canara Bank|Union Bank of India|Kotak Mahindra Bank|IndusInd Bank|Yes Bank|IDBI Bank|Bank of India|Central Bank of India|Indian Bank|Federal Bank|HSBC|Standard Chartered|Citibank)[A-Za-z0-9 &.,\-]{0,50})/i,
  );
  const issuingBranch = pick(
    'issuingBranch',
    /(?:branch|issuing\s+branch)\s*[:\-]?\s*([A-Za-z0-9 ,.&()\-]{3,120})/i,
  );
  const issuingBankIfsc = pick('issuingBankIfsc', /\bIFSC\s*(?:code)?\s*[:\-]?\s*([A-Z]{4}0[A-Z0-9]{6})\b/i);
  const beneficiary = pick(
    'beneficiary',
    /(?:beneficiary|in\s+favour\s+of|in\s+favor\s+of)\s*[:\-]?\s*([A-Za-z0-9 &.,()\-]{3,150})/i,
  );
  const currencyMatch = /\b(INR|USD|EUR|GBP|AED|SGD|JPY)\b/.exec(src);
  const currency = currencyMatch ? currencyMatch[1].toUpperCase() : (/(?:Rs\.?|₹|Rupees)/i.test(src) ? 'INR' : null);

  const amountRaw = pick(
    'amount',
    /(?:guarantee\s+amount|bg\s+amount|amount|sum\s+not\s+exceeding|sum\s+of)\s*[:\-]?\s*(?:INR|Rs\.?|₹|USD|EUR|GBP|AED)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i,
  );
  const amount = normalizeAmount(amountRaw, currency || 'INR');

  const issueRaw = pick(
    'issueDate',
    /(?:date\s+of\s+issue|issue\s+date|issued\s+on|dated)\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i,
  );
  const effectiveRaw = pick(
    'effectiveDate',
    /(?:effective\s+date|valid\s+from|w\.?e\.?f\.?)\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i,
  );
  const expiryRaw = pick(
    'expiryDate',
    /(?:date\s+of\s+expiry|expiry\s+date|valid\s+(?:up\s*to|upto|till|until))\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i,
  );
  const claimRaw = pick(
    'claimExpiryDate',
    /(?:claim\s+(?:expiry\s+)?date|last\s+date\s+(?:of|for)\s+(?:lodging\s+)?claim|claim\s+period\s+(?:up\s*to|upto|till|until))\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i,
  );

  const fields = {
    instrumentType,
    guaranteeNumber,
    issuingBank,
    issuingBranch,
    issuingBankIfsc: issuingBankIfsc ? issuingBankIfsc.toUpperCase() : null,
    beneficiary,
    amount,
    currency,
    issueDate: parseDateIso(issueRaw),
    effectiveDate: parseDateIso(effectiveRaw),
    expiryDate: parseDateIso(expiryRaw),
    claimExpiryDate: parseDateIso(claimRaw),
    renewalDueDate: null,
    renewalRequirements: null,
    contractualTerms: null,
    obligationsSummary: null,
  };

  return finalizeExtractionResult({
    fields,
    evidenceQuotes,
    provider: 'deterministic',
    model: 'regex-bg-v1',
    confidence: 0.55,
    rawExcerpt: src.slice(0, 1200),
    warnings: src.trim().length < 40
      ? ['Document text layer was very sparse; please verify every field directly from the original scan.']
      : ['Extracted using deterministic parser (AI unavailable or offline). Mandatory human verification required.'],
  });
}

function finalizeExtractionResult({ fields = {}, evidenceQuotes = {}, provider, model, confidence = 0.7, rawExcerpt = '', warnings = [] }) {
  const clean = {};
  for (const k of [...REQUIRED_BG_FIELDS, ...OPTIONAL_BG_FIELDS]) {
    const v = fields[k];
    if (v === undefined || v === null || String(v).trim() === '' || /^(null|n\/a|unknown|none|not\s+found)$/i.test(String(v).trim())) {
      clean[k] = null;
    } else if (['issueDate', 'effectiveDate', 'expiryDate', 'claimExpiryDate', 'renewalDueDate'].includes(k)) {
      clean[k] = parseDateIso(String(v));
    } else if (k === 'amount') {
      clean[k] = normalizeAmount(v, fields.currency || 'INR');
    } else if (k === 'currency') {
      const c = String(v).trim().toUpperCase();
      clean[k] = /^[A-Z]{3}$/.test(c) ? c : null;
    } else if (k === 'instrumentType') {
      clean[k] = normalizeInstrumentType(String(v));
    } else if (k === 'issuingBankIfsc') {
      const ifsc = String(v).trim().toUpperCase();
      clean[k] = /^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc) ? ifsc : null;
    } else {
      clean[k] = String(v).trim().slice(0, 2000);
    }
  }

  const missingFields = REQUIRED_BG_FIELDS.filter((k) => clean[k] === null);
  const allWarnings = [...warnings];
  if (missingFields.length) {
    allWarnings.push(`Missing required fields not explicitly found in document: ${missingFields.join(', ')}. Never assumed — enter and verify manually.`);
  }
  if (clean.expiryDate && clean.claimExpiryDate && clean.claimExpiryDate < clean.expiryDate) {
    allWarnings.push('Claim expiry date appears earlier than guarantee expiry date — verify dates carefully.');
  }

  return {
    provider,
    model,
    confidence: Math.max(0, Math.min(1, Number(confidence) || 0.5)),
    fields: clean,
    evidenceQuotes: evidenceQuotes || {},
    missingFields,
    warnings: allWarnings,
    requiresHumanVerification: true,
    encryptedRawExcerpt: rawExcerpt ? sealFinanceSecret(rawExcerpt.slice(0, 2500)) : null,
  };
}

async function callGroqVision(imageBuffer, mimeType, apiKey) {
  const model = process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b';
  const dataUrl = `data:${mimeType};base64,${imageBuffer.toString('base64')}`;
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 1800,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Transcribe all visible text on this financial / Bank Guarantee document verbatim, preserving exact numbers, dates, bank name, branch, IFSC, beneficiary, BG number, expiry date, claim date, and clauses.',
            },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) return '';
  const data = await res.json().catch(() => ({}));
  return String(data?.choices?.[0]?.message?.content || '').trim();
}

/**
 * Extracts structured Bank Guarantee / financial obligation fields from a stored
 * `FinanceDocument` (PDF or image) with strict anti-hallucination guardrails.
 */
export async function extractFromFinanceDocument(financeDoc) {
  const { buffer, mimeType } = await readFinanceDocumentBytes(financeDoc, { verifyChecksum: true });
  let text = '';
  const notes = [];

  if (mimeType === 'application/pdf') {
    try {
      const local = await extractPdfLocal(buffer);
      text = String(local?.text || (local?.pages || []).map((p) => p.text || '').join('\n')).trim();
    } catch (e) {
      notes.push(`Local PDF text extraction note: ${e.message}`);
    }
    if (text.length < 80 && groqEnabled()) {
      try {
        const img = await reviewImage(buffer, 1);
        if (img?.length && img.length < 3_600_000) {
          const visionText = await callGroqVision(img, 'image/jpeg', groqApiKey());
          if (visionText) text = `${text}\n${visionText}`.trim();
        }
      } catch (e) {
        notes.push(`Vision OCR fallback skipped: ${e.message}`);
      }
    }
  } else if (/^image\/(png|jpeg|webp)$/i.test(mimeType) && groqEnabled() && buffer.length < 3_600_000) {
    try {
      text = await callGroqVision(buffer, mimeType, groqApiKey());
    } catch (e) {
      notes.push(`Image vision OCR skipped: ${e.message}`);
    }
  } else if (/text|csv|json/i.test(mimeType)) {
    text = buffer.toString('utf8');
  }

  if (!groqEnabled() || text.length < 20) {
    const det = extractGuaranteeDeterministic(text);
    return { ...det, warnings: [...notes, ...det.warnings] };
  }

  try {
    const system = [
      'You are an enterprise treasury & compliance extraction assistant for Bank Guarantees (ABG, PBG, EMD, Retention BG, LC) and financial instruments.',
      'STRICT RULES:',
      '1. Extract ONLY values explicitly written in the document text.',
      '2. NEVER guess, infer, calculate or invent any missing field. If a field is absent or illegible, return null.',
      '3. Dates MUST be formatted as YYYY-MM-DD or null.',
      '4. Amount MUST be an exact decimal string without currency symbols or commas (e.g. "2500000.00") or null.',
      '5. Provide short verbatim evidenceQuotes from the document for every non-null field.',
      'Return strict JSON with keys: fields, evidenceQuotes, confidence (0..1), warnings (string[]).',
    ].join('\n');

    const prompt = `Document title: ${financeDoc.title}\n\nDocument text:\n${text.slice(0, 18000)}\n\nExtract JSON for fields: ${[...REQUIRED_BG_FIELDS, ...OPTIONAL_BG_FIELDS].join(', ')}.`;
    const ai = await groqRespond({
      system,
      input: prompt,
      jsonSchema: true,
      temperature: 0,
      maxTokens: 1600,
    });
    const parsed = ai?.json || {};
    if (parsed && typeof parsed === 'object' && !parsed.parseError) {
      return finalizeExtractionResult({
        fields: parsed.fields || parsed,
        evidenceQuotes: parsed.evidenceQuotes || {},
        provider: 'groq',
        model: ai.model || 'groq',
        confidence: parsed.confidence ?? 0.82,
        rawExcerpt: text.slice(0, 2000),
        warnings: [...notes, ...(Array.isArray(parsed.warnings) ? parsed.warnings : [])],
      });
    }
  } catch (e) {
    notes.push(`Groq extraction fell back to deterministic parser: ${e.message}`);
  }

  const det = extractGuaranteeDeterministic(text);
  return { ...det, warnings: [...notes, ...det.warnings] };
}

export default { extractGuaranteeDeterministic, extractFromFinanceDocument };
