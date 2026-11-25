import { PDFDocument } from 'pdf-lib';
import fileService from './salesFiles.js';
import { renderSalesPdf } from './pdf/documentPdf.js';

/**
 * Annexures: the technical files that go out with a quotation, merged into one PDF in the
 * order the salesperson chose.
 *
 * Customers receive one document, not a quotation plus seven attachments they have to
 * assemble mentally. GTPs, drawings and specifications belong inside the quotation, after
 * the commercial pages, in a deliberate order — a general arrangement drawing before the
 * detail sheets, the GTP before the test certificates.
 *
 * Images are wrapped onto their own page rather than skipped: a photograph of a sample is a
 * perfectly normal annexure and arrives as a JPEG.
 */

const PDF_TYPES = new Set(['application/pdf']);
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg']);

/** A4 at 72dpi, matching the quotation pages so the merged file is uniform. */
const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 36;

export const isMergeable = (mimeType) => PDF_TYPES.has(mimeType) || IMAGE_TYPES.has(mimeType);

/**
 * The annexures on a document, in their intended order.
 *
 * Sorted by `sortOrder` with the array position as a tiebreak, so a document whose
 * annexures were never explicitly ordered still comes out in the order they were uploaded
 * rather than in whatever order Mongo returned them.
 */
export function orderedAnnexures(doc) {
  return (doc.attachments || [])
    .map((a, index) => ({ ...(a.toObject ? a.toObject() : a), index }))
    .filter((a) => a.kind === 'ANNEXURE')
    .sort((a, b) => (a.sortOrder ?? a.index) - (b.sortOrder ?? b.index) || a.index - b.index);
}

/** Draws one image onto its own page, scaled to fit inside the margins. */
async function appendImage(target, buffer, mimeType, label) {
  const image = mimeType === 'image/png'
    ? await target.embedPng(buffer)
    : await target.embedJpg(buffer);

  const page = target.addPage([PAGE.width, PAGE.height]);
  const maxWidth = PAGE.width - MARGIN * 2;
  const maxHeight = PAGE.height - MARGIN * 2;
  const scale = Math.min(maxWidth / image.width, maxHeight / image.height, 1);

  const width = image.width * scale;
  const height = image.height * scale;

  page.drawImage(image, {
    x: (PAGE.width - width) / 2,
    y: (PAGE.height - height) / 2,
    width,
    height
  });

  return { name: label, pages: 1 };
}

/**
 * Builds the final customer-facing PDF: the quotation itself, then every annexure marked for
 * inclusion, in order.
 *
 * An annexure that cannot be read or parsed is reported rather than thrown on. A corrupt
 * drawing should not stop a quotation going out — the salesperson needs to know which file
 * failed so they can re-upload it, and needs the rest of the document either way.
 */
export async function buildQuotationPdf({ quotation, watermark, includeAnnexures = true, include = null }) {
  /* `include`: the pages chosen in the download dialog (services/quotationPages.js); null = all. */
  const base = await renderSalesPdf({
    kind: 'QUOTATION',
    doc: quotation,
    watermark,
    include
  });

  const annexures = includeAnnexures
    ? orderedAnnexures(quotation).filter((a) => a.includeInPdf !== false && (!include || include.has(`att:${a._id}`)))
    : [];
  if (!annexures.length) {
    return { buffer: base, merged: [], skipped: [], pageCount: null };
  }

  const target = await PDFDocument.load(base);
  const merged = [];
  const skipped = [];

  for (const annexure of annexures) {
    try {
      const buffer = await fileService.readBuffer(annexure.file);

      if (PDF_TYPES.has(annexure.mimeType)) {
        const source = await PDFDocument.load(buffer, { ignoreEncryption: true });
        const pages = await target.copyPages(source, source.getPageIndices());
        for (const page of pages) target.addPage(page);
        merged.push({ name: annexure.name, pages: pages.length });
        continue;
      }

      if (IMAGE_TYPES.has(annexure.mimeType)) {
        merged.push(await appendImage(target, buffer, annexure.mimeType, annexure.name));
        continue;
      }

      skipped.push({ name: annexure.name, reason: `${annexure.mimeType || 'unknown type'} cannot be merged into a PDF` });
    } catch (err) {
      skipped.push({ name: annexure.name, reason: err.message });
      console.error(`[sales] annexure "${annexure.name}" could not be merged:`, err.message);
    }
  }

  const buffer = Buffer.from(await target.save());
  return { buffer, merged, skipped, pageCount: target.getPageCount() };
}

/**
 * Reorders annexures from a list of attachment ids.
 *
 * Ids not named in the list keep their relative order and follow the ones that were, so a
 * partial reorder from a drag-and-drop that only moved the top three does not scatter the
 * rest.
 */
export function applyAnnexureOrder(doc, orderedIds = []) {
  const position = new Map(orderedIds.map((id, i) => [String(id), i]));
  const fallback = orderedIds.length;

  for (const attachment of doc.attachments || []) {
    const key = String(attachment._id);
    if (position.has(key)) attachment.sortOrder = position.get(key);
    else attachment.sortOrder = fallback + (attachment.sortOrder ?? 0);
  }

  // Renumber densely so the stored order reads 0,1,2… rather than 0,1,7.
  const sorted = [...(doc.attachments || [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  sorted.forEach((a, i) => { a.sortOrder = i; });

  return doc;
}

/** What the preview screen shows before anything is generated. */
export function describeMerge(quotation) {
  const annexures = orderedAnnexures(quotation);

  return {
    document: `${quotation.number}.pdf`,
    annexures: annexures.map((a) => ({
      _id: a._id,
      name: a.name,
      mimeType: a.mimeType,
      size: a.size,
      sortOrder: a.sortOrder,
      included: a.includeInPdf !== false,
      mergeable: isMergeable(a.mimeType),
      note: isMergeable(a.mimeType) ? undefined : 'Will be sent as a separate attachment — it cannot be merged into a PDF'
    })),
    mergeableCount: annexures.filter((a) => a.includeInPdf !== false && isMergeable(a.mimeType)).length,
    separateCount: annexures.filter((a) => a.includeInPdf !== false && !isMergeable(a.mimeType)).length
  };
}

export default { buildQuotationPdf, orderedAnnexures, applyAnnexureOrder, describeMerge, isMergeable };
