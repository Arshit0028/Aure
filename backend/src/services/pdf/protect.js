import crypto from 'node:crypto';
import { DocumentIssue } from '../../models/documentCentre.js';

/**
 * Issuing a PDF: every document the ERP hands out goes through here on its way out — download,
 * e-mail attachment, quotation package. Uploaded files (a customer's PO, a datasheet) never do;
 * they are not ours to change.
 *
 *   1. A verify line in the footer of every page: "Original issued by <company> through Aure
 *      ERP · Verify ID XXXXX-XXXXX at <app>/verify".
 *   2. Locked against editing. AES encryption with an owner password nobody is told (a fresh
 *      random one per file): it opens, reads and prints in any viewer, but Adobe, LibreOffice and
 *      other editors refuse to change, annotate, fill, split or copy out of it.
 *   3. Registered. The SHA-256 of the exact bytes handed out is kept with the verify ID
 *      (DocumentIssue). The Verify document page compares a copy someone holds against it: the
 *      same bytes are the original, anything else was edited or re-made after it was issued.
 *
 * A PDF cannot notice that another program is editing it and change its own look — a hidden
 * "edited" layer was tried and LibreOffice keeps it hidden even after the lock is stripped — so the
 * lock stops the edit and the register exposes one made with a tool that strips locks.
 *
 * The background logo watermark is drawn when the document is laid out (pdf/letterhead.js and
 * pdf/nemrQuotation.js), behind the content. PDF_PROTECT=off turns steps 1–3 off; PDF_ALLOW_COPY=on
 * lets readers copy text out.
 */
const S = (v) => String(v?._id ?? v ?? '');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const ascii = (t) => String(t ?? '').normalize('NFKD').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim();

export const protectionOn = (env = process.env) => String(env.PDF_PROTECT || 'on').toLowerCase() !== 'off';

export function newIssueId() {
  const bytes = crypto.randomBytes(10);
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function verifyUrl(env = process.env) {
  const base = (env.APP_BASE_URL || String(env.CLIENT_ORIGIN || '').split(',')[0].trim() || '').replace(/\/$/, '');
  return base ? `${base}/verify` : 'Aure ERP > Verify document';
}

let companyCache = { at: 0, name: null };
async function companyName() {
  if (companyCache.name && Date.now() - companyCache.at < 5 * 60 * 1000) return companyCache.name;
  try {
    const { loadLetterhead } = await import('../companySettings.js');
    const lh = await loadLetterhead({});
    companyCache = { at: Date.now(), name: lh?.company?.legalName || null };
  } catch { companyCache = { at: Date.now(), name: null }; }
  return companyCache.name;
}

export const PERMISSIONS = (env = process.env) => ({
  printing: 'highResolution',
  modifying: false,
  copying: String(env.PDF_ALLOW_COPY || '').toLowerCase() === 'on',
  annotating: false,
  fillingForms: false,
  contentAccessibility: true,
  documentAssembly: false,
});

/**
 * @param {Buffer|Uint8Array} input  the generated PDF
 * @param {object} meta  { kind, number, plant, actor, channel: DOWNLOAD|EMAIL|PACKAGE }
 * @returns {Promise<Buffer>} the locked, registered file — or the input unchanged when protection
 *   is off, the input is not a PDF, or it is already encrypted.
 */
export async function markReformattedCopy(input){
 const {PDFDocument,StandardFonts,rgb}=await import('@cantoo/pdf-lib');
 const pdf=await PDFDocument.load(input,{updateMetadata:false});
 const font=await pdf.embedFont(StandardFonts.Helvetica);
 for(const page of pdf.getPages()){
  const {width,height}=page.getSize();
  const text='REFORMATTED COPY - NOT THE ORIGINAL ISSUED PDF';
  const size=6;
  page.drawText(text,{x:Math.max(10,(width-font.widthOfTextAtSize(text,size))/2),y:height-12,size,font,color:rgb(.32,.36,.42)});
 }
 return Buffer.from(await pdf.save({useObjectStreams:false}));
}
export async function protectPdf(input, { kind, number, plant, actor, channel = 'DOWNLOAD', reformatted=false, issuerName } = {}) {
  if (!protectionOn() || !input) return input;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return input;
  const { PDFDocument, StandardFonts, rgb } = await import('@cantoo/pdf-lib');
  const pdf = await PDFDocument.load(buf, { updateMetadata: false, ignoreEncryption: true });
  if (pdf.isEncrypted) return input;

  const issueId = newIssueId();
  const company = ascii(issuerName || await companyName()) || 'the company';
  const line=ascii(`${reformatted?"Reformatted copy":"Original issued"} by ${company} through Aure ERP - Verify ID ${issueId} at ${verifyUrl()}`);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const page of pdf.getPages()) {
    const { width } = page.getSize();
    const size = width < 500 ? 4.6 : 5.4; // A5 slips get a smaller line
    page.drawText(line, { x: 32, y: 9, size, font, color: rgb(0.45, 0.49, 0.56), maxWidth: width - 64 });
  }
  pdf.encrypt({ ownerPassword: crypto.randomBytes(24).toString('base64url'), permissions: PERMISSIONS(), algorithm: 'AES-128' });
  const out = Buffer.from(await pdf.save({ useObjectStreams: false }));

  try {
    await DocumentIssue.create({
      issueId, sha256: sha256(out), kind: kind || null, number: number ? String(number) : null,
      plant: plant && /^[a-f0-9]{24}$/i.test(S(plant)) ? S(plant) : undefined, channel,
      issuedBy: actor?._id || undefined, issuedByName: actor?.name || undefined,
      bytes: out.length, pages: pdf.getPageCount(),
    });
  } catch (err) {
    /* The document still goes out; a copy that cannot be found reads "not found", never "genuine". */
    console.error(`[pdf] could not register ${kind || 'document'} ${number || ''}: ${err.message}`);
  }
  return out;
}

