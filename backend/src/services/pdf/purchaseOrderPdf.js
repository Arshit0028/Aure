import { loadLetterhead } from '../companySettings.js';
import { pickPlant } from '../plantDocuments.js';
import { renderPoLayout } from './poLayout.js';
import { narrativeFor } from './quotationContent.js';
import { placeholderValues, fillPlaceholders } from './plantPlaceholders.js';
import {unitCode,recordedTaxRows} from '../purchaseUnitPolicy.js';

/**
 * Purchase order PDF.
 *
 * REBUILT on 29 Sep 2026 after the original was deleted by a folder replace.
 * Same exports as before, so modules/workflow/routes.js and the mail centre's
 * purchase-order send work unchanged:
 *
 *   renderPurchaseOrderPdf(po, { draft }) → Promise<Buffer>
 *   default export { renderPurchaseOrderPdf }
 *
 * `po` is the populated purchase order (supplier, lines.item, lines.uom,
 * materialRequest, workOrder, salesOrder, rfq, supplierQuotation, warehouse,
 * approvedBy). Anything missing prints as "—" rather than failing.
 *
 * `draft` watermarks every page NOT APPROVED. An unapproved order still
 * prints — a buyer needs to walk a paper copy to an approver — but in a form
 * no supplier would mistake for a commitment.
 *
 * Templates are copied at creation or explicit revision. A reprint must never
 * adopt today's template or another order's payment schedule.
 */

const hasText = (v) => v != null && String(v).trim() !== '' && String(v).trim() !== '0';
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : null);
const obj = (v) => (v && typeof v === 'object' ? v : {});

function supplierParty(s) {
  const addr = s.billingAddress || s.address;
  const lines = typeof addr === 'string'
    ? [addr, [s.city, s.state, s.pincode].filter(Boolean).join(', ')]
    : [
      [addr?.line1, addr?.line2].filter(Boolean).join(', '),
      [addr?.city || s.city, addr?.state || s.state, addr?.pincode || s.pincode].filter(Boolean).join(', '),
    ];
  return {
    heading: 'To / Supplier',
    name: [s.name, s.code && `(${s.code})`].filter(Boolean).join(' ') || '—',
    lines: lines.filter(Boolean),
    gstin: s.gstin,
    stateCode: s.stateCode || (s.gstin ? String(s.gstin).slice(0, 2) : null),
    contact: [s.contactPerson, s.phone, s.email].filter(Boolean).join('  |  '),
  };
}

function deliverTo(lh) {
  const a = lh.company.address || {};
  return {
    heading: 'Bill to / Deliver to',
    name: lh.company.legalName,
    lines: [
      /* Which of the plant's stores the goods land in is the plant's own business: the supplier
         delivers to the plant's address and invoices its GSTIN (round 70). */
      [a.line1, a.line2].filter(Boolean).join(', '),
      [a.city, a.state, a.pincode].filter(Boolean).join(', '),
    ].filter(Boolean),
    gstin: lh.company.gstin,
    stateCode: a.stateCode,
  };
}

function termsOf(po, revision) {
  const own = (po.terms || [])
    .map((t) => (typeof t === 'string' ? { text: t } : { heading: t.heading || t.title, text: t.text ?? t.body }))
    .filter((c) => hasText(c.text));
  const clauses = [];
  /* The terms in words when the order carries them (round 111), with the days; else the days alone. */
  if (hasText(po.paymentTerms)) clauses.push({ heading: 'Payment', text: `${String(po.paymentTerms).trim()}${Number(po.paymentTermDays) ? ` (${po.paymentTermDays} days)` : ''}.`.replace(/\.\.$/, '.') });
  else if (Number(po.paymentTermDays)) clauses.push({ heading: 'Payment', text: `${po.paymentTermDays} days from the date of accepted receipt.` });
  if (hasText(po.deliveryTerms)) clauses.push({ heading: 'Delivery', text: String(po.deliveryTerms) });
  clauses.push(...own);
  const title = revision ? `Terms and Conditions — ${revision}` : 'Terms and Conditions';
  return clauses.length ? { title, clauses } : null;
}

async function prepareOrder(po, draft) {
  if (!po) throw new Error('renderPurchaseOrderPdf needs a purchase order.');
  /* The buying plant heads the PO and is where goods are delivered. */
  const lh = await loadLetterhead({
    plant: pickPlant(po.plant, po.warehouse?.plant, po.workOrder?.plant, po.materialRequest?.plant),
    documentLabel: po.number,
  });

  const bytes = await renderPoLayout(lh, purchaseOrderSpec(po, lh, { draft }), po._id);
  return { bytes, issuerName: lh.company.legalName };
}

export async function renderPurchaseOrderPdf(po, { draft = false } = {}) {
  return (await prepareOrder(po, draft)).bytes;
}

export async function issuePurchaseOrderPdf(po, { draft, actor, channel = 'DOWNLOAD' }) {
  const { protectPdf } = await import('./protect.js');
  const { bytes, issuerName } = await prepareOrder(po, draft);
  return protectPdf(bytes, {
    kind: po.poType === 'SERVICE' ? 'SERVICE_PURCHASE_ORDER' : 'PURCHASE_ORDER',
    number: po.number, plant: po.plant?._id || po.plant, issuerName, actor, channel,
  });
}

