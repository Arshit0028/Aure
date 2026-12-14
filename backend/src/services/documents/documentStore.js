import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Readable } from 'node:stream';
import { storePrivateBlob, readPrivateBlob, removePrivateBlob } from '../privateCloudStorage.js';

/**
 * Private storage for business documents (customer POs, enquiry files), in
 * MongoDB GridFS.
 *
 * Why not Cloudinary or the local upload folder used elsewhere:
 *   - Both hand out URLs. Cloudinary's default delivery URLs are public, and
 *     /api/files/local is served by express.static ahead of authentication.
 *     A customer's PO, with their prices, must not be one leaked link away.
 *   - Here the bytes have no URL at all. The only way out is the document
 *     register's download route, which checks the user, the plant and the
 *     record every time.
 *   - It is in the database, so it is in every database backup, and a server
 *     move or container restart cannot orphan it.
 *
 * GridFS chunks files (255 KB), so the 16 MB document limit does not apply,
 * and downloads stream rather than load whole files into memory.
 *
 * Files are write-once. Nothing in the application deletes them: a voided or
 * superseded document keeps its file, because "what did the customer send us"
 * must stay answerable. Only removeOrphan() deletes, for a file whose register
 * record failed to save a moment after the upload.
 */

const BUCKET = 'business_document_files';

let bucket = null;
let bucketDb = null;

function getBucket() {
  const db = mongoose.connection?.db;
  if (!db) {
    throw Object.assign(new Error('Document storage is not ready (database not connected).'), { status: 503, statusCode: 503, expose: true });
  }
  if (!bucket || bucketDb !== db) {
    bucket = new mongoose.mongo.GridFSBucket(db, { bucketName: BUCKET });
    bucketDb = db;
  }
  return bucket;
}

/**
 * Stores bytes; resolves to { id, size, sha256 }.
 * `metadata` is stored with the file for forensics (who, which record) — it is
 * never used for access decisions.
 */
export async function putFile({ buffer, fileName, mimeType, metadata = {} }) {
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const b = getBucket();
  const cloud = await storePrivateBlob(buffer, 'business-documents', { fileName, mimeType });
  if (cloud) {
    const id = new mongoose.Types.ObjectId();
    try {
      await mongoose.connection.db.collection('business_document_cloud_files').insertOne({ _id: id, filename: fileName, length: buffer.length, metadata: { ...metadata, mimeType, sha256, size: buffer.length }, cloud });
      return { id, size: buffer.length, sha256, storage: 'cloudinary' };
    } catch (error) { await removePrivateBlob(cloud).catch(() => {}); throw error; }
  }
  return new Promise((resolve, reject) => {
    const upload = b.openUploadStream(fileName, {
      metadata: { ...metadata, mimeType, sha256, size: buffer.length },
    });
    upload.once('error', reject);
    upload.once('finish', () => resolve({ id: upload.id, size: buffer.length, sha256, storage: 'gridfs' }));
    upload.end(buffer);
  });
}

/** A readable stream of the file. Errors (missing chunks) surface on the stream. */
export function openFile(id, { start, end } = {}) {
  const opts = {};
  if (Number.isInteger(start)) opts.start = start;
  if (Number.isInteger(end)) opts.end = end;
  return Readable.from((async function* () {
    const oid = new mongoose.Types.ObjectId(String(id));
    const cloud = await mongoose.connection.db.collection('business_document_cloud_files').findOne({ _id: oid });
    if (cloud) {
      const buffer = await readPrivateBlob(cloud.cloud);
      yield buffer.subarray(opts.start ?? 0, opts.end ?? buffer.length);
      return;
    }
    for await (const chunk of getBucket().openDownloadStream(oid, opts)) yield chunk;
  })(), { objectMode: false });
}

/** The GridFS file record, or null. */
export async function fileInfo(id) {
  if (!mongoose.isValidObjectId(String(id))) return null;
  const cloud = await mongoose.connection.db.collection('business_document_cloud_files').findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
  if (cloud) return cloud;
  const [f] = await getBucket().find({ _id: new mongoose.Types.ObjectId(String(id)) }).limit(1).toArray();
  return f || null;
}

/** Whole file as a Buffer — for internal consumers (PDF merge, e-mail). */
export async function readFile(id) {
  const chunks = [];
  for await (const c of openFile(id)) chunks.push(c);
  return Buffer.concat(chunks);
}

/** Compensating delete: ONLY for a file whose register record never got written. */
export async function removeOrphan(id) {
  try {
    const oid = new mongoose.Types.ObjectId(String(id));
    const coll = mongoose.connection.db.collection('business_document_cloud_files');
    const file = await coll.findOne({ _id: oid });
    if (file) { await removePrivateBlob(file.cloud); await coll.deleteOne({ _id: oid }); }
    else await getBucket().delete(oid);
  } catch { /* leave metadata available if cleanup failed */ }
}

export const BUCKET_NAME = BUCKET;
export default { putFile, openFile, fileInfo, readFile, removeOrphan, BUCKET_NAME };
