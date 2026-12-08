import { loadLetterhead } from '../companySettings.js';
import { pickPlant } from '../plantDocuments.js';
import mongoose from 'mongoose';
import { renderCommercialDocument, wordsFor } from './commercialDocument.js';
import { renderNemrQuotation } from './nemrQuotation.js';
import { renderPanelQuotation, bomSections } from './panelQuotation.js';
import { quotationContent, narrativeFor } from './quotationContent.js';
import { placeholderValues, fillPlaceholders } from './plantPlaceholders.js';
import { readWorkbook, mergePdfAnnexures } from './annexureMerge.js';

/**
 * Sales documents — quotation, proforma, sales order, invoice.
 *
 * REBUILT on 29 Sep 2026 after the original was deleted by a folder replace.
 * Exports are identical to the file it replaces, so every importer works
 * unchanged:
 *
 *   renderSalesPdf({ kind, doc, watermark, ... }) → Promise<Buffer>
 *       (the buffer also carries a non-enumerable `pageCount`)
 *   amountInWords(amount, currency = 'INR') → string
 *
 * If the NEMR cover page / Annexure A–C layout you built after 28 Aug is
 * recovered (VS Code local history, Time Machine), put that file back over
 * this one — it is the more complete renderer. This one draws on the shared
 * letterhead, so Company Settings (logo, header, footer, accent) applies here.
 *
 * ── The "0" leak is fixed at the source ───────────────────────────────────
 * Every free-text field goes through hasText(), so a field holding the number
 * zero prints nothing rather than "0" (the Special Notes / Technical
 * Specifications bug on the earlier quotation).
 */

const hasText = (v) => v != null && String(v).trim() !== '' && String(v).trim() !== '0';
const text = (v) => (hasText(v) ? String(v).trim() : '');

const TITLES = {
  QUOTATION: 'QUOTATION',
  PROFORMA: 'PROFORMA INVOICE',
  PROFORMA_INVOICE: 'PROFORMA INVOICE',
  ORDER: 'SALES ORDER',
  SALES_ORDER: 'SALES ORDER',
  INVOICE: 'INVOICE',
  SALES_INVOICE: 'INVOICE',
};

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : null);

function addressLines(a) {
  if (!a) return [];
  if (typeof a === 'string') return a.split(/\n/).map((s) => s.trim()).filter(Boolean);
  return [
    [a.line1 || a.street, a.line2].filter(Boolean).join(', '),
    [a.city, a.district, a.state, a.pincode || a.pin].filter(Boolean).join(', '),
  ].filter(Boolean);
}

/**
 * A customer's address as printed lines. The customer master keeps the street in
 * `billingAddress` and city / state / PIN in their own fields — printing the street
 * alone left the city and PIN off every document.
 */
function partyAddressLines(c = {}, which = 'billing') {
  if (which === 'shipping' && c.shippingAddress) return addressLines(c.shippingAddress);
  const raw = c.billingAddress || c.address;
  const lines = addressLines(raw);
  if (raw && typeof raw === 'object') return lines;
  const said = lines.join(' ').toLowerCase();
  const parts = [c.city, c.state].filter(Boolean).filter((p) => !said.includes(String(p).toLowerCase()));
  const pin = c.pincode && !said.includes(String(c.pincode)) ? c.pincode : '';
  const place = `${parts.join(', ')}${pin ? ` ${pin}` : ''}`.trim();
  if (place) lines.push(place);
  if (c.country && !/^(in|ind|india)$/i.test(String(c.country))) lines.push(c.country);
  return lines;
}

function customerParty(c = {}, heading, which = 'billing') {
  return {
    heading,
    name: c.name || c.companyName,
    lines: partyAddressLines(c, which),
    gstin: c.gstin,
    stateCode: c.stateCode || (c.gstin ? String(c.gstin).slice(0, 2) : null),
    contact: [c.contactPerson, c.phone, c.email].filter(Boolean).join('  |  '),
  };
}

