import { Router } from 'express';
import { crudRouter } from '../crudFactory.js';
import { InspectionPlan, Inspection, Ncr, Grn, WorkOrder, ProductSerial } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { conflict, notFound, badRequest } from '../../utils/errors.js';
import { round2 } from '../../utils/totals.js';
import { recordAudit } from '../../services/audit.js';
import { upload } from '../../middleware/upload.js';
import { store as storeFile } from '../../services/salesFiles.js';
/* Not `insp` — the record handler below declares its own `const insp`, and
   referencing the import before that line is a temporal-dead-zone error. */
import inspectionService from '../../services/inspectionService.js';
import { Job } from '../../models/salesJobWorkflow.js';

const router = Router();

router.use('/plans', crudRouter({
  model: InspectionPlan, module: 'quality', entityType: 'InspectionPlan',
  searchable: ['code', 'name'], filters: ['item', 'stage', 'isActive'],
  populate: [{ path: 'item', select: 'sku name' }]
}));

/* ========================================================================== *
 * Mounted BEFORE the CRUD router, deliberately.
 *
 * crudRouter registers GET /:id first and runs `extend` after, so a
 * single-segment route like /queue placed inside it would be read as an
 * inspection id and fail on the cast. These sit on the outer router, ahead of
 * the mount, so Express reaches them first.
 *
 * Which also means crudRouter's own `router.use(authenticate)` does not cover
 * them — it only applies inside the CRUD router. Each carries `authenticate`
 * explicitly, as the sibling routers in masters/ do; without it `req.user` is
 * undefined and every call is refused as unauthenticated.
 * ========================================================================== */

/** What quality has on its bench — open inspections and work orders waiting. */
router.get('/inspections/queue', authenticate, requirePermission('quality.read'), asyncHandler(async (req, res) =>
  ok(res, await inspectionService.inspectionQueue({ limit: Number(req.query.limit) || 100 }))));

/**
 * Raise the final inspection for a work order that was sent over without one —
 * everything sent to quality before handover started raising it.
 */
router.post('/inspections/for-work-order/:workOrderId', authenticate, requirePermission('quality.update', 'quality.create'), asyncHandler(async (req, res) => {
  const out = await inspectionService.openFinalInspection({
    workOrder: req.params.workOrderId,
    actor: req.user,
    /* Explicit re-inspection: goods returned, or a result to be re-taken. */
    reinspect: String(req.body?.reinspect) === 'true'
  });
  (out.created ? created : ok)(res, { _id: out.inspection._id, number: out.inspection.number, created: out.created });
}));

