import {
  uploadFile,
  destroyFile,
  validateFile,
  readFileAsset,
  inferFileMeta,
  MAX_BYTES,
} from "./fileService.js";
import { FileAsset } from "../models/index.js";
import { badRequest, notFound } from "../utils/errors.js";

/**
 * The bridge between the modules and Cloudinary.
 *
 * ── What was wrong ────────────────────────────────────────────────────────
 *
 * This file used to guess. It took a namespace import of `fileService` and
 * probed a list of plausible names — store, save, saveBuffer, upload,
 * uploadBuffer, create, put, write — hoping one existed. None did: fileService
 * exports `uploadFile` and `destroyFile`. So every call threw "The sales module
 * needs a store function on services/fileService.js", and had done since the
 * day it was written.
 *
 * Eight call sites depended on it — quotation PDFs, proforma PDFs, annexure
 * merging, sales attachment upload and download, the quotation package, and
 * the work-order design upload. Cloudinary was configured correctly the whole
 * time and simply never got reached. That is also why design files would not
 * attach to a work order.
 *
 * The probe is gone. This is an adapter: it knows both shapes and translates.
 * If fileService is renamed, this file fails to import and the process does not
 * start — the right failure, because a storage layer that cannot save is not
 * something to discover when somebody uploads a customer's drawing.
 *
 * ── The two shapes ────────────────────────────────────────────────────────
 *
 * Callers pass flat options: { buffer, filename, mimeType, size, category,
 * entityType, entityId, uploadedBy, folder, notes }.
 *
 * fileService.uploadFile wants a multer-shaped file: { file: { buffer,
 * originalname, mimetype, size }, category, entityType, entityId, user }.
 *
 * Nothing but this file should know that.
 */

/** Everything a caller might reasonably read, under the names they use. */
function normalise(asset) {
  if (!asset) return null;
  const plain = asset.toObject ? asset.toObject() : asset;
  const meta = inferFileMeta({
    originalName: plain.originalName,
    mimeType: plain.mimeType,
    format: plain.format,
  });
  return {
    ...plain,
    _id: plain._id,
    fileId: plain._id,
    filename: plain.originalName,
    name: plain.originalName,
    url: plain.secureUrl,
    secureUrl: plain.secureUrl,
    downloadUrl: plain._id ? `/api/files/${plain._id}/download` : null,
    mimeType: meta.mimeType,
    size: plain.bytes,
    bytes: plain.bytes,
  };
}

/**
 * Stores a buffer and returns the asset.
 *
 * The return is normalised so every caller can read `_id`, `filename`, `url`,
 * `mimeType` and `size` whatever the driver called them — the sales services
 * already assume that shape, and different ones assume different halves of it.
 */
export async function store({
  buffer,
  filename,
  mimeType,
  size,
  category = "general",
  folder,
  entityType,
  entityId,
  uploadedBy,
  user,
  notes,
}) {
  if (!buffer?.length) throw badRequest("The selected file is empty or unreadable (0 bytes). Open or re-export it, then select the saved file again.");
  if (!filename) throw badRequest("A stored file needs a filename.");

  /*
   * Shaped like a multer file because that is what uploadFile validates
   * against. Doing it here keeps uploadFile to one input shape rather than
   * growing a second code path for programmatic callers.
   */
  const file = {
    buffer,
    originalname: filename,
    mimetype: mimeType || "application/octet-stream",
    size: size ?? buffer.length,
  };

  const asset = await uploadFile({
    file,
    /* `folder` is what the older callers pass; `category` is what fileService
       calls the same thing. Accept either rather than making six call sites
       agree on a word. */
    category: category || folder || "general",
    entityType,
    entityId,
    user: user || (uploadedBy ? { _id: uploadedBy } : undefined),
    notes,
  });

  return normalise(asset);
}

/** Metadata only. */
export async function get(fileId) {
  if (!fileId) throw badRequest("No file id given.");
  const asset = await FileAsset.findById(fileId).lean();
  if (!asset) throw notFound("That file is no longer on record.");
  return normalise(asset);
}

/**
 * The bytes.
 *
 * Delegates to `readFileAsset` so Cloudinary signed fallback and PDF verification
 * apply consistently across PDF merging, email attachments, and downloads.
 */
export async function readBuffer(fileId) {
  const { buffer } = await readFileAsset(fileId);
  return buffer;
}

/** Removes the asset from the provider and the record from Mongo. */
export async function remove(fileId, user) {
  return destroyFile(fileId, user);
}

export { validateFile, MAX_BYTES };

export default { store, get, readBuffer, remove, validateFile, MAX_BYTES };
