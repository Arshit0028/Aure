import mongoose from 'mongoose';
import { conflict, notFound } from '../utils/errors.js';
import { awaitingHandover } from '../services/o2c/productionAccess.js';

export async function isWaiting(wo) {
  if (!wo.salesOrder) return false;
  const lifecycle = await mongoose.model('OrderLifecycle').findOne({ salesOrder: wo.salesOrder })
    .select('enforced productionHandover.at').lean();
  return awaitingHandover(wo, lifecycle);
}

export async function checkWrite(req) {
  const permissions = req.user.permissionSet;
  // Engineering and Store still work through their own permission-checked routes.
  if (/^\/api\/(workflow|bom-engineering)\//i.test(req.baseUrl)) {
    if (permissions.has('design.update') || permissions.has('design.approve')) return;
    if (permissions.has('inventory.update') && /\/(material-check|requisition|source-warehouse)\/?$/i.test(req.path)) return;
  }
  const id = req.params.woId || req.body?.workOrder;
  let wo = { salesOrder: req.params.soId || req.body?.salesOrder };
  if (mongoose.isObjectIdOrHexString(id)) {
    wo = await mongoose.model('WorkOrder').findById(id).select('salesOrder status productionStage').lean();
    if (!wo) throw notFound('Work order not found.');
  }
  if (mongoose.isObjectIdOrHexString(wo.salesOrder) && await isWaiting(wo)) {
    throw conflict('This order is view-only until Design hands it over to Production.');
  }
}
