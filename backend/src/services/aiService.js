import OpenAI from 'openai';
import { env, isOpenAIConfigured } from '../config/env.js';
import { logger } from '../config/logger.js';

const client = isOpenAIConfigured() ? new OpenAI({ apiKey: env.openai.apiKey }) : null;

if (!client) logger.warn('OPENAI_API_KEY not set — AI endpoints answer from local context in offline mode.');

export const aiEnabled = () => Boolean(client);

const SYSTEM = `You are the copilot inside Factory ERP, a manufacturing ERP.
Rules you must follow:
- Answer only from the ERP context supplied in the message. If the context does not contain the answer, say what is missing.
- Never invent document numbers, stock figures, dates or amounts.
- You never post, approve or change data. You describe and suggest; a human confirms.
- Label every assumption with "Assumption:".
- Be concise and use the plant's own vocabulary (work order, GRN, BOM, NCR).`;

/**
 * Thin wrapper over the Responses API. All calls run server-side; no key ever
 * reaches the browser. Falls back to a deterministic local summary when no key
 * is configured, so the product stays demoable offline.
 */
async function respond({ instructions = SYSTEM, input, temperature = 0.2, jsonSchema = null, offline }) {
  if (!client) return { offline: true, ...offline };

  const req = {
    model: env.openai.model,
    instructions,
    input,
    temperature
  };
  if (jsonSchema) {
    req.text = { format: { type: 'json_schema', name: jsonSchema.name, schema: jsonSchema.schema, strict: true } };
  }

  const res = await client.responses.create(req);
  const text = res.output_text ?? '';
  if (jsonSchema) {
    try { return { offline: false, data: JSON.parse(text), raw: text }; }
    catch { return { offline: false, data: null, raw: text, parseError: true }; }
  }
  return { offline: false, answer: text, usage: res.usage };
}

export async function askAssistant({ question, context, user }) {
  const input = [
    `User: ${user?.name || 'operator'} (${(user?.roleCodes || []).join(', ') || 'no role'})`,
    `Question: ${question}`,
    '--- ERP CONTEXT (JSON) ---',
    JSON.stringify(context, null, 2)
  ].join('\n');

  return respond({
    input,
    offline: {
      answer: buildOfflineAnswer(question, context),
      note: 'Offline mode: this answer is assembled directly from the ERP context, without a model call. Set OPENAI_API_KEY for natural-language reasoning.'
    }
  });
}

