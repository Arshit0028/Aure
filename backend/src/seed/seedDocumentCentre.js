import mongoose from 'mongoose';
import { connectDb } from '../config/db.js';
import { DocumentSettings, DocumentTermsTemplate } from '../models/documentCentre.js';

/**
 * Seeds the document centre: the settings row and a default terms template
 * for every document type. Idempotent — existing templates are never
 * overwritten, so edits made on the Terms screen survive a re-run.
 *
 *   node src/seed/seedDocumentCentre.js
 */

const T = (module, title, clauses) => ({ module, code: 'STANDARD', title, clauses, isDefault: true });

const TEMPLATES = [
  T('SALES_INVOICE', 'Terms of sale', [
    { heading: 'Payment', text: 'Payment is due within the credit period stated on this invoice. Interest at 18% per annum is chargeable on amounts outstanding beyond the due date.' },
    { heading: 'Title and risk', text: 'Risk passes to the buyer on handover to the carrier. Title passes on receipt of full payment.' },
    { heading: 'Transit', text: 'Goods travel at the buyer\'s risk. Shortage or transit damage must be noted on the LR and reported within 48 hours of receipt.' },
    { heading: 'Warranty', text: 'Transformers are warranted against manufacturing defects as per the purchase order. The warranty does not cover damage from over-loading, incorrect installation, lightning or oil contamination.' },
    { heading: 'Disputes', text: 'Any discrepancy in this invoice must be raised in writing within 7 days of receipt.' },
  ]),
  T('DELIVERY_CHALLAN', 'Delivery terms', [
    { text: 'Goods are dispatched against the invoice referenced above. Please check quantity and condition before signing the acknowledgement.' },
    { text: 'Oil level, breather silica gel and fittings must be checked on unloading; any deficiency must be recorded on the LR.' },
  ]),
  T('PURCHASE_ORDER', 'Purchase terms', [
    { heading: 'Delivery', text: 'Material must be delivered by the date on this order. Delayed supplies may attract a deduction of 0.5% per week, up to 5% of the order value.' },
    { heading: 'Quality', text: 'All material is subject to our incoming inspection. Rejected material will be returned at the supplier\'s cost.' },
    { heading: 'Documents', text: 'Every consignment must carry the invoice, delivery challan, test certificate and e-way bill quoting this PO number.' },
    { heading: 'Payment', text: 'Payment will be released as per the agreed credit terms from the date of accepted receipt.' },
  ]),
  T('RFQ', 'Quotation request terms', [
    { text: 'Quote prices ex-works and freight separately, with GST rates stated per item.' },
    { text: 'State delivery period, validity of offer (minimum 30 days) and payment terms.' },
    { text: 'Attach technical data sheets and test certificates where applicable.' },
  ]),
  T('REQUISITION', 'Requisition notes', [{ text: 'Raised for production requirements. Purchase to procure only against an approved requisition.' }]),
  T('WORK_ORDER', 'Work order instructions', [
    { text: 'Build strictly to the approved drawing revision. Any deviation requires a written design approval.' },
    { text: 'All routine tests must be recorded before the unit is offered to quality.' },
  ]),
  T('GATE_PASS', 'Gate pass conditions', [
    { text: 'Returnable material must come back by the expected return date in the same condition.' },
    { text: 'The bearer is responsible for the material until it is received back at the gate.' },
  ]),
  T('GATE_ENTRY', 'Gate entry notes', [{ text: 'Material is accepted at the gate subject to store verification and quality inspection.' }]),
  T('INSPECTION_REPORT', 'Inspection notes', [{ text: 'Results relate only to the unit(s) inspected. Tests performed as per the applicable IS/IEC standard and the customer specification.' }]),
  T('MRO_ISSUE', 'Issue conditions', [{ text: 'Material issued is charged to the stated cost centre. Unused material must be returned to the store.' }]),
];

async function main() {
  await connectDb();

  await DocumentSettings.findOneAndUpdate(
    { key: 'DEFAULT' },
    { $setOnInsert: { key: 'DEFAULT' } },
    { upsert: true, setDefaultsOnInsert: true },
  );
  console.log('[document-centre] settings row ready');

  let added = 0;
  for (const t of TEMPLATES) {
    const exists = await DocumentTermsTemplate.exists({ module: t.module, code: t.code });
    if (exists) continue;
    const hasDefault = await DocumentTermsTemplate.exists({ module: t.module, isDefault: true });
    await DocumentTermsTemplate.create({ ...t, isDefault: !hasDefault });
    added += 1;
  }
  console.log(`[document-centre] terms templates: ${added} added, ${TEMPLATES.length - added} already present`);

  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error('[document-centre] seed failed:', e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