/** Terms from whatever shape the document carries them in. */
function termsOf(doc) {
  const clauses = [];
  const push = (heading, body) => { if (hasText(body)) clauses.push({ heading, text: String(body).trim() }); };
  const src = doc.termsSnapshot?.clauses || doc.terms?.clauses || (Array.isArray(doc.terms) ? doc.terms : null);
  /* A template clause on the same subject (key PAYMENT, or the heading "Payment") already says it in
     full — the headline term is not printed twice. */
  const covered = new Set((src || []).flatMap((t) => (t && typeof t === 'object' ? [String(t.key || '').toUpperCase(), String(t.heading || t.title || '').toUpperCase()] : [])));
  const headline = (heading, key, body) => { if (!covered.has(key) && !covered.has(heading.toUpperCase())) push(heading, body); };

  headline('Price basis', 'PRICES', doc.priceBasis);
  headline('Payment', 'PAYMENT', doc.paymentTerms);
  headline('Delivery', 'DELIVERY', doc.deliveryTerms || doc.deliveryPeriod);
  headline('Freight', 'FREIGHT', doc.freightTerms);
  headline('Warranty', 'WARRANTY', doc.warrantyTerms || doc.warranty);
  headline('Validity', 'VALIDITY', doc.validityTerms);

  for (const t of src || []) {
    if (typeof t === 'string') push(undefined, t);
    else push(t.heading || t.title, t.text ?? t.body ?? t.content);
  }
  if (!clauses.length && hasText(doc.terms) && typeof doc.terms === 'string') push(undefined, doc.terms);

  return clauses.length ? { title: doc.termsSnapshot?.title || doc.terms?.title || 'Terms and conditions', clauses } : null;
}

