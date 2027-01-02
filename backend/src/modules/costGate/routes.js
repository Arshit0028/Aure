import { rateLimit } from 'express-rate-limit';
import { scanBill, reviewedBill } from '../../services/gateBill.js';
import express, { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import cost from '../../services/costAnalysis.js';
import gate from '../../services/gateDesk.js';
import mro from '../../services/mroReturns.js';

/**
 *   /api/cost-analysis/*   standard vs actual (costing.read | profit.read | accounts.read)
 *   /api/gate/*            the security desk (gate.read / gate.create / gate.update only)
 *   /api/mro/*             MRO returns and consumption (inventory)
 *   GET /api/dashboard/activity   everyone sees their own; admin / reports see all
 *   POST /api/purchase/grns/:id/post   (guard) a receipt line without a batch gets the GRN's number as its batch → FIFO by receipt
 */
export function installCostGate(app, { authenticate, requirePermission }) {
  const json = express.json({ limit: '64kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const fail = (tag) => (e, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = Number(e.status || e.statusCode) || (/^(CastError|BSONError)$/.test(e.name) ? 400 : 500);
    if (status >= 500 && !e.expose) console.error(`[${tag}]`, req.originalUrl, e);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || e.expose ? e.message : 'Something went wrong.', code: e.code || 'ERROR' } });
  };

  const c = Router();
  c.use(authenticate, requirePermission('costing.read', 'profit.read', 'accounts.read'));
  c.get('/purchase-variances', run(async (req, res) => send(res, await cost.purchaseVariances(req.query))));
  c.get('/boms/:id', run(async (req, res) => send(res, await cost.bomCost(req.params.id, { qty: Number(req.query.qty) || 1 }))));
  c.get('/work-orders', run(async (req, res) => send(res, await cost.workOrders(req.query))));
  c.get('/work-orders/:id', run(async (req, res) => send(res, await cost.workOrderCost(req.params.id))));
  c.get('/batch-trace', run(async (req, res) => send(res, await cost.batchTrace(req.query))));
  c.use(fail('cost'));
  app.use('/api/cost-analysis', c);

  const g = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });
  g.use(authenticate);
  const R = requirePermission('gate.read'); const C = requirePermission('gate.create'); const U = requirePermission('gate.update');
  g.get('/dashboard', R, run(async (req, res) => send(res, await gate.dashboard())));
  g.get('/inward', R, run(async (req, res) => send(res, await gate.inward(req.query))));
  g.get('/open-orders', R, run(async (req, res) => send(res, await gate.openOrders(req.query.search))));
  const billUpload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fields: 1, fileSize: 3 * 1024 * 1024, fieldSize: 65536 } });
  const scanLimit = rateLimit({ windowMs: 60000, limit: 12, keyGenerator: req => String(req.user._id),
    message: { error: { message: 'Too many scans. Wait a minute or enter the bill manually.' } } });
  g.post('/bill-preview', C, scanLimit, billUpload.single('file'), run(async (req, res) => {
    send(res, await scanBill(req.file));
  }));
  g.post('/inward-bill', C, billUpload.single('file'), run(async (req, res) => {
    const body = reviewedBill(req.body, req.file);
    send(res, await gate.vehicleIn({ body, actor: req.user, bill: req.file }), 201);
  }));
  g.post('/inward', C, json, run(async (req, res) => send(res, await gate.vehicleIn({ body: req.body, actor: req.user }), 201)));
  g.post('/inward/:id/out', U, json, run(async (req, res) => send(res, await gate.vehicleOut({ id: req.params.id, actor: req.user }))));
  g.post('/inward/:id/turn-away', U, json, run(async (req, res) => send(res, await gate.turnAway({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  g.get('/outward', R, run(async (req, res) => send(res, await gate.outward(req.query))));
  g.post('/outward/:id/exit', U, json, run(async (req, res) => send(res, await gate.passExit({ id: req.params.id, body: req.body, actor: req.user }))));
  g.post('/outward/:id/return-in', U, json, run(async (req, res) => send(res, await gate.passReturnIn({ id: req.params.id, body: req.body, actor: req.user }))));
  g.get('/documents/:type/:id', R, run(async (req, res) => send(res, await gate.documents({ entityType: req.params.type, id: req.params.id }))));
  g.post('/documents/:type/:id', C, upload.single('file'), run(async (req, res) => send(res, await gate.addDocument({ entityType: req.params.type, id: req.params.id, file: req.file, actor: req.user }), 201)));
  g.get('/document/:docId', R, run(async (req, res) => { const d = await gate.document(req.params.docId); res.setHeader('Content-Type', d.mime); res.setHeader('Cache-Control', 'private, no-store'); res.send(Buffer.from(d.data.buffer || d.data)); }));
  g.use(fail('gate'));
  app.use('/api/gate', g);

  const m = Router();
  m.use(authenticate);
  m.post('/:id/return', requirePermission('inventory.create'), json, run(async (req, res) => send(res, await mro.returnMro({ id: req.params.id, body: req.body, actor: req.user }))));
  m.get('/consumption', requirePermission('inventory.read', 'maintenance.read'), run(async (req, res) => send(res, await mro.consumption(req.query))));
  m.use(fail('mro'));
  app.use('/api/mro', m);

  /* Recent activity for everyone: their own actions; administrators and report readers see all. */
  app.get('/api/dashboard/activity', authenticate, run(async (req, res) => {
    const all = req.user?.permissionSet?.has?.('admin.read') || req.user?.permissionSet?.has?.('reports.read');
    const rows = await mongoose.models.AuditEvent.find(all ? {} : { actor: req.user._id }).sort({ createdAt: -1 }).limit(Math.min(50, Number(req.query.limit) || 20)).populate('actor', 'name').lean();
    req.authz = req.authz || { decided: true };
    send(res, rows);
  }), fail('activity'));

  /* FIFO needs batches: a receipt line with none takes its GRN number as batch, before the GRN posts. */
  /* Guarded like the GRN post it stands in front of: it writes batch numbers onto the receipt, and
     ran for anyone logged in before the real route refused them (round 99). */
  app.post('/api/purchase/grns/:id/post', authenticate, requirePermission('inventory.post'), run(async (req, res, next) => {
    if (process.env.AUTO_BATCH_ON_RECEIPT === 'false' || !mongoose.isValidObjectId(String(req.params.id))) return next();
    const grn = await mongoose.models.Grn.findById(req.params.id).select('number status lines').lean();
    if (!grn || grn.status === 'POSTED') return next();
    const seen = new Map();
    const $set = {};
    (grn.lines || []).forEach((l, i) => {
      if (l.batchNo) return;
      const n = (seen.get(String(l.item)) || 0) + 1; seen.set(String(l.item), n);
      $set[`lines.${i}.batchNo`] = n > 1 ? `${grn.number}-${n}` : grn.number;
    });
    if (Object.keys($set).length) await mongoose.models.Grn.collection.updateOne({ _id: grn._id, status: { $ne: 'POSTED' } }, { $set });
    next();
  }), fail('grn-batch'));
}
export default installCostGate;