router.get('/inspections/:id/product-serials', authenticate, requirePermission('quality.read'), asyncHandler(async (req,res)=>{
  const i=await Inspection.findById(req.params.id).select('referenceType referenceId').lean();
  if(!i)throw notFound('Inspection not found');
  if(i.referenceType!=='WorkOrder')return ok(res,[],{tracked:false});
  const wo=await WorkOrder.findById(i.referenceId).select('_id salesOrder salesOrderLine').lean();
  if(!wo)throw notFound('Work Order not found');
  const tracked=Boolean(wo.salesOrder&&wo.salesOrderLine&&await ProductSerial.exists({salesOrder:wo.salesOrder,salesOrderLine:wo.salesOrderLine,state:{$ne:'VOID'}}));
  const rows=await ProductSerial.find({workOrder:wo._id,state:{$in:['ASSIGNED','SHIPPED']}}).select('number').sort({number:1}).lean();
  ok(res,rows,{tracked});
}));
router.use('/inspections', crudRouter({
  model: Inspection, module: 'quality', entityType: 'Inspection',
  searchable: ['number', 'referenceNumber', 'batchNo'],
  filters: ['stage', 'verdict', 'item', 'referenceId', 'status'],
  populate: [{ path: 'item', select: 'sku name' }, { path: 'inspector', select: 'name' }],
  numberField: 'number',
  beforeCreate: async (payload) => {
    if (payload.plan) {
      const plan = await InspectionPlan.findById(payload.plan).lean();
      if (plan && !payload.results?.length) {
        payload.sampleSize = payload.sampleSize || plan.sampleSize;
        /* PENDING, not PASS. Seeding every parameter as passed meant an
           inspection nobody filled in reported a clean result. */
        payload.results = plan.characteristics.map((c) => ({
          characteristic: c.name, unit: c.unit, nominal: c.nominal,
          lowerLimit: c.lowerLimit, upperLimit: c.upperLimit,
          isCritical: Boolean(c.isCritical), recorded: false, verdict: 'PENDING'
        }));
      }
    }
  },
  extend: (r) => {
    /**
     * Recording the verdict writes accepted/rejected quantities back to the
     * source document so the GRN post knows what may enter stock.
     */
    /*
     * Attaching a test report.
     *
     * The file goes through the same storage path as everything else, so it
     * lands on Cloudinary and carries a URL the dispatch documents can use.
     *
     * A PDI is refused on anything but a FINAL inspection: pre-despatch
     * inspection is by definition the last one, and filing it against an
     * incoming check would put it where nobody downstream looks.
     */
    r.post('/:id/reports', requirePermission('quality.update'), upload.single('file'), asyncHandler(async (req, res) => {
      const insp = await Inspection.findById(req.params.id);
      if (!insp) throw notFound('Inspection not found');
      if (!req.file) throw badRequest('Attach the report as `file`.');

      if (!req.file.size || !req.file.buffer?.length) throw badRequest('The report is empty (0 bytes). Open or re-export the PDF, save it locally, then retry.');
      const type = String(req.body.type || 'OTHER').toUpperCase();
      if (!['PDI','ROUTINE_TEST','TYPE_TEST','ROUTINE_TEST_CERT','GUARANTEE','PACKING_LIST','OTHER'].includes(type)) throw badRequest('Choose a valid report type.');
      const issuedAt = req.body.issuedAt ? new Date(req.body.issuedAt) : new Date();
      if (!Number.isFinite(+issuedAt)) throw badRequest('Enter a valid report issue date.');
      if (type === 'PDI' && insp.stage !== 'FINAL') {
        throw badRequest(
          `A PDI report belongs on a final inspection; this one is ${insp.stage.toLowerCase().replace(/_/g, ' ')}. ` +
          'Filing it here would put it where dispatch does not look for it.'
        );
      }

      let serialRows=[];
      if(insp.referenceType==='WorkOrder'&&insp.referenceId){
        const wo=await WorkOrder.findById(insp.referenceId).select('salesOrder salesOrderLine').lean();
        if(!wo)throw notFound('Work Order not found.');
        const tracked=wo.salesOrder&&wo.salesOrderLine&&await ProductSerial.exists({salesOrder:wo.salesOrder,salesOrderLine:wo.salesOrderLine,state:{$ne:'VOID'}});
        if(tracked&&['PDI','ROUTINE_TEST','ROUTINE_TEST_CERT','GUARANTEE'].includes(type)){
          let ids;try{ids=JSON.parse(req.body.productSerials||'[]');}catch{throw badRequest('Invalid serial selection.');}
          if(!Array.isArray(ids)||!ids.length||ids.length>5000||new Set(ids).size!==ids.length||ids.some(id=>! /^[a-f0-9]{24}$/i.test(id)))throw badRequest('Select the actual serial numbers printed on this report.');
          serialRows=await ProductSerial.find({_id:{$in:ids},workOrder:wo._id,state:{$in:['ASSIGNED','SHIPPED']}}).select('number').lean();
          if(serialRows.length!==ids.length)throw badRequest('One or more serials are not assigned to this Work Order.');
        }
      }
      const asset = await storeFile({
        buffer: req.file.buffer,
        filename: req.file.originalname,
        mimeType: req.file.mimetype,
        size: req.file.size,
        category: 'quality',
        entityType: 'Inspection',
        entityId: insp._id,
        uploadedBy: req.user._id
      });

      const report = {
        type,
        file: asset._id,
        name: req.file.originalname,
        mimeType: req.file.mimetype,
        size: req.file.size,
        /* Customer-facing by default for the documents that exist to be sent —
           a PDI nobody shared is a PDI nobody can produce at handover. */
        shareWithCustomer: req.body.shareWithCustomer != null
          ? String(req.body.shareWithCustomer) === 'true'
          : ['PDI', 'ROUTINE_TEST_CERT', 'GUARANTEE', 'PACKING_LIST'].includes(type),
        number: req.body.number,
        productSerials:serialRows.map(r=>r._id),serialNumbers:serialRows.map(r=>r.number),
        issuedAt,
        uploadedBy: req.user._id,
        uploadedAt: new Date(),
        notes: req.body.notes
      };
      const saved = await Inspection.findOneAndUpdate({_id:insp._id},{$push:{reports:report}},{new:true,runValidators:true}).select('reports number').lean();
      if(!saved)throw notFound('Inspection no longer exists.');

      await recordAudit({
        action: 'UPLOAD', module: 'quality', entityType: 'Inspection',
        entityId: insp._id, entityNumber: insp.number, actor: req.user,
        message: `${type} report attached — ${req.file.originalname}`
      });

      created(res, { inspection: insp.number, reports: saved.reports.length, type });
    }));

    /** The reports on a work order, for dispatch to check before it ships. */
    r.get('/by-work-order/:workOrderId/reports', requirePermission('quality.read', 'dispatch.read'), asyncHandler(async (req, res) => {
      const rows = await Inspection.find({ referenceId: req.params.workOrderId })
        .select('number stage result date reports')
        .populate('reports.file', 'originalName secureUrl mimeType bytes')
        .sort({ date: -1 })
        .lean();

      const reports = rows.flatMap((r) =>
        (r.reports || []).map((x) => ({
          ...x,
          url: x.file?.secureUrl || null,
          inspection: r.number,
          stage: r.stage
        }))
      );

      ok(res, {
        inspections: rows.length,
        reports,
        /* The one dispatch actually gates on. */
        hasPdi: reports.some((x) => x.type === 'PDI'),
        customerFacing: reports.filter((x) => x.shareWithCustomer)
      });
    }));

    r.post('/:id/record', requirePermission('quality.update'), asyncHandler(async (req, res) => {
      /*
       * Final inspections against a work order are recorded by the inspection
       * service, which refuses an inspection with skipped parameters and fails
       * the lot on any critical test. GRN and job inspections keep the path
       * below, which carries their own side effects.
       */
      const head = await Inspection.findById(req.params.id).select('referenceType').lean();
      if (head?.referenceType === 'WorkOrder') {
        return ok(res, await inspectionService.recordResults({
          inspection: req.params.id,
          results: req.body.results,
          acceptedQty: req.body.acceptedQty,
          rejectedQty: req.body.rejectedQty,
          reworkQty: req.body.reworkQty,
          remarks: req.body.remarks,
          actor: req.user
        }));
      }
      const insp = await Inspection.findById(req.params.id);
      if (!insp) throw notFound('Inspection not found');
      if (insp.status === 'POSTED') throw conflict('This inspection is already recorded');

      if (req.body.results) insp.results = req.body.results;
      insp.results.forEach((row) => {
        if (row.observed == null) return;
        const low = row.lowerLimit ?? -Infinity;
        const high = row.upperLimit ?? Infinity;
        row.verdict = row.observed >= low && row.observed <= high ? 'PASS' : 'FAIL';
      });

      insp.acceptedQty = round2(req.body.acceptedQty ?? insp.acceptedQty);
      insp.rejectedQty = round2(req.body.rejectedQty ?? insp.rejectedQty);
      insp.reworkQty = round2(req.body.reworkQty ?? insp.reworkQty);
      insp.inspector = req.user._id;

      const anyFail = insp.results.some((r2) => r2.verdict === 'FAIL');
      insp.verdict = insp.rejectedQty > 0 && insp.acceptedQty > 0 ? 'PARTIAL' : (anyFail || insp.rejectedQty > 0) ? 'FAIL' : 'PASS';
      insp.status = 'POSTED';
      await insp.save();

      if (insp.referenceType === 'Grn' && insp.referenceId) {
        const grn = await Grn.findById(insp.referenceId);
        if (grn) {
          const line = grn.lines.find((l) => String(l.item) === String(insp.item));
          if (line) {
            line.acceptedQty = insp.acceptedQty;
            line.rejectedQty = insp.rejectedQty;
          }
          const allInspected = grn.lines.every((l) => (l.acceptedQty || 0) + (l.rejectedQty || 0) > 0);
          grn.qcStatus = !allInspected ? 'PARTIAL' : insp.verdict === 'PASS' ? 'PASSED' : insp.verdict === 'FAIL' ? 'FAILED' : 'PARTIAL';
          await grn.save();
        }
      }

      if (insp.job) {
        const job = await Job.findById(insp.job);
        if (job) {
          if (insp.verdict === 'PASS') {
            job.status = 'READY_FOR_DISPATCH';
            job.qcReleasedAt = new Date();
            job.qcReleasedBy = req.user._id;
          } else if (insp.verdict === 'FAIL') {
            job.status = 'QC_FAILED';
          }
          await job.save();
        }
      }

      await recordAudit({
        action: 'POST', module: 'quality', entityType: 'Inspection', entityId: insp._id, entityNumber: insp.number,
        actor: req.user, message: `Verdict ${insp.verdict}: accepted ${insp.acceptedQty}, rejected ${insp.rejectedQty}`
      });

      ok(res, insp);
    }));
  }
}));

router.use('/ncrs', crudRouter({
  model: Ncr, module: 'quality', entityType: 'Ncr',
  searchable: ['number', 'defect'], filters: ['severity', 'disposition', 'status', 'supplier', 'workOrder'],
  numberField: 'number',
  populate: [{ path: 'item', select: 'sku name' }, { path: 'supplier', select: 'code name' }],
  extend: (r) => {
    r.post('/:id/close', requirePermission('quality.approve'), asyncHandler(async (req, res) => {
      const ncr = await Ncr.findById(req.params.id);
      if (!ncr) throw notFound('NCR not found');
      if (!ncr.correctiveAction) throw conflict('Record the corrective action before closing this NCR');
      ncr.status = 'CLOSED';
      ncr.closedAt = new Date();
      await ncr.save();
      await recordAudit({ action: 'UPDATE', module: 'quality', entityType: 'Ncr', entityId: ncr._id, entityNumber: ncr.number, actor: req.user, message: 'NCR closed' });
      ok(res, ncr);
    }));
  }
}));

export default router;
