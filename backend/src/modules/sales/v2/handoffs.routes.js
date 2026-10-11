import { Router } from 'express';
import { Handoff } from '../../../models/salesCrm.js';
import { acknowledgeHandoff, progressHandoff } from '../../../services/handoffService.js';
import { can, load, asyncRoute, buildQuery, paginate, inTransaction, ok, badRequest } from './guards.js';

/**
 * The production and store desks work from this list, not from the sales order screen —
 * they need "what has been handed to me and what is its state", nothing else.
 */

const router = Router();

router.get('/', can('sales.production.view', 'sales.store.view'), asyncRoute(async (req, res) => {
  const spec = buildQuery(req, {
    searchable: ['number', 'salesOrderNumber', 'notes'],
    allowed: ['target', 'status', 'priority', 'customer', 'lead', 'salesOrder', 'warehouse'],
    scopeField: null,
    defaultSort: 'requiredBy'
  });
  delete spec.query.deletedAt;
  if (req.query.open === 'true') spec.query.status = { $in: ['PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS'] };

  const result = await paginate(Handoff, spec, [
    { path: 'customer', select: 'name code' },
    { path: 'salesOrder', select: 'number status deliveryDate' },
    { path: 'lines.item', select: 'sku name' }
  ]);
  ok(res, result.data, result.meta);
}));

router.get('/:id', can('sales.production.view', 'sales.store.view'), load('Handoff', {
  scopeField: null,
  populate: [
    { path: 'salesOrder', select: 'number status grandTotal deliveryDate customerPoNumber' },
    { path: 'customer', select: 'name code' },
    { path: 'lead', select: 'number companyName' },
    { path: 'lines.item', select: 'sku name uom' },
    { path: 'acknowledgedBy', select: 'name' }
  ]
}), asyncRoute(async (req, res) => ok(res, req.doc)));

router.post('/:id/acknowledge', can('sales.production.handoff', 'sales.store.handoff'), load('Handoff', { scopeField: null }), asyncRoute(async (req, res) => {
  const doc = await inTransaction((session) => acknowledgeHandoff({ handoff: req.doc, actor: req.user, notes: req.body?.notes, session }));
  ok(res, doc);
}));

router.post('/:id/progress', can('sales.production.handoff', 'sales.store.handoff'), load('Handoff', { scopeField: null }), asyncRoute(async (req, res) => {
  const { status, notes, lineUpdates } = req.body;
  if (!status) throw badRequest('Pick the new status.');
  const doc = await inTransaction((session) => progressHandoff({
    handoff: req.doc, status, notes, lineUpdates, actor: req.user, session
  }));
  ok(res, doc);
}));

export default router;
