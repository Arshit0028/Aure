import { Router } from 'express';
import dayjs from 'dayjs';
import {
  Item, StockBalance, SalesOrder, PurchaseOrder, WorkOrder, ApprovalRequest,
  SalesInvoice, VendorBill, Machine, Inspection, SupplierQuotation, VendorBill as Bill
} from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { aiLimiter } from '../../middleware/rateLimit.js';
import { upload } from '../../middleware/upload.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { badRequest } from '../../utils/errors.js';
import { runCopilot, extractDocument, proposeBom, analyseProductionRisk, comparePurchaseOptions, explainAccounts, aiEnabled, aiProvider } from '../../services/aiService.js';
import { recordAudit } from '../../services/audit.js';

const router = Router();
router.use(authenticate, aiLimiter);

/*
 * These routes all read `ai.read` alone now.
 *
 * They used to read `requirePermission('ai.read', 'purchase.create')` and
 * similar. The second key never decided anything: these guards are any-of, and
 * every desk role carries `ai.read` through the DESK fragment, so the first key
 * matched first, every time. Listing a second one described an intent the code
 * did not have — someone reading it would reasonably conclude that extraction
 * required a buyer's permission, and build on that. The endpoints propose and
 * extract; they write nothing. `ai.read` is the honest requirement.
 */
router.get('/status', requirePermission('ai.read'), asyncHandler(async (req, res) => ok(res, {
  enabled: aiEnabled(),
  mode: aiEnabled() ? 'live' : 'offline',
  ...aiProvider(),
  note: aiEnabled() ? null : 'Set GROQ_API_KEY (or ANTHROPIC_API_KEY) on the server to enable AI-backed database Copilot answers. Endpoints still respond using live ERP data.'
})));

import { currentPlantScope } from '../../tenancy/plantScope.js';
import { Plant } from '../../models/admin.js';
import { buildContext } from '../../services/copilotTools.js';

/**
 * Copilot over company data. The model answers by calling read-only tools
 * (services/copilotTools.js) under the caller's own permissions and plant
 * scope — it can show only what this user could open, and changes nothing.
 * Every question is audited with the look-ups it made.
 */
router.post('/ask', requirePermission('ai.read'), asyncHandler(async (req, res) => {
  const question = String(req.body?.question || '').trim();
  if (!question) throw badRequest('Ask a question first');
  if (question.length > 2000) throw badRequest('Keep the question under 2000 characters');
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-6) : [];
  const scope = await currentPlantScope();
  const plant = scope?.ids?.length === 1
    ? await Plant.findById(scope.ids[0]).select('code name').lean() : null;
  const result = await runCopilot({ question, user: req.user, history, format: req.body?.format, language: req.body?.language,
    workspace: plant ? { code: plant.code, name: plant.name } : null });
  if (!String(result.answer || '').trim()) {
    result.answer = 'I could not generate an answer. Please retry or ask about one record at a time.';
    result.incomplete = true;
  }
  await recordAudit({
    action: 'UPDATE', module: 'ai', entityType: 'AIQuery', actor: req.user, ip: req.ip, requestId: req.id,
    message: `${question.slice(0, 200)}${result.tools?.length ? ` · looked up: ${result.tools.map((t) => `${t.tool}(${Object.values(t.args || {}).join(', ').slice(0, 60)})`).join('; ')}` : ''}`,
  });
  ok(res, result, { mode: result.offline ? 'offline' : 'live', tools: result.tools || [] });
}));

/**
 * Extracts fields from a bill/invoice. The response is a proposal only —
 * nothing is written until a person confirms it via /purchase/bills/:id/confirm-extraction.
 */
router.post('/extract-document', requirePermission('ai.read'), upload.single('file'), asyncHandler(async (req, res) => {
  let text = req.body.text;
  if (!text && req.file) {
    if (req.file.mimetype.startsWith('text/')) text = req.file.buffer.toString('utf8');
    // TODO(integration): wire an OCR provider here for scanned PDFs and photos.
    else throw badRequest('Send extracted text in `text`, or upload a text/CSV file. OCR for scanned PDFs is not wired up yet.');
  }
  if (!text) throw badRequest('Supply document text to extract from');
  const result = await extractDocument({ text, documentKind: req.body.documentKind });
  ok(res, result, { requiresHumanConfirmation: true, mode: result.offline ? 'offline' : 'live' });
}));

router.post('/bom-proposal', requirePermission('ai.read'), asyncHandler(async (req, res) => {
  const { productDescription, process, targetQty } = req.body;
  if (!productDescription) throw badRequest('Describe the product to draft a BOM for');
  const catalogue = await Item.find({ isActive: true }).select('sku name type').limit(300).lean();
  const result = await proposeBom({ productDescription, process, targetQty, catalogue });
  ok(res, result, { note: 'Draft only — engineering must review and approve before this becomes a BOM.' });
}));

router.get('/production-risk', requirePermission('ai.read'), asyncHandler(async (req, res) => {
  const context = await buildContext(req.user, ['production', 'stock', 'approvals', 'machines', 'quality']);
  const shortages = [];
  const wos = await WorkOrder.find({ status: { $in: ['RELEASED', 'PARTIAL', 'IN_PROGRESS'] } }).populate('components.item', 'sku name').lean();
  for (const wo of wos) {
    for (const c of wo.components) {
      const bal = await StockBalance.aggregate([{ $match: { item: c.item._id || c.item } }, { $group: { _id: null, qty: { $sum: '$quantity' } } }]);
      const onHand = bal[0]?.qty || 0;
      const pending = (c.requiredQty || 0) - (c.issuedQty || 0);
      if (pending > onHand) shortages.push({ workOrder: wo.number, sku: c.item?.sku, pending, onHand });
    }
  }
  const result = await analyseProductionRisk({ context: { ...context, shortages } });
  ok(res, result, { shortages: shortages.length, mode: result.offline ? 'offline' : 'live' });
}));

router.post('/purchase-advice', requirePermission('ai.read'), asyncHandler(async (req, res) => {
  const { rfqId } = req.body;
  const quotes = await SupplierQuotation.find(rfqId ? { rfq: rfqId } : {})
    .populate('supplier', 'name rating onTimeDeliveryPct qualityRejectPct')
    .select('number supplier grandTotal leadTimeDays validUntil').limit(20).lean();
  const result = await comparePurchaseOptions({ context: { quotations: quotes } });
  ok(res, result, { quotations: quotes.length, mode: result.offline ? 'offline' : 'live' });
}));

router.post('/accounts-advice', requirePermission('ai.read'), asyncHandler(async (req, res) => {
  const context = await buildContext(req.user, ['accounts']);
  const result = await explainAccounts({ question: req.body.question || 'Summarise our receivable and payable position', context });
  ok(res, result, { mode: result.offline ? 'offline' : 'live' });
}));

export default router;
