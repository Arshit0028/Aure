import express, { Router } from 'express';
import mongoose from 'mongoose';
import { transportFromPayload } from '../../services/salesInvoicing.js';
import { latestTransport } from '../../services/workOrderBilling.js';
import { recordAudit } from '../../services/audit.js';

/**
 * Transport details on a tax invoice after it is posted.
 *
 *   GET  /api/invoice-transport/:invoiceId
 *   POST /api/invoice-transport/:invoiceId   { lrNumber, lrDate, transporter, vehicleNumber, ewayBillNumber }
 *
 * The goods leave with the invoice; the transporter's LR often arrives later.
 * These fields are not money — nothing in the totals, tax or journal changes —
 * so they may be completed after posting, with an audit line. When dispatch
 * has recorded the LR for the order, dispatch is the source and this refuses:
 * one LR, one place to change it.
 */
const E = (status, message, code) => Object.assign(new Error(message), { status, expose: true, code });
const pick = (inv) => inv.soBilling ? 'soBilling' : inv.woBilling ? 'woBilling' : null;

export function createInvoiceTransportRouter({ authenticate, requirePermission }) {
  const r = Router();
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const load = async (id) => {
    if (!mongoose.isValidObjectId(id)) throw E(404, 'Invoice not found.', 'NOT_FOUND');
    const inv = await mongoose.models.SalesInvoice.findById(id).lean();
    if (!inv) throw E(404, 'Invoice not found.', 'NOT_FOUND');
    return inv;
  };
  r.use(authenticate);

  r.get('/:id', requirePermission('sales.read', 'dispatch.read'), run(async (req, res) => {
    const inv = await load(req.params.id);
    const b = inv[pick(inv)] || {};
    const fromDispatch = inv.salesOrder ? await latestTransport(inv.salesOrder).catch(() => ({})) : {};
    res.json({ data: { number: inv.number, status: inv.status, lrNumber: b.lrNumber || null, lrDate: b.lrDate || null, transporter: b.transporter || null, vehicleNumber: b.vehicleNumber || null, ewayBillNumber: b.ewayBillNumber || null, dispatchHasLr: Boolean(fromDispatch?.lrNumber), dispatch: fromDispatch?.lrNumber ? fromDispatch : null }, meta: null, error: null });
  }));

  r.post('/:id', requirePermission('sales.update', 'dispatch.update'), express.json({ limit: '16kb' }), run(async (req, res) => {
    const inv = await load(req.params.id);
    if (inv.status === 'CANCELLED') throw E(409, `${inv.number} is cancelled.`, 'CANCELLED');
    const key = pick(inv);
    if (!key) throw E(409, 'This invoice has no billing record to update.', 'NO_BILLING');
    const so = inv.salesOrder ? await mongoose.models.SalesOrder.findById(inv.salesOrder).select('date createdAt').lean() : {};
    const fromDispatch = inv.salesOrder ? await latestTransport(inv.salesOrder).catch(() => ({})) : {};
    if (fromDispatch?.lrNumber && String(req.body?.lrNumber || '').trim() && String(req.body.lrNumber).trim() !== fromDispatch.lrNumber) {
      throw E(409, `Dispatch recorded LR ${fromDispatch.lrNumber} for this order. Change it in dispatch, not on the invoice.`, 'DISPATCH_OWNS_LR');
    }
    const t = transportFromPayload(req.body || {}, so || {});
    const eway = String(req.body?.ewayBillNumber || '').replace(/\s+/g, '');
    if (eway && !/^\d{12}$/.test(eway)) throw E(400, 'An e-way bill number has 12 digits.', 'BAD_EWAY');
    const before = inv[key] || {};
    const $set = {
      [`${key}.lrNumber`]: t.lrNumber, [`${key}.lrDate`]: t.lrDate, [`${key}.transporter`]: t.transporter,
      [`${key}.vehicleNumber`]: t.vehicleNumber, [`${key}.ewayBillNumber`]: eway || null, [`${key}.transportUpdatedAt`]: new Date(),
    };
    await mongoose.models.SalesInvoice.collection.updateOne({ _id: inv._id }, { $set });
    await recordAudit({
      action: 'UPDATE', module: 'sales', entityType: 'SalesInvoice', entityId: inv._id, entityNumber: inv.number, actor: req.user,
      message: `Transport details: LR ${before.lrNumber || '—'} → ${t.lrNumber || '—'}, vehicle ${before.vehicleNumber || '—'} → ${t.vehicleNumber || '—'}${eway ? `, e-way bill ${eway}` : ''}`,
    }).catch(() => {});
    res.json({ data: { ok: true, ...t, ewayBillNumber: eway || null }, meta: null, error: null });
  }));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[invoice-transport]', err);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'Something went wrong.', code: err.code || 'ERROR' } });
  });
  return r;
}

export function installInvoiceTransport(app, { authenticate, requirePermission }) {
  app.use('/api/invoice-transport', createInvoiceTransportRouter({ authenticate, requirePermission }));
}
export default createInvoiceTransportRouter;