export function purchaseOrderSpec(po, lh, { draft = false } = {}) {
  const supplier = obj(po.supplier);
  const so = obj(po.salesOrder);
  const sq = obj(po.supplierQuotation);

  // Only a decided revision is part of the issued copy. The reference repeats
  // on continued pages, even when the terms span more than one sheet.
  const revision = po.termsRevisionNo > 0 ? 'T&C revision T' + po.termsRevisionNo : undefined;
  const meta = [
    ['Currency', po.currency || 'INR'],
    /* An amended order says so: the supplier works to the latest revision (history in the ERP). */
    ['Amendment', po.revision ? `A${po.revision}${po.amendedAt ? ` of ${new Date(po.amendedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}` : ''} — supersedes earlier copies` : null],
    ['T&C revision', po.termsRevisionNo ? `T${po.termsRevisionNo} — approved ${fmtDate(po.termsRevisionApprovedAt)}${po.termsRevisionApprovedByName ? ` · ${po.termsRevisionApprovedByName}` : ''} (supersedes prior terms)` : null],
    ['PO date', fmtDate(po.date || po.createdAt)],
    ['Delivery by', fmtDate(po.expectedDate || po.deliveryDate)],
    ['Requisition', obj(po.materialRequest).number],
    ['Work order', obj(po.workOrder).number],
    ['Sales order', so.number ? `${so.number}${so.customerPoNumber ? ` (cust. PO ${so.customerPoNumber})` : ''}` : null],
    ['RFQ', obj(po.rfq).number],
    ['Supplier quotation', sq.number ? `${sq.number}${sq.leadTimeDays ? ` · ${sq.leadTimeDays} days lead` : ''}` : null],
    [po.approvedAt ? 'Approved' : 'Status', po.approvedAt ? `${fmtDate(po.approvedAt)}${obj(po.approvedBy).name ? ` · ${po.approvedBy.name}` : ''}` : (draft ? 'Pending approval' : null)],
  ].filter(([, v]) => v);

  const lines = (po.lines || []).map((l) => {
    const item = obj(l.item);
    const qty = Number(l.quantity) || 0;
    const rate = Number(l.rate) || 0;
    const discountPct = Number(l.discountPercent ?? l.discountPct) || 0;
    return {
      lotHeading: l.lotHeading,
      description: (hasText(l.description) && l.description) || item.name || '—',
      sku: item.sku,
      /* A line's note is the plant's own ("Short 7.168; requisitioned 8, rounded up by the
         store"), so it stays on the order in the ERP and off the supplier's copy (round 69). */
      catalogueNo: hasText(l.catalogueNo) ? l.catalogueNo.trim() : null,
      hsn: l.hsnSac || l.hsnCode || item.hsnSac || item.hsnCode,
      qty,
      uom:unitCode(l.uom)||(l.uomDisplay?.code?(l.uomDisplay.code+(l.uomDisplay.source==='MASTER_FALLBACK'?'*':'')):'Not set'),
      rate,
      discountPct,
      taxRate:l.taxRate==null?null:Number(l.taxRate),taxAmount:l.taxAmount==null?null:Number(l.taxAmount),
      amount: Number(l.lineTotal ?? l.amount ?? qty * rate * (1 - discountPct / 100)) || 0,
    };
  });

  /*
   * The supplier's copy carries the order, not the plant's own notes.
   *
   * The remark on a purchase order is written by the ERP itself whenever nobody types one
   * ("Manual PO — the line stopped", "Against MR/2026/00012"), and the selection reason is the
   * buyer's case for choosing this supplier over the others ("cheapest on every line", "the
   * other two quoted late"). Neither is the supplier's business, and both were printing on the
   * document that goes to them. They stay on the order in the ERP, where the buyer reads them
   * (round 69). What the supplier is meant to read is the terms and the plant's own text, which
   * are chosen for printing in Setup.
   */
  const notes = po.includedScope?.length ? ['Included in quoted prices', ...po.includedScope].join('\n') : '';

  return {
    title: po.poType === 'SERVICE' ? (lh.settings.titles?.SERVICE_PURCHASE_ORDER || 'SERVICE ORDER') : (lh.settings.titles?.PURCHASE_ORDER || 'PURCHASE ORDER'),
    number:po.number,date:po.date,purchaseLayout:true,
    unitNote:[po.lines?.some(l=>l.uomDisplay?.source==='MASTER_FALLBACK')?'* Unit from current Item Master; original order did not record a unit. Verify before external issue.':null,po.lines?.some(l=>!unitCode(l.uom)&&l.uomDisplay?.source!=='MASTER_FALLBACK')?'One or more order units are missing or unresolved. Verify before external issue.':null].filter(Boolean).join('\n'),
    meta,
    parties:[supplierParty(supplier),{...deliverTo(lh),lines:[...deliverTo(lh).lines,...(hasText(po.deliveryAddress)?['Delivery address: '+po.deliveryAddress]:[])]}],
    lines,
    totals: [
      ['Sub-total', po.subTotal],
      ['Discount', po.discountTotal ? -Math.abs(po.discountTotal) : 0],
      ...recordedTaxRows(po),
      ['Freight', po.freight],
      ['Other charges', po.otherCharges],
      ['Round off', po.roundOff],
    ],
    grandTotal: po.grandTotal,
    currency: po.currency || 'INR',
    notes,
    copyLabel: revision,
    terms: termsOf(po, revision),
    bank: null,
    signatory: { designation: lh.company.signatoryDesignation || 'Authorised signatory — Purchase' },
    watermark: draft ? 'NOT APPROVED' : null,
    /* The plant's own text, where Setup › Plant documents ticks it for purchase orders. */
    narrative: narrativeFor(lh.quotationContent, 'PURCHASE_ORDER', (t) => fillPlaceholders(t, placeholderValues(lh, { number: po.number, date: po.date }))),
  };
}

export default { renderPurchaseOrderPdf };

