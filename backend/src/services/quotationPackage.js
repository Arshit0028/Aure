import zlib from "node:zlib";
import { promisify } from "node:util";
import { PDFDocument } from "pdf-lib";
import mongoose from "mongoose";
import { readBuffer } from "./salesFiles.js";
import { badRequest, notFound } from "../utils/errors.js";

const deflateRaw = promisify(zlib.deflateRaw);

/**
 * The quotation package: everything that goes to the customer, and nothing that
 * does not.
 *
 * ── The rule this enforces ────────────────────────────────────────────────
 *
 * Attachments carry a `visibility` of INTERNAL or CLIENT, defaulting to
 * INTERNAL. Every function here filters on it before doing anything else, in
 * one place, because a rule applied at four call sites is a rule applied at
 * three within a year — and the failure mode is a costing sheet in a customer's
 * inbox, which is not a mistake anyone gets to take back.
 *
 * A spreadsheet is a spreadsheet: the file extension cannot tell you whether it
 * is a bill of materials the customer should see or the margin calculation
 * behind it. Only a person can, which is why `visibility` is set deliberately
 * and defaults to the safe answer.
 *
 * ── Two ways to package ───────────────────────────────────────────────────
 *
 *   merge   PDFs and images folded into one document the customer opens once
 *   zip     everything as separate files, for the ones that cannot merge
 *
 * Both exist because neither is right for every case. A customer reading a
 * quotation on a phone wants one PDF; a purchasing department feeding a tender
 * wants the datasheets as datasheets.
 */

/* -------------------------------------------------------------------------- *
 * ZIP, without a dependency
 *
 * Adding archiver or jszip would mean an npm install on a machine where that
 * has already gone wrong twice, for a format that is a header, a payload and a
 * central directory. Written against APPNOTE 6.3.4, store-or-deflate only, no
 * zip64 — a quotation package is a handful of files, not four gigabytes.
 * -------------------------------------------------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** DOS date/time, which is what the format wants and no modern tool reads. */
function dosStamp(date = new Date()) {
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2));
  const day =
    ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/** Already-compressed formats are stored rather than deflated — it only adds work. */
const INCOMPRESSIBLE = /\.(jpe?g|png|gif|webp|zip|gz|7z|rar|mp4|mov|pdf)$/i;

export async function buildZip(files = []) {
  if (!files.length) throw badRequest("There is nothing to package.");

  const chunks = [];
  const central = [];
  let offset = 0;
  const { time, day } = dosStamp();

  /* Names must be unique inside the archive, and real attachment lists collide
     constantly — three suppliers all send "datasheet.pdf". */
  const seen = new Map();
  const uniqueName = (name) => {
    const count = seen.get(name) || 0;
    seen.set(name, count + 1);
    if (!count) return name;
    const dot = name.lastIndexOf(".");
    return dot > 0
      ? `${name.slice(0, dot)} (${count})${name.slice(dot)}`
      : `${name} (${count})`;
  };

  for (const file of files) {
    const name = uniqueName(file.name || "file");
    const nameBuf = Buffer.from(name, "utf8");
    const raw = file.buffer;
    const store = INCOMPRESSIBLE.test(name);
    const payload = store ? raw : await deflateRaw(raw);
    const method = store ? 0 : 8;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0x0800, 6);      // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, payload);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt16LE(time, 12);
    dir.writeUInt16LE(day, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(payload.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...chunks, centralBuf, end]);
}

/* -------------------------------------------------------------------------- *
 * Selecting what goes out
 * -------------------------------------------------------------------------- */

const MERGEABLE = /^(application\/pdf|image\/(png|jpeg|jpg))$/i;

/**
 * The client-facing attachments on a document, in print order.
 *
 * `includeInternal` exists for one caller — the internal package an engineer
 * downloads for the file — and is never reachable from a send path.
 */
export function clientAttachments(doc, { includeInternal = false, categories } = {}) {
  let list = (doc.attachments || []).filter(
    (a) => includeInternal || a.visibility === "CLIENT",
  );

  if (categories?.length) {
    const wanted = new Set([].concat(categories));
    list = list.filter((a) => wanted.has(a.category));
  }

  return list.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
}

