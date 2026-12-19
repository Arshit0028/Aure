import mongoose from 'mongoose';
import { deriveOrder } from './derive.js';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import life from './lifecycle.js';
import { notFound } from '../../utils/errors.js';
import { journeyOf } from './journey.js';

/**
 * One order's detailed steps (O2C-101 … 707) with its lifecycle record and the documents on the
 * sales order — what a department screen reads before it acts, and what an action returns.
 */
export async function tracker(soId, { context } = {}) {
  const out = await deriveOrder(soId, context);
  if (!out) throw notFound('Sales order not found.');
  const lc = await OrderLifecycle.findOne({ salesOrder: soId }).lean();
  const customer = out.order.customer ? await mongoose.model('Customer').findById(out.order.customer).select('name code').lean() : null;
  /* The order's PO and technical documents with their customer approval — what Design works from. */
  const documents = (await life.orderDocuments(soId).catch(() => [])).map((d) => ({
    _id: d._id, docType: d.docType, title: d.title, version: d.version || 1, reference: d.reference || null,
    file: { name: d.file?.name || 'document', mimeType: d.file?.mimeType || '', previewable: /^(application\/pdf|image\/)/.test(d.file?.mimeType || '') },
    url: `/api/business-documents/SalesOrder/${soId}/${d._id}/file`,
    approval: d.approval?.status ? { status: d.approval.status, remark: d.approval.remark || '', at: d.approval.at || null, byName: d.approval.byName || '' } : null,
  }));
  return { ...out, journey: journeyOf(out), order: { ...out.order, customer: customer || out.order.customer }, lifecycle: lc, documents };
}

export default { tracker };