function buildOfflineAnswer(question, ctx) {
  const parts = [`Here is what the ERP context holds for: "${question}"`];
  for (const [key, value] of Object.entries(ctx || {})) {
    if (Array.isArray(value)) parts.push(`- ${key}: ${value.length} record(s)`);
    else if (value && typeof value === 'object') parts.push(`- ${key}: ${Object.entries(value).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    else parts.push(`- ${key}: ${value}`);
  }
  parts.push('Assumption: offline mode returns raw context counts rather than an interpreted answer.');
  return parts.join('\n');
}

const EXTRACTION_SCHEMA = {
  name: 'document_extraction',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['partyName', 'documentNumber', 'documentDate', 'gstin', 'lineItems', 'subTotal', 'taxTotal', 'grandTotal', 'paymentTerms', 'confidence'],
    properties: {
      partyName: { type: ['string', 'null'] },
      documentNumber: { type: ['string', 'null'] },
      documentDate: { type: ['string', 'null'] },
      gstin: { type: ['string', 'null'] },
      paymentTerms: { type: ['string', 'null'] },
      subTotal: { type: ['number', 'null'] },
      taxTotal: { type: ['number', 'null'] },
      grandTotal: { type: ['number', 'null'] },
      confidence: { type: 'number' },
      lineItems: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['description', 'quantity', 'rate', 'taxRate', 'amount'],
          properties: {
            description: { type: ['string', 'null'] },
            quantity: { type: ['number', 'null'] },
            rate: { type: ['number', 'null'] },
            taxRate: { type: ['number', 'null'] },
            amount: { type: ['number', 'null'] }
          }
        }
      }
    }
  }
};

/**
 * Extracts structured fields from bill/invoice text or OCR output.
 * The result is always a *proposal*: the caller must route it through human
 * confirmation before any document is created or posted.
 */
export async function extractDocument({ text, documentKind = 'vendor bill' }) {
  const result = await respond({
    instructions: `${SYSTEM}\nExtract fields from the supplied ${documentKind}. Use null when a field is not present. Never guess totals — recompute only if every component is visible.`,
    input: `--- RAW DOCUMENT TEXT ---\n${text}`,
    temperature: 0,
    jsonSchema: EXTRACTION_SCHEMA,
    offline: { data: heuristicExtract(text), note: 'Offline mode: fields found by regex heuristics. Review every value before confirming.' }
  });
  return { ...result, requiresHumanConfirmation: true };
}

/** Deterministic fallback so the review-and-confirm flow is testable without a key. */
function heuristicExtract(text = '') {
  const grab = (rx) => (text.match(rx) || [])[1]?.trim() || null;
  const num = (rx) => {
    const v = grab(rx);
    return v ? Number(v.replace(/[, ]/g, '')) : null;
  };
  return {
    partyName: grab(/(?:vendor|supplier|customer|billed by)\s*[:\-]\s*(.+)/i),
    documentNumber: grab(/(?:invoice|bill|document)\s*(?:no|number|#)\s*[:\-]?\s*([A-Za-z0-9\/\-]+)/i),
    documentDate: grab(/(?:date)\s*[:\-]?\s*([0-9]{1,4}[-\/][0-9]{1,2}[-\/][0-9]{1,4})/i),
    gstin: grab(/\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3})\b/),
    paymentTerms: grab(/(?:payment terms|terms)\s*[:\-]\s*(.+)/i),
    subTotal: num(/(?:sub\s*total|taxable value)\s*[:\-]?\s*([0-9,.]+)/i),
    taxTotal: num(/(?:tax|gst)\s*(?:total|amount)?\s*[:\-]?\s*([0-9,.]+)/i),
    grandTotal: num(/(?:grand\s*total|total amount|net payable)\s*[:\-]?\s*([0-9,.]+)/i),
    lineItems: [],
    confidence: 0.35
  };
}

export async function proposeBom({ productDescription, process, targetQty = 1, catalogue = [] }) {
  const schema = {
    name: 'bom_proposal',
    schema: {
      type: 'object', additionalProperties: false,
      required: ['components', 'operations', 'assumptions'],
      properties: {
        components: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            required: ['sku', 'name', 'quantity', 'uom', 'scrapPct', 'alternatives', 'rationale'],
            properties: {
              sku: { type: ['string', 'null'] }, name: { type: 'string' },
              quantity: { type: 'number' }, uom: { type: 'string' },
              scrapPct: { type: 'number' },
              alternatives: { type: 'array', items: { type: 'string' } },
              rationale: { type: 'string' }
            }
          }
        },
        operations: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            required: ['seq', 'name', 'workCenter', 'setupMinutes', 'runMinutesPerUnit'],
            properties: {
              seq: { type: 'number' }, name: { type: 'string' }, workCenter: { type: 'string' },
              setupMinutes: { type: 'number' }, runMinutesPerUnit: { type: 'number' }
            }
          }
        },
        assumptions: { type: 'array', items: { type: 'string' } }
      }
    }
  };

  const result = await respond({
    instructions: `${SYSTEM}\nPropose a DRAFT bill of materials. Prefer SKUs from the supplied catalogue; leave sku null when nothing matches. Engineering content is never auto-approved — list every assumption explicitly.`,
    input: `Product: ${productDescription}\nProcess notes: ${process || 'not supplied'}\nBOM quantity: ${targetQty}\nCatalogue: ${JSON.stringify(catalogue.slice(0, 200))}`,
    temperature: 0.3,
    jsonSchema: schema,
    offline: {
      data: { components: [], operations: [], assumptions: ['Offline mode: no BOM proposal generated. Set OPENAI_API_KEY to enable the BOM assistant.'] }
    }
  });
  return { ...result, status: 'DRAFT', requiresEngineeringApproval: true };
}

export async function analyseProductionRisk({ context }) {
  return respond({
    instructions: `${SYSTEM}\nYou are reviewing production risk. For each risk give: what is at risk, the evidence from context, severity (LOW/MEDIUM/HIGH), and the single next action. Rank by severity.`,
    input: JSON.stringify(context, null, 2),
    offline: { answer: offlineRisk(context) }
  });
}

function offlineRisk(ctx = {}) {
  const rows = [];
  if (ctx.shortages?.length) rows.push(`HIGH — material shortage on ${ctx.shortages.length} component(s). Next: raise a material request.`);
  if (ctx.pendingApprovals?.length) rows.push(`MEDIUM — ${ctx.pendingApprovals.length} approval(s) pending. Next: chase the current approver.`);
  if (ctx.overdueOperations?.length) rows.push(`HIGH — ${ctx.overdueOperations.length} operation(s) past planned end. Next: re-sequence or add a shift.`);
  if (ctx.machinesDown?.length) rows.push(`HIGH — ${ctx.machinesDown.length} machine(s) in breakdown. Next: check the open maintenance ticket.`);
  if (ctx.qcRejections?.length) rows.push(`MEDIUM — QC rejections recorded. Next: open an NCR if none exists.`);
  return rows.length ? rows.join('\n') : 'No risk signals in the supplied context.';
}

export async function comparePurchaseOptions({ context }) {
  return respond({
    instructions: `${SYSTEM}\nCompare supplier quotations. Score on landed price, lead time, past on-time delivery and reject rate. State the recommendation and what would change it.`,
    input: JSON.stringify(context, null, 2),
    offline: { answer: 'Offline mode: supplier comparison needs a model. The quotation table is in the context payload.' }
  });
}

export async function explainAccounts({ question, context }) {
  return respond({
    instructions: `${SYSTEM}\nExplain ledger movements plainly. Flag unusual expense patterns and list the reconciliation questions an accountant should ask. Never restate a balance the context does not contain.`,
    input: `Question: ${question}\n${JSON.stringify(context, null, 2)}`,
    offline: { answer: 'Offline mode: aging and ledger figures are in the context payload; set OPENAI_API_KEY for narrative analysis.' }
  });
}
