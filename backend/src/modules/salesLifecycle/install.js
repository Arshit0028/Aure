import mongoose from 'mongoose';
import { reconcileLater, salesOrderOfWorkOrder } from '../../services/salesOrderLifecycle.js';

/**
 * Keeps every sales order's derived state current.
 *
 * One listener per place a fact about an order changes. Each is pass-through
 * middleware: it calls next() immediately, and once the response has gone out
 * successfully it schedules a reconcile of the affected order. It never
 * changes, delays or fails the request it rides on, and no existing handler
 * had to be edited to emit an event.
 *
 * Mount EARLY in app.js — before sales v2 and before apiRouter — so the
 * listeners are attached before the handlers that finish the response.
 */

const ID = (v) => (v && mongoose.isValidObjectId(String(v)) ? String(v) : null);

const onSuccess = (resolveOrder, trigger) => (req, res, next) => {
  if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') return next();
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    Promise.resolve(resolveOrder(req))
      .then((soId) => { if (ID(soId)) reconcileLater(soId, { actor: req.user, trigger: typeof trigger === 'function' ? trigger(req) : trigger }); })
      .catch(() => {});
  });
  return next();
};

const actionOf = (req) => String(req.path || '').split('/').filter(Boolean)[0] || 'update';

export function installSalesLifecycle(app) {
  /* Work order moves: start, complete, to quality, QC approval, to accounts, close … */
  app.use('/api/production/work-orders/:id', onSuccess(
    (req) => salesOrderOfWorkOrder(req.params.id),
    (req) => `work order ${actionOf(req)}`,
  ));

  /* Output posted against a work order. */
  app.use('/api/production/entries/:id', onSuccess(async (req) => {
    const PE = mongoose.models.ProductionEntry;
    const pe = PE && ID(req.params.id)
      ? await PE.findById(req.params.id).select('workOrder').setOptions({ skipPlantScope: true }).lean()
      : null;
    return pe ? salesOrderOfWorkOrder(pe.workOrder) : null;
  }, 'production posted'));

  /* Work orders opened from an order line (BOM upload / commit). */
  app.use('/api/workflow/orders/:orderId', onSuccess((req) => req.params.orderId, 'work order opened'));

  /* Sales actions on the order itself: confirm, handoff, dispatch decision, amendments. */
  app.use('/api/sales/orders/:id', onSuccess((req) => req.params.id, (req) => `order ${actionOf(req)}`));

  /* Invoices — from the order and from its work orders. */
  app.use('/api/sales/invoices/orders/:soId', onSuccess((req) => req.params.soId, 'invoice posted'));
  app.use('/api/billing/work-orders/:id', onSuccess(
    (req) => salesOrderOfWorkOrder(req.params.id),
    (req) => `work order ${actionOf(req)}`,
  ));

  /* FG release from the store screen and the billing panel. */
  app.use('/api/inventory/finished-goods', onSuccess((req) => salesOrderOfWorkOrder(req.body?.workOrder), 'released to FG'));

  return app;
}

export default installSalesLifecycle;
