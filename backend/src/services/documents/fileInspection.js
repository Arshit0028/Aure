/**
 * What a file really is — decided by its bytes, never by its name or by the
 * Content-Type the browser claimed.
 *
 * Used by the business-document register (customer POs, enquiry files). A
 * customer's PO is the legal basis of an order and is opened on many desks,
 * so the gate is strict:
 *
 *   accepted   PDF · PNG · JPEG · WebP · TIFF · DOCX · XLSX · DWG · DXF · EML · CSV
 *   optional   XLS · DOC · MSG (legacy OLE2 Office) when DOCUMENTS_ALLOW_LEGACY_OFFICE=true
 *   refused    everything else, including macro-enabled Office (vbaProject.bin),
 *              HTML / SVG / script disguised as text, HEIC, executables, archives
 *
 * Nothing here decompresses anything. Office files are ZIP containers; their
 * central directory is read to identify the format, refuse macros and refuse
 * zip bombs by their declared sizes — without inflating a single byte.
 *
 * Pure functions, no I/O: unit-tested in test/business-documents/.
 */

export const TYPES = Object.freeze({
  pdf: { mime: 'application/pdf', ext: 'pdf', label: 'PDF', inline: true },
  png: { mime: 'image/png', ext: 'png', label: 'PNG image', inline: true },
  jpeg: { mime: 'image/jpeg', ext: 'jpg', label: 'JPEG image', inline: true },
  webp: { mime: 'image/webp', ext: 'webp', label: 'WebP image', inline: true },
  tiff: { mime: 'image/tiff', ext: 'tif', label: 'TIFF scan', inline: false },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx', label: 'Word document', inline: false },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx', label: 'Excel workbook', inline: false },
  dwg: { mime: 'image/vnd.dwg', ext: 'dwg', label: 'AutoCAD drawing', inline: false },
  dxf: { mime: 'image/vnd.dxf', ext: 'dxf', label: 'DXF drawing', inline: false },
  eml: { mime: 'message/rfc822', ext: 'eml', label: 'E-mail message', inline: false },
  csv: { mime: 'text/csv', ext: 'csv', label: 'CSV sheet', inline: false },
  xls: { mime: 'application/vnd.ms-excel', ext: 'xls', label: 'Excel 97-2003 workbook', inline: false, legacy: true },
  doc: { mime: 'application/msword', ext: 'doc', label: 'Word 97-2003 document', inline: false, legacy: true },
  msg: { mime: 'application/vnd.ms-outlook', ext: 'msg', label: 'Outlook message', inline: false, legacy: true },
});

/** What the upload screens say is accepted (kept in step with TYPES). */
export const ACCEPT_SUMMARY = 'PDF, JPEG, PNG, WebP, TIFF, Word (.docx), Excel (.xlsx), DWG, DXF, .eml or .csv';

const LIMITS = Object.freeze({
  zipEntries: 10_000,
  zipUncompressedBytes: 300 * 1024 * 1024,
  zipRatio: 200,
  textSniffBytes: 64 * 1024,
});

class InspectionError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'InspectionError';
    this.code = code;
    this.status = 400;
    this.statusCode = 400;
    this.expose = true;
  }
}
const refuse = (message, code = 'FILE_REFUSED') => { throw new InspectionError(message, code); };

/** A PDF name token present as a whole word (/JS but not /JSON). */
function hasPdfName(buf, token) {
  for (let i = buf.indexOf(token); i >= 0; i = buf.indexOf(token, i + 1)) {
    const next = buf[i + token.length];
    if (next === undefined || !/[A-Za-z0-9]/.test(String.fromCharCode(next))) return true;
  }
  return false;
}

const startsWith = (buf, bytes, at = 0) => buf.length >= at + bytes.length && bytes.every((b, i) => buf[at + i] === b);
const ascii = (buf, start, end) => buf.toString('latin1', start, Math.min(end, buf.length));

/* ----------------------------------------------------------------------- *
 * ZIP (Office Open XML)
 * ----------------------------------------------------------------------- */

/**
 * Lists a ZIP's entries from its central directory. Returns null if the
 * buffer is not a well-formed ZIP. Throws on ZIP64 and on bomb-like
 * declarations — both refused outright for documents of this size.
 */
