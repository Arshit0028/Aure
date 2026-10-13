import express, { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import svc from '../../services/woCosting.js';
import costActuals from '../../services/woCostActuals.js';

/**
 * Work-order cost — /api/wo-costing
 *
 *   GET  /work-orders?status=NOT_STARTED|OPEN|FINAL|ALL&search=   the desk's queue
 *   GET  /work-orders/:id                                         the sheet
 *   GET  /work-orders/:id/actuals                                 estimated vs actual (material / labour / overhead), variance, attachments, history
 *   PUT  /work-orders/:id/material-rates  { rates:[{item, rate, note}] }   purchase (or costing)
 *   PUT  /work-orders/:id/heads           { heads:[{key, basis, value, note}] }   costing
 *   POST /work-orders/:id/finalise        { note }                costing
 *   POST /work-orders/:id/reopen          { reason }              costing approver
 *
 * Production decides the material on the work order (its BOM); nothing here
 * changes quantities. Purchase states material rates; costing states every
 * other cost and finalises.
 */
const read = guard('costing.read', 'purchase.read', 'accounts.read', 'profit.read', { label: 'WO cost read' });
const rates = guard('purchase.update', 'costing.update', { label: 'WO material rates' });
const heads = guard('costing.update', { label: 'WO cost heads' });
const finalise = guard('costing.update', { label: 'WO cost finalise' });
const reopen = guard('costing.approve', { label: 'WO cost reopen' });

const router = Router();
const json = express.json({ limit: '256kb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data) => res.json({ data, meta: null, error: null });

router.use(authenticate);

router.get('/work-orders', read, run(async (req, res) => send(res, await svc.queue({ status: req.query.status, search: req.query.search, limit: req.query.limit }))));
router.get('/work-orders/:id/actuals', read, run(async (req, res) => send(res, await costActuals.actuals(req.params.id))));
router.get('/work-orders/:id', read, run(async (req, res) => send(res, await svc.view(req.params.id))));
router.put('/work-orders/:id/material-rates', rates, json, run(async (req, res) => send(res, await svc.setMaterialRates({ woId: req.params.id, rates: req.body?.rates, actor: req.user }))));
router.put('/work-orders/:id/heads', heads, json, run(async (req, res) => send(res, await svc.setHeads({ woId: req.params.id, heads: req.body?.heads, actor: req.user }))));
router.post('/work-orders/:id/finalise', finalise, json, run(async (req, res) => send(res, await svc.finalise({ woId: req.params.id, note: req.body?.note, actor: req.user }))));
router.post('/work-orders/:id/reopen', reopen, json, run(async (req, res) => send(res, await svc.reopen({ woId: req.params.id, reason: req.body?.reason, actor: req.user }))));

export default router;
