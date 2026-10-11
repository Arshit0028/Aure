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
import { askAssistant, extractDocument, proposeBom, analyseProductionRisk, comparePurchaseOptions, explainAccounts, aiEnabled } from '../../services/aiService.js';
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
  note: aiEnabled() ? null : 'Set OPENAI_API_KEY on the server to enable model-backed answers. Endpoints still respond using ERP context.'
})));

/**
 * Builds the ERP context the assistant is allowed to see.
 * Scoped by the caller's permissions — the model never receives data the user
 * could not read through the normal API.
 */
async function buildContext(user, topics = []) {
  const can = (p) => user.permissionSet.has(p);
  const ctx = { generatedAt: new Date().toISOString() };
  const want = (t) => !topics.length || topics.includes(t);

  if (can('inventory.read') && want('stock')) {
    const balances = await StockBalance.find({ quantity: { $gt: 0 } }).populate('item', 'sku name reorderLevel').populate('warehouse', 'code').limit(200).lean();
    ctx.stock = balances.map((b) => ({ sku: b.item?.sku, name: b.item?.name, warehouse: b.warehouse?.code, qty: b.quantity, reserved: b.reserved, reorderLevel: b.item?.reorderLevel }));
    ctx.lowStock = ctx.stock.filter((s) => s.reorderLevel > 0 && s.qty <= s.reorderLevel);
  }
  if (can('sales.read') && want('sales')) {
    ctx.openSalesOrders = await SalesOrder.find({ status: { $in: ['APPROVED', 'PARTIAL', 'PENDING_APPROVAL'] } })
      .populate('customer', 'name').select('number date promisedDate grandTotal status deliveryStatus').limit(100).lean();
  }
  if (can('purchase.read') && want('purchase')) {
    ctx.openPurchaseOrders = await PurchaseOrder.find({ status: { $in: ['APPROVED', 'PARTIAL', 'PENDING_APPROVAL'] } })
      .populate('supplier', 'name').select('number date expectedDate grandTotal status receiptStatus').limit(100).lean();
  }
  if (can('production.read') && want('production')) {
    ctx.workOrders = await WorkOrder.find({ status: { $in: ['RELEASED', 'PARTIAL', 'IN_PROGRESS', 'APPROVED'] } })
      .populate('item', 'sku name').select('number quantity producedQty scrapQty plannedEnd status priority').limit(100).lean();
    ctx.overdueOperations = ctx.workOrders.filter((w) => w.plannedEnd && dayjs(w.plannedEnd).isBefore(dayjs()) && w.producedQty < w.quantity);
  }
  if (can('approvals.read') && want('approvals')) {
    ctx.pendingApprovals = await ApprovalRequest.find({ status: 'PENDING' }).select('module entityType entityNumber currentStep createdAt amount').limit(100).lean();
  }
  if (can('accounts.read') && want('accounts')) {
    ctx.overdueReceivables = await SalesInvoice.find({ outstanding: { $gt: 0 }, dueDate: { $lt: new Date() } }).populate('customer', 'name').select('number dueDate outstanding').limit(100).lean();
    ctx.overduePayables = await VendorBill.find({ outstanding: { $gt: 0 }, dueDate: { $lt: new Date() } }).populate('supplier', 'name').select('number dueDate outstanding').limit(100).lean();
  }
  if (can('maintenance.read') && want('machines')) {
    ctx.machinesDown = await Machine.find({ status: { $in: ['BREAKDOWN', 'MAINTENANCE'] } }).select('code name status').lean();
  }
  if (can('quality.read') && want('quality')) {
    ctx.qcRejections = await Inspection.find({ verdict: { $in: ['FAIL', 'PARTIAL'] }, createdAt: { $gte: dayjs().subtract(30, 'day').toDate() } })
      .select('number stage verdict rejectedQty referenceNumber').limit(50).lean();
  }
  return ctx;
}

router.post('/ask', requirePermission('ai.read'), asyncHandler(async (req, res) => {
  const { question, topics } = req.body;
  if (!question) throw badRequest('Ask a question first');
  const context = await buildContext(req.user, topics || []);
  const result = await askAssistant({ question, context, user: req.user });
  await recordAudit({ action: 'UPDATE', module: 'ai', entityType: 'AIQuery', actor: req.user, message: question.slice(0, 200) });
  ok(res, result, { contextKeys: Object.keys(context), mode: result.offline ? 'offline' : 'live' });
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