export function zipDirectory(buf) {
  if (!startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) return null;
  /* End-of-central-directory: 22 bytes + up to 65,535 bytes of comment. */
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= floor; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const size = buf.readUInt32LE(eocd + 12);
  const offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    refuse('This Office file uses the ZIP64 format, which is not accepted. Save it again, or as PDF.', 'ZIP64');
  }
  if (count > LIMITS.zipEntries) refuse('This file has an unusually large number of parts and was refused.', 'ZIP_ENTRIES');
  if (offset + size > buf.length) return null;

  const entries = [];
  let p = offset;
  let declared = 0;
  let compressed = 0;
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.push(name);
    declared += usize;
    compressed += csize;
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (declared > LIMITS.zipUncompressedBytes) refuse('This file expands to an unreasonable size and was refused.', 'ZIP_BOMB');
  if (compressed > 0 && declared / compressed > LIMITS.zipRatio && declared > 50 * 1024 * 1024) {
    refuse('This file is compressed in a way typical of decompression bombs and was refused.', 'ZIP_BOMB');
  }
  return entries;
}

function classifyOoxml(entries) {
  if (!entries.includes('[Content_Types].xml')) return null;
  const lower = entries.map((e) => e.toLowerCase());
  if (lower.some((e) => e.endsWith('vbaproject.bin') || e.endsWith('vbadata.xml'))) {
    refuse('Macro-enabled Office files are not accepted. Save it as .docx / .xlsx without macros, or as PDF.', 'MACRO');
  }
  const flags = lower.some((e) => /\/embeddings\/.+\.bin$/.test(e) || /\/activex\//.test(e)) ? ['embedded-objects'] : [];
  if (lower.includes('word/document.xml')) return { key: 'docx', flags };
  if (lower.includes('xl/workbook.xml')) return { key: 'xlsx', flags };
  return null; // PowerPoint, OpenDocument, plain zip …
}

/* ----------------------------------------------------------------------- *
 * Text formats
 * ----------------------------------------------------------------------- */

const ACTIVE_MARKUP = /<\s*(script|html|svg|iframe|object|embed|body|meta|link)\b|javascript:/i;

function asCleanText(buf) {
  const head = buf.subarray(0, LIMITS.textSniffBytes);
  if (head.includes(0)) return null; // binary
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(head.length === buf.length ? buf : head);
  } catch {
    try { text = head.toString('latin1'); } catch { return null; }
  }
  return text.replace(/^\uFEFF/, '');
}

function looksLikeEml(text) {
  const top = text.slice(0, 4096);
  const headers = top.match(/^(From|To|Subject|Date|Received|Message-ID|MIME-Version|Return-Path):/gim) || [];
  return headers.length >= 3;
}

function looksLikeDxf(text) {
  return /^\s*0\s*\r?\n\s*SECTION\s*\r?\n/.test(text.slice(0, 256));
}

/* ----------------------------------------------------------------------- *
 * Public API
 * ----------------------------------------------------------------------- */

const ext = (name) => (/\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''))?.[1] || '').toLowerCase();

/**
 * Identifies a file. Returns { key, mime, ext, label, inline, flags } or
 * throws an InspectionError whose message can be shown to the user as-is.
 */