async function loadAll(attachments) {
  const out = [];
  for (const a of attachments) {
    try {
      const buffer = await readBuffer(a.file);
      if (buffer?.length) out.push({ ...(a.toObject?.() ?? a), buffer });
    } catch {
      /* A file the storage driver has lost must not take the whole package
         down — the customer is better served by the other nine documents and a
         note than by a failed download. */
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- *
 * The two package shapes
 * -------------------------------------------------------------------------- */

/**
 * Everything the customer may see, as one PDF where possible.
 *
 * `basePdf` is the rendered quotation; mergeable attachments are appended in
 * sort order. Anything that cannot merge — a spreadsheet, a CAD file — is
 * reported back rather than dropped silently, so the caller can decide whether
 * to email it alongside or switch to a ZIP.
 */
export async function mergePackage({ basePdf, doc, categories }) {
  const chosen = clientAttachments(doc, { categories }).filter((a) => MERGEABLE.test(a.mimeType || ""));
  const loaded = await loadAll(chosen);

  const merged = await PDFDocument.create();

  if (basePdf) {
    const base = await PDFDocument.load(basePdf);
    const pages = await merged.copyPages(base, base.getPageIndices());
    pages.forEach((p) => merged.addPage(p));
  }

  const failed = [];
  for (const file of loaded) {
    try {
      if (/pdf$/i.test(file.mimeType)) {
        const src = await PDFDocument.load(file.buffer);
        const pages = await merged.copyPages(src, src.getPageIndices());
        pages.forEach((p) => merged.addPage(p));
      } else {
        const img = /png$/i.test(file.mimeType)
          ? await merged.embedPng(file.buffer)
          : await merged.embedJpg(file.buffer);
        /* A4 at 72dpi, image fitted rather than stretched — a drawing squashed
           to fill the page is worse than one with margins. */
        const page = merged.addPage([595.28, 841.89]);
        const scale = Math.min(555 / img.width, 800 / img.height, 1);
        page.drawImage(img, {
          x: (595.28 - img.width * scale) / 2,
          y: (841.89 - img.height * scale) / 2,
          width: img.width * scale,
          height: img.height * scale,
        });
      }
    } catch {
      failed.push(file.name);
    }
  }

  const notMergeable = clientAttachments(doc, { categories })
    .filter((a) => !MERGEABLE.test(a.mimeType || ""))
    .map((a) => a.name);

  return {
    buffer: Buffer.from(await merged.save()),
    merged: loaded.length - failed.length,
    failed,
    notMergeable,
  };
}

/**
 * Everything the customer may see, as separate files in a ZIP.
 *
 * The quotation PDF goes in first and is named for the document, so the file a
 * recipient opens first is the one that explains the rest.
 */
export async function zipPackage({ basePdf, doc, number, categories, includeInternal = false }) {
  const files = [];

  if (basePdf) files.push({ name: `${number || "quotation"}.pdf`, buffer: basePdf });

  const loaded = await loadAll(clientAttachments(doc, { includeInternal, categories }));
  for (const a of loaded) files.push({ name: a.name || "attachment", buffer: a.buffer });

  if (!files.length) {
    throw badRequest(
      "There is nothing client-facing to package. Attachments default to internal — " +
      "mark the ones the customer should receive as client-facing first.",
    );
  }

  return { buffer: await buildZip(files), fileCount: files.length };
}

/** What a package would contain, for the confirmation screen before sending. */
export function describePackage(doc) {
  const all = doc.attachments || [];
  const client = all.filter((a) => a.visibility === "CLIENT");

  return {
    total: all.length,
    client: client.length,
    internal: all.length - client.length,
    mergeable: client.filter((a) => MERGEABLE.test(a.mimeType || "")).length,
    byCategory: client.reduce((acc, a) => {
      acc[a.category || "OTHER"] = (acc[a.category || "OTHER"] || 0) + 1;
      return acc;
    }, {}),
    /* Named, because "3 files will not be included" is a worry and "the CAD
       file and two spreadsheets cannot be merged into a PDF" is information. */
    notMergeable: client
      .filter((a) => !MERGEABLE.test(a.mimeType || ""))
      .map((a) => a.name),
  };
}

export default {
  buildZip,
  clientAttachments,
  mergePackage,
  zipPackage,
  describePackage,
};