const LABELS = {
  PURCHASE_ORDER: 'Purchase order', SERVICE_PURCHASE_ORDER: 'Service purchase order', QUOTATION: 'Quotation', PROFORMA_INVOICE: 'Proforma invoice',
  SALES_INVOICE: 'Tax invoice', DELIVERY_CHALLAN: 'Delivery challan / dispatch note', GATE_PASS: 'Gate pass', REQUISITION: 'Purchase requisition',
  WORK_ORDER: 'Work order', GRN: 'Goods receipt note', VENDOR_BILL: 'Vendor bill', STORE_REQUISITION: 'Store requisition', QUOTATION_PACKAGE: 'Quotation package',
};
const view = (d) => ({ document: LABELS[d.kind] || (d.kind ? String(d.kind).replace(/_/g, ' ').toLowerCase() : 'Document'), number: d.number || null, issuedOn: d.createdAt, channel: d.channel, pages: d.pages });

/**
 * Is this exactly a file the ERP issued? Only the bytes are compared, so nothing in the upload is
 * parsed or run. `issueId` (from the footer) says which document an altered copy claims to be.
 */
export async function verifyPdf(buffer, { issueId } = {}) {
  const company = await companyName();
  const hash = sha256(buffer);
  const match = await DocumentIssue.findOne({ sha256: hash }).lean();
  if (match) return { genuine: true, company, ...view(match), issueId: match.issueId };
  const claimedId = String(issueId || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 11);
  const claimed = /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(claimedId) ? await DocumentIssue.findOne({ issueId: claimedId }).lean() : null;
  return {
    genuine: false, company,
    reason: claimed ? 'CHANGED' : 'UNKNOWN',
    claimed: claimed ? { ...view(claimed), issueId: claimed.issueId } : null,
  };
}

export default { protectPdf, verifyPdf, newIssueId, sha256, verifyUrl, protectionOn, PERMISSIONS };