export function inspectFile(buffer, originalName = '', { allowLegacyOffice = false } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) refuse('The file is empty.', 'EMPTY');
  const b = buffer;
  const named = ext(originalName);
  const result = (key, flags = []) => ({ key, ...TYPES[key], flags });

  /* PDF — header may be preceded by a little junk; readers accept up to 1 KB. */
  if (b.subarray(0, 1024).indexOf('%PDF-') >= 0) {
    if (b.subarray(Math.max(0, b.length - 8192)).indexOf('%%EOF') < 0) {
      refuse('This PDF is incomplete (it has no end marker), so the upload may have been cut off. Download it again from the source and retry.', 'PDF_TRUNCATED');
    }
    /* Flags, not refusals: shown next to the file so nobody opens it unawares.
       (Names inside compressed object streams are not visible here.) */
    const flags = [];
    if (hasPdfName(b, '/JavaScript') || hasPdfName(b, '/JS')) flags.push('pdf-javascript');
    if (hasPdfName(b, '/Launch')) flags.push('pdf-launch-action');
    if (hasPdfName(b, '/Encrypt')) flags.push('pdf-encrypted');
    if (hasPdfName(b, '/EmbeddedFile')) flags.push('pdf-embedded-files');
    return result('pdf', flags);
  }

  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return result('png');
  if (startsWith(b, [0xff, 0xd8, 0xff])) return result('jpeg');
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return result('webp');
  if (startsWith(b, [0x49, 0x49, 0x2a, 0x00]) || startsWith(b, [0x4d, 0x4d, 0x00, 0x2a])) return result('tiff');

  if (ascii(b, 4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1|avif)/.test(ascii(b, 8, 12))) {
    refuse('HEIC/AVIF photos are not accepted. Send the picture as JPEG (on iPhone: Settings › Camera › Formats › Most Compatible), or scan to PDF.', 'HEIC');
  }

  const zip = zipDirectory(b);
  if (zip) {
    const o = classifyOoxml(zip);
    if (o) return result(o.key, o.flags);
    refuse('Archives and other ZIP-based files are not accepted. Attach the documents themselves (PDF, Word, Excel).', 'ARCHIVE');
  }

  if (/^AC10\d\d$/.test(ascii(b, 0, 6))) return result('dwg');
  if (ascii(b, 0, 22) === 'AutoCAD Binary DXF\r\n\x1a\x00') return result('dxf');

  if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    const key = { xls: 'xls', doc: 'doc', msg: 'msg' }[named];
    if (!allowLegacyOffice || !key) {
      refuse('Old-format Office files (.xls, .doc, .msg) are not accepted, because they can carry hidden macros. Save as .xlsx / .docx or PDF.', 'LEGACY_OFFICE');
    }
    return result(key, ['legacy-office']);
  }

  if (startsWith(b, [0x4d, 0x5a]) || startsWith(b, [0x7f, 0x45, 0x4c, 0x46]) || startsWith(b, [0xcf, 0xfa, 0xed, 0xfe]) || startsWith(b, [0xca, 0xfe, 0xba, 0xbe])) {
    refuse('Programs cannot be attached.', 'EXECUTABLE');
  }
  if (startsWith(b, [0x52, 0x61, 0x72, 0x21]) || startsWith(b, [0x37, 0x7a, 0xbc, 0xaf]) || startsWith(b, [0x1f, 0x8b])) {
    refuse('Archives are not accepted. Attach the documents themselves (PDF, Word, Excel).', 'ARCHIVE');
  }

  const text = asCleanText(b);
  if (text != null) {
    if (looksLikeDxf(text)) return result('dxf');
    if (ACTIVE_MARKUP.test(text.slice(0, 8192))) refuse('Web pages, SVG and script files cannot be attached.', 'ACTIVE_CONTENT');
    if (named === 'eml' || looksLikeEml(text)) {
      if (!looksLikeEml(text)) refuse('This .eml file does not contain an e-mail message.', 'NOT_EML');
      return result('eml');
    }
    if (named === 'csv') return result('csv');
    refuse('Plain text files are not accepted. Attach the original PDF, Word or Excel document.', 'PLAIN_TEXT');
  }

  refuse(`This type of file is not accepted. Use ${ACCEPT_SUMMARY}.`, 'UNKNOWN_TYPE');
  return null; // unreachable
}

/* Characters that can make a filename lie about itself: bidi overrides
   ("invoice‮fdp.exe" displays as "invoiceexe.pdf"), zero-width joiners,
   controls. */
const SPOOFING = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const RESERVED = /[<>:"/\\|?*]/g;

/**
 * A safe display/download name: no path, no spoofing characters, and ending
 * in the extension of the DETECTED type. "PO.pdf.exe" whose bytes are a PDF
 * is stored as "PO.pdf"; a JPEG named "scan.pdf" is stored as "scan.jpg".
 */
export function sanitizeFileName(original, detectedExt) {
  let name = String(original || '').normalize('NFC');
  name = name.split(/[\\/]/).pop() || '';
  name = name.replace(SPOOFING, '').replace(RESERVED, '_').replace(/\s+/g, ' ').trim();
  let base = name.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  base = base.replace(/\.(pdf|png|jpe?g|webp|tiff?|docx?|xlsx?|dwg|dxf|eml|csv|msg|exe|bat|cmd|js|html?|svg)$/i, '');
  base = base.replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120).trim();
  if (!base) base = 'document';
  return detectedExt ? `${base}.${detectedExt}` : base;
}

/** RFC 6266 / 5987 Content-Disposition value with an ASCII fallback. */
export function contentDisposition(fileName, { inline = false } = {}) {
  const safe = String(fileName || 'document');
  const fallback = safe.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\%;]/g, '_').trim() || 'document';
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export { InspectionError };
export default { inspectFile, sanitizeFileName, contentDisposition, zipDirectory, TYPES, ACCEPT_SUMMARY, InspectionError };
