import { Router } from 'express';
import { crudRouter } from '../crudFactory.js';
import { Shipment, DeliveryChallan } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { Job } from '../../models/salesJobWorkflow.js';

const router = Router();

const DEFAULT_CHECKLIST = [
  'Packing complete and labelled',
  'Quantity verified against challan',
  'QC release attached',
  'Photos of loaded goods taken',
  'E-way bill generated',
  'Driver details recorded'
];

router.get('/shipments/:id/product-serials', authenticate, requirePermission('dispatch.read'), asyncHandler(async (req,res)=>ok(res,await (await import('../../services/productSerials.js')).shipmentSerials(req.params.id))));
router.post('/shipments/:id/product-serials', authenticate, requirePermission('dispatch.update'), asyncHandler(async (req,res)=>ok(res,await (await import('../../services/productSerials.js')).selectShipmentSerials({id:req.params.id,serialIds:req.body?.serialIds,actor:req.user}))));
router.use('/shipments', crudRouter({
  model: Shipment, module: 'dispatch', entityType: 'Shipment',
  searchable: ['number', 'vehicleNumber', 'lrNumber'], filters: ['customer', 'status'],
  populate: [{ path: 'customer', select: 'code name' }, { path: 'deliveryChallans', select: 'number status' }],
  numberField: 'number',
  beforeCreate: async (payload) => {
    if (payload.salesOrder || payload.lines?.length) throw conflict('Sales-order shipments are planned on the Dispatch desk, where quantities are checked against what is released.');
    if (!payload.checklist?.length) payload.checklist = DEFAULT_CHECKLIST.map((label) => ({ label, done: false }));
  },
  /* A sales-order shipment moves only through the Dispatch desk endpoints
     (plan → approve → post → deliver), which check quantities and issue stock. */
  beforeDelete: async (doc) => {
    if (doc.salesOrder || doc.lines?.length || ['POSTED', 'COMPLETED'].includes(doc.status) || doc.dispatchedAt) {
      throw conflict(`${doc.number} is a dispatch record${doc.dispatchedAt ? ' of goods that left' : ''} — cancel the plan on the Dispatch desk instead of deleting it.`);
    }
  },
  beforeUpdate: async (doc) => {
    if (doc.salesOrder || doc.lines?.length) throw conflict(`${doc.number} is a sales-order shipment — change it on the Dispatch desk.`);
  },
  extend: (r) => {
    r.post('/:id/dispatch', requirePermission('dispatch.update'), asyncHandler(async (req, res) => {
      const ship = await Shipment.findById(req.params.id);
      if (!ship) throw notFound('Shipment not found');
      if (ship.salesOrder || ship.lines?.length) throw conflict(`${ship.number} is a sales-order shipment — post it on the Dispatch desk, which issues the finished goods.`);
      if (ship.job) {
        const job = await Job.findById(ship.job);
        if (!job) throw notFound('Linked job not found');
        if (!['READY_FOR_DISPATCH', 'DISPATCHED'].includes(job.status)) throw conflict(`Job is ${job.status.toLowerCase().replace(/_/g, ' ')} — QC release is required before dispatch`);
      }
      const pending = (ship.checklist || []).filter((c) => !c.done).map((c) => c.label);
      if (pending.length && !req.body.overrideChecklist) {
        throw conflict('Complete the dispatch checklist first', { pending });
      }
      const challans = await DeliveryChallan.find({ _id: { $in: ship.deliveryChallans } }).lean();
      const unposted = challans.filter((d) => d.status !== 'POSTED').map((d) => d.number);
      if (unposted.length) throw conflict('Every challan must be posted before dispatch', { unposted });

      ship.dispatchedAt = new Date();
      ship.status = 'COMPLETED';
      await ship.save();
      if (ship.job) await Job.updateOne({ _id: ship.job }, { $set: { status: 'DISPATCHED', dispatchCompletedAt: new Date() }, $addToSet: { shipments: ship._id } });
      await recordAudit({ action: 'POST', module: 'dispatch', entityType: 'Shipment', entityId: ship._id, entityNumber: ship.number, actor: req.user, message: `Dispatched on ${ship.vehicleNumber || 'unspecified vehicle'}` });
      ok(res, ship);
    }));

    r.post('/:id/acknowledge', requirePermission('dispatch.update'), asyncHandler(async (req, res) => {
      const ship = await Shipment.findById(req.params.id);
      if (!ship) throw notFound('Shipment not found');
      if (ship.salesOrder || ship.lines?.length) throw conflict(`${ship.number} is a sales-order shipment — confirm its delivery on the Dispatch desk.`);
      ship.acknowledgement = { name: req.body.name, at: new Date(), remarks: req.body.remarks };
      ship.deliveredAt = new Date();
      await ship.save();
      await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'Shipment', entityId: ship._id, entityNumber: ship.number, actor: req.user, message: `Delivery acknowledged by ${req.body.name}` });
      ok(res, ship);
    }));

    r.post('/:id/checklist', requirePermission('dispatch.update'), asyncHandler(async (req, res) => {
      const ship = await Shipment.findById(req.params.id);
      if (!ship) throw notFound('Shipment not found');
      const entry = ship.checklist.find((c) => c.label === req.body.label);
      if (!entry) throw notFound('Checklist item not found');
      entry.done = req.body.done !== false;
      entry.by = req.user._id;
      entry.at = new Date();
      await ship.save();
      ok(res, ship);
    }));
  }
}));

export default router;