function linesOf(doc) {
  return (doc.lines || doc.items || []).map((l) => {
    const item = l.item && typeof l.item === 'object' ? l.item : {};
    const qty = Number(l.quantity ?? l.qty) || 0;
    const rate = Number(l.rate ?? l.unitPrice) || 0;
    const discountPct = Number(l.discountPercent ?? l.discountPct) || 0;
    const taxable = l.taxableValue ?? l.amount ?? qty * rate * (1 - discountPct / 100);
    return {
      description: text(l.description) || item.name || '—',
      sku: item.sku,
      /* The line's voltage ratio, as the salesperson wrote it (round 105), above its specification. */
      detail: [hasText(l.voltageRatio) ? `Voltage ratio: ${text(l.voltageRatio)}` : null, text(l.specifications) || text(l.remarks)].filter(Boolean).join('\n'),
      hsn: l.hsnCode || l.hsnSac || item.hsnCode || item.hsnSac,
      qty,
      uom: (l.uom && typeof l.uom === 'object' ? l.uom.code : l.uom) || item.uom || '',
      rate,
      discountPct,
      taxRate: Number(l.taxRate) || 0,
      amount: Number(l.lineTotal ?? l.total ?? taxable) || 0,
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Quotation — the NEMR layout, with attached annexures merged in
 * -------------------------------------------------------------------------- */

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const oneLine = (a) => (a ? addressLines(a).join(', ') : '');

/** Attached PDFs / workbooks for a quotation, in order. Raw read: rendering is a system action. */
async function attachedAnnexures(quotationId) {
  const M = mongoose.models.QuotationAnnexure;
  if (!M || !quotationId) return [];
  return M.find({ quotation: quotationId, detachedAt: null }).sort({ order: 1, createdAt: 1 })
    .setOptions({ skipPlantScope: true }).lean();
}

/** The layout a quotation prints in. One saved before round 100 has no format: it stays STANDARD. */
export const formatOf = (doc) => (String(doc?.format || '').toUpperCase() === 'PANEL' ? 'PANEL' : 'STANDARD');
const isPanelLine = (l) => Boolean(l?.panel?.sheet && typeof l.panel.sheet === 'object');

/**
 * The document's own specification text, then each line's specification and spec sheet —
 * whatever exists. Nothing → no page. On the panel layout a panel line's bill of material says
 * what it is, so only the other lines (a transformer) are listed here.
 */
function technicalBlocks(doc, { skipPanels = false } = {}) {
  const technical = [];
  if (hasText(doc.technicalSpecifications || doc.technicalSpecs || doc.specifications)) {
    technical.push({ text: text(doc.technicalSpecifications || doc.technicalSpecs || doc.specifications) });
  }
  for (const l of doc.lines || doc.items || []) {
    if (skipPanels && isPanelLine(l)) continue;
    /* "Group" is the Product Master's own filing (A – Transformer …), not a specification. A
       voltage ratio is the line's own (round 105): it replaces any the product once carried, and
       sits after the rating. */
    const rows = (l.specSheet || []).filter((r) => hasText(r?.label) && hasText(r?.value) && !/^(group|voltage( ratio)?)$/i.test(String(r.label).trim())).map((r) => [r.label, r.value]);
    if (hasText(l.voltageRatio)) {
      const at = rows.findIndex(([k]) => /^rating$/i.test(String(k).trim()));
      rows.splice(at >= 0 ? at + 1 : 0, 0, ['Voltage ratio', text(l.voltageRatio)]);
    }
    const t = text(l.specifications);
    if (rows.length || t) technical.push({ title: text(l.productName) || l.item?.name || text(l.description), text: t, rows });
  }
  return technical;
}

/** The pages a quotation can print, in order — what the download dialog lists (services/quotationPages.js). */
export async function quotationPageList(doc, lh) {
  const format = formatOf(doc);
  const content = quotationContent(lh?.quotationContent);
  const hasTerms = (termsOf(doc)?.clauses || []).length > 0 || hasText(doc.specialNotes) || hasText(doc.notes);
  const technical = technicalBlocks(doc, { skipPanels: format === 'PANEL' });
  const files = await attachedAnnexures(doc._id);
  const out = [{ key: 'cover', title: 'Cover page' }];
  if (format === 'STANDARD') {
    if ((content.about || []).length || (content.capabilities || []).length) out.push({ key: 'about', title: content.aboutTitle || 'About us' });
    out.push({ key: 'commercials', title: 'Commercial offer', required: true });
    if (hasTerms) out.push({ key: 'terms', title: 'Terms & conditions' });
  } else {
    out.push({ key: 'commercials', title: 'Offer summary (commercial offer)', required: true });
    if (hasTerms) out.push({ key: 'terms', title: 'General terms & conditions (printed under the offer summary)' });
    (doc.lines || []).forEach((l, i) => {
      if (isPanelLine(l) && l.panel.printBom !== false) out.push({ key: `bom:${l._id}`, title: `Bill of material — ${text(l.panel.title) || text(l.productName) || `item ${i + 1}`}` });
    });
  }
  if (technical.length) out.push({ key: 'technical', title: 'Technical specifications' });
  for (const f of files) out.push({ key: String(f._id), title: f.title || 'Attached annexure', kind: f.kind === 'xlsx' ? 'sheet' : 'pdf' });
  /* The standard layout always ends with its closing page (thanks, signatory). */
  if (format === 'STANDARD') out.push({ key: 'closing', title: 'Closing page' });
  return { format, pages: out };
}

/** A product photograph's bytes for the panel cover (PNG / JPEG only). Never throws. */
async function productImage(assetId) {
  try {
    const FileAsset = mongoose.models.FileAsset;
    if (!FileAsset || !assetId) return null;
    const asset = await FileAsset.findById(assetId).select('provider storageKey mimeType').lean();
    if (!asset) return null;
    let buf = null;
    if (asset.provider === 'database' && mongoose.models.ProductMediaBlob) {
      buf = (await mongoose.models.ProductMediaBlob.findById(asset.storageKey).select('data').lean())?.data || null;
    } else {
      const { default: files } = await import('../salesFiles.js');
      buf = await files.readBuffer(assetId);
    }
    if (!buf) return null;
    buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer || buf);
    const png = buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
    const jpg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    return png || jpg ? buf : null;
  } catch {
    return null;
  }
}

async function quotationView(doc, lh, { include = null } = {}) {
  const wants = (k) => !include || include.has(k);
  const format = formatOf(doc);
  const c = doc.customer && typeof doc.customer === 'object' ? doc.customer : {};
  const owner = (doc.owner && typeof doc.owner === 'object' && doc.owner) || (doc.salesRep && typeof doc.salesRep === 'object' && doc.salesRep)
    || (doc.createdBy && typeof doc.createdBy === 'object' && doc.createdBy) || {};
  // Only the official job designation is read; no private employee fields.
  // Missing or out-of-scope HR records do not prevent quotation generation.
  let representativeDesignation=owner.designation;
  if(!representativeDesignation&&owner._id&&mongoose.models.Employee){
    const employee=await mongoose.models.Employee.findOne({user:owner._id}).select('designation').lean();
    representativeDesignation=employee?.designation;
  }
  const lines = linesOf(doc);

  const technical = wants('technical') ? technicalBlocks(doc, { skipPanels: format === 'PANEL' }) : [];

  /* Only the pages chosen in the download dialog are lettered, so the cover's index and the
     annexure letters agree with what is in the file. */
  const files = (await attachedAnnexures(doc._id)).filter((f) => wants(String(f._id)));
  const annexures = [{ key: 'commercials', title: 'Commercial offer' }];
  const termsList = wants('terms') ? termsOf(doc)?.clauses || [] : [];
  const notesOn = wants('terms');
  if (termsList.length || (notesOn && (hasText(doc.specialNotes) || hasText(doc.notes)))) annexures.push({ key: 'terms', title: 'Terms & conditions' });
  if (technical.length) annexures.push({ key: 'technical', title: 'Technical / product specifications' });
  const sheetAnnexures = [];
  const pdfAnnexures = [];
  for (const f of files) {
    const entry = { key: String(f._id), title: f.title };
    annexures.push(entry);
    if (f.kind === 'xlsx') sheetAnnexures.push({ entry, sheets: await readWorkbook(f.data.buffer ? Buffer.from(f.data.buffer) : f.data) });
    else { entry.kind = 'pdf'; pdfAnnexures.push({ entry, data: f.data.buffer ? Buffer.from(f.data.buffer) : f.data }); }
  }
  annexures.forEach((a, i) => { a.letter = LETTERS[i] || String(i + 1); });
  for (const s of sheetAnnexures) Object.assign(s.entry, { kind: 'sheet', sheets: s.sheets });

  const intraTax = Number(doc.cgstTotal) > 0 || Number(doc.sgstTotal) > 0;
  const fmtD = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
  const view = {
    title: 'QUOTATION',
    refLabel: 'QUOTATION',
    number: doc.number,
    date: fmtD(doc.date || doc.createdAt),
    validUntil: fmtD(doc.validUntil),
    currency: doc.currency && doc.currency !== 'INR' ? doc.currency : 'INR',
    logo:lh.logo,
    presentation:lh.settings,
    signature: lh.settings.showSignature !== false ? lh.signature : null,
    company: {
      name: lh.company.legalName,
      tagline: lh.company.tagline || lh.company.tradeName || '',
      gstin: lh.settings.showGstin !== false ? lh.company.gstin : null,
      address: [oneLine(lh.company.address), lh.company.address?.country].filter(Boolean).join(', '),
      contact:lh.settings.showContact===false?'':[lh.company.phone,lh.company.email,lh.company.website].filter(Boolean).join(' | '),
      signatory: lh.company.signatoryName,
      signatoryDesignation: lh.company.signatoryDesignation,
    },
    customer: {
      /* The registered name exactly as on the customer master. A fixed "M/s." was put in front
         of every name — wrong for a person, doubled when the name already carries it, and not
         how a private / public limited company writes its own name. */
      name: c.name || '',
      address: partyAddressLines(c).join(', '),
      attention: doc.kindAttention || doc.attention || doc.contactPerson || doc.contactName || c.contactPerson,
      email: doc.contactEmail || c.email,
      phone: doc.contactPhone || c.phone || c.mobile,
      gstin: c.gstin,
    },
    rep:{name:owner.name,email:owner.email,phone:owner.phone||owner.mobile,designation:representativeDesignation||'Sales representative'},
    lines: lines.map((l, i) => {
      const src = (doc.lines || doc.items || [])[i] || {};
      return {
        title: text(src.productName) || l.description,
        description: [text(src.productName) && l.description !== text(src.productName) ? l.description : null, l.detail].filter(Boolean).join('\n'),
        qtyText: `${l.qty} ${String(l.uom || 'Nos').replace(/^NOS$/i, 'Nos')}`,
        qty: l.qty,
        uom: String(l.uom || 'Nos').replace(/^NOS$/i, 'Nos'),
        /* The panel summary's description column: the line's own description as written. */
        summaryText: l.description,
        rate: l.rate,
        amount: Number(src.taxableValue ?? (l.qty * l.rate * (1 - (l.discountPct || 0) / 100))) || 0,
      };
    }),
    totals: {
      taxable: Number(doc.taxableValue ?? doc.subTotal) || 0,
      cgst: intraTax ? Number(doc.cgstTotal) || 0 : 0,
      sgst: intraTax ? Number(doc.sgstTotal) || 0 : 0,
      igst: Number(doc.igstTotal) || 0,
      freight: Number(doc.freight ?? doc.freightCharges) || 0,
      roundOff: Number(doc.roundOff) || 0,
      grand: Number(doc.grandTotal) || 0,
      amountInWords: wordsFor(doc.grandTotal, doc.currency || 'INR'),
    },
    terms: termsList.map((t) => ({ heading: t.heading || '', text: t.text })),
    /* Which approved template and version the terms came from (services/quotationTerms.js). */
    termsRef: doc.termsTemplateCode ? `${doc.termsTemplateCode} v${doc.termsTemplateVersion || 1}${(doc.termsDeviations || []).length ? ' (amended)' : ''}` : null,
    notes: notesOn ? [text(doc.specialNotes), text(doc.notes)].filter(Boolean).join('\n\n') : '',
    technical,
    annexures,
    content: quotationContent(lh.quotationContent),
    format,
    cover: { subject: text(doc.offerCover?.subject), snapshot: (doc.offerCover?.snapshot || []).filter((r) => hasText(r?.label) && hasText(r?.value)) },
    bank: format === 'PANEL' && doc.bankAccount && typeof doc.bankAccount === 'object' ? doc.bankAccount : null,
    panels: [],
    images: [],
  };
  if (format === 'PANEL') {
    (doc.lines || []).forEach((l, i) => {
      if (!isPanelLine(l) || l.panel.printBom === false) return;
      view.panels.push({
        key: `bom:${l._id}`, lineNo: i + 1,
        title: text(l.panel.title) || text(l.productName) || text(l.description),
        feederDescription: text(l.panel.feederDescription), feederRating: text(l.panel.feederRating),
        sections: bomSections(l.panel),
      });
    });
    /* Up to three product photographs for the cover, one per product, captioned "qty × name". */
    if (wants('cover')) {
      const seen = new Set();
      for (const [i, l] of (doc.lines || []).entries()) {
        if (view.images.length >= 3) break;
        const id = l.productImage && String(l.productImage._id || l.productImage);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const buffer = await productImage(id);
        if (buffer) view.images.push({ buffer, caption: `${view.lines[i].qty} × ${text(l.panel?.title) || view.lines[i].title}` });
      }
    }
  }
  /* Every text that reaches the page is filled from this quotation's plant. */
  const vals = placeholderValues(lh, doc);
  const fill = (t) => fillPlaceholders(t, vals);
  const fillAll = (x) => (Array.isArray(x) ? x.map(fill) : typeof x === 'string' ? fill(x) : x);
  view.content = Object.fromEntries(Object.entries(view.content).map(([k, v]) => [k, fillAll(v)]));
  view.terms = view.terms.map((t) => ({ heading: fill(t.heading), text: fill(t.text) }));
  view.notes = fill(view.notes);
  view.technical = view.technical.map((b) => ({ ...b, text: fill(b.text) }));
  return { view, pdfAnnexures };
}

export async function renderQuotationPdf(doc, lh, { include = null } = {}) {
  const { view, pdfAnnexures } = await quotationView(doc, lh, { include });
  /* Attached PDF pages are numbered with the rest, so count them first. */
  const { inspectPdf } = await import('./annexureMerge.js');
  let extra = 0;
  for (const p of pdfAnnexures) extra += await inspectPdf(p.data);
  const render = view.format === 'PANEL' ? renderPanelQuotation : renderNemrQuotation;
  const { buffer, closingIndex } = await render(view, { insertPages: extra, include });
  const merged = await mergePdfAnnexures(buffer, closingIndex, pdfAnnexures.map((p) => ({ letter: p.entry.letter, title: p.entry.title, data: p.data })), { ref: `QUOTATION ${view.number}` });
  /* Callers that store a page count read it off the buffer, as before. */
  const { inspectPdf: count } = await import('./annexureMerge.js');
  Object.defineProperty(merged, 'pageCount', { value: await count(merged), enumerable: false });
  return merged;
}

function proformaDue(doc) {
  const total = Number(doc.grandTotal) || 0;
  const advance = Number(doc.advanceAmount) || 0;
  const received = Number(doc.advanceBooked) || 0;
  const rows = [];
  if (advance > 0 && received < advance - 0.5) rows.push([`Advance payable now${doc.advancePercent ? ` (${doc.advancePercent}%)` : ''}`, Math.round((advance - received) * 100) / 100, true]);
  if (received > 0) rows.push(['Received so far', received], ['Balance payable', Math.max(0, Math.round((total - received) * 100) / 100), advance <= received]);
  return rows;
}

export function amountInWords(amount, currency = 'INR') {
  return wordsFor(amount, currency);
}

export async function renderSalesPdf({ kind = 'QUOTATION', doc, watermark, profile: _ignoredProfile, include = null } = {}) {
  if (!doc) throw new Error('renderSalesPdf needs a document.');
  /* Only the document's own plant may head it. */
  const lh = await loadLetterhead({
    plant: pickPlant(doc.plant, doc.salesOrder?.plant, doc.quotation?.plant, doc.owner?.plant),
    documentLabel: doc.number,
  });
  const k = String(kind).toUpperCase();
  /* Quotations: the NEMR layout with attached annexures merged in. A draft
     watermark is not applied to this layout — drafts are not sent. */
  if (k === 'QUOTATION' && (process.env.QUOTATION_LAYOUT !== 'classic' || formatOf(doc) === 'PANEL')) {
    const buf = await renderQuotationPdf(doc, lh, { include });
    return buf;
  }
  const title = lh.settings.titles?.[k] || TITLES[k] || k.replace(/_/g, ' ');
  const customer = doc.customer && typeof doc.customer === 'object' ? doc.customer : {};

  const revision = doc.revisionNo ?? doc.revision;
  const meta = [
    [`${title.toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase())} no.`, doc.number],
    ['Date', fmtDate(doc.date || doc.createdAt)],
    k === 'QUOTATION' ? ['Valid until', fmtDate(doc.validUntil)] : ['Due date', fmtDate(doc.dueDate || doc.validUntil)],
    revision ? ['Revision', `R${revision}`] : null,
    doc.customerPoNumber ? ['Customer PO no.', doc.customerPoNumber] : null,
    doc.customerPoDate ? ['PO date', fmtDate(doc.customerPoDate)] : null,
    doc.enquiryRef || doc.reference ? ['Your reference', doc.enquiryRef || doc.reference] : null,
    doc.placeOfSupply ? ['Place of supply', doc.placeOfSupply] : null,
    doc.owner?.name ? ['Contact', [doc.owner.name, doc.owner.phone].filter(Boolean).join(' · ')] : null,
    k.startsWith('PROFORMA') && Number(doc.advancePercent) ? ['Advance', `${doc.advancePercent}%${doc.advanceAmount ? ` (${Number(doc.advanceAmount).toLocaleString('en-IN')})` : ''}`] : null,
  ].filter(Boolean);

  const intra = Number(doc.cgstTotal) > 0 || Number(doc.sgstTotal) > 0;
  const totals = [
    ['Sub-total', doc.subTotal],
    ['Discount', doc.discountTotal ? -Math.abs(doc.discountTotal) : 0],
    ['Taxable value', doc.taxableValue],
    ...(intra ? [['CGST', doc.cgstTotal], ['SGST', doc.sgstTotal]] : [['IGST', doc.igstTotal]]),
    ...(!doc.cgstTotal && !doc.sgstTotal && !doc.igstTotal ? [['Tax', doc.taxTotal]] : []),
    ['Freight', doc.freight ?? doc.freightCharges],
    ['Packing', doc.packing ?? doc.packingCharges],
    ['Other charges', doc.otherCharges],
    ['Round off', doc.roundOff],
  ];

  const bank = doc.bankAccount && typeof doc.bankAccount === 'object' ? doc.bankAccount : lh.company.bank;
  const showBank = k.startsWith('PROFORMA') || k.includes('INVOICE');

  const notes = [text(doc.notes), text(doc.specialNotes)].filter(Boolean).join('\n\n');

  const wm = watermark === true ? 'DRAFT' : (typeof watermark === 'string' && watermark.trim()) || null;

  return renderCommercialDocument(lh, {
    title,
    number: doc.number,
    meta,
    parties: [
      customerParty(customer, k === 'QUOTATION' ? 'Quoted to' : 'Billed to'),
      /* The document's own delivery address (a PI or order Sales set it on), else the customer's. */
      doc.shippingAddress && (typeof doc.shippingAddress === 'string' ? doc.shippingAddress.trim() : doc.shippingAddress.line1)
        ? customerParty({ ...customer, shippingAddress: doc.shippingAddress, ...(doc.shippingAddress?.stateCode ? { stateCode: doc.shippingAddress.stateCode } : {}) }, 'Ship to', 'shipping')
        : customer.shippingAddress ? customerParty(customer, 'Ship to', 'shipping') : null,
    ],
    lines: linesOf(doc),
    totals,
    grandTotal: doc.grandTotal,
    currency: doc.currency || 'INR',
    /* A proforma says what to pay now: the advance asked, and once money has come in, what is received and left. */
    afterTotal: k.startsWith('PROFORMA') ? proformaDue(doc) : null,
    notes,
    terms: termsOf(doc),
    bank: showBank ? bank : null,
    signatory: {},
    watermark: wm,
    /* The plant's own text, where Setup › Plant documents ticks it for proforma invoices. */
    narrative: k.startsWith('PROFORMA')
      ? narrativeFor(lh.quotationContent, 'PROFORMA_INVOICE', (t) => fillPlaceholders(t, placeholderValues(lh, doc)))
      : null,
  });
}

export default { renderSalesPdf, renderQuotationPdf, amountInWords, quotationPageList, formatOf };
