import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { storePrivateBlob, readPrivateBlob, removePrivateBlob } from '../../services/privateCloudStorage.js';
import documentStore from '../../services/documents/documentStore.js';
import { inspectFile, sanitizeFileName } from '../../services/documents/fileInspection.js';
import { scanBuffer } from '../../services/documents/malwareScan.js';
import { readFileAsset } from '../../services/fileService.js';
import { BusinessDocument } from '../../models/businessDocument.js';
import { NationalProjectDocument } from '../../models/nationalProject.js';
import { FileAsset } from '../../models/file.js';

/**
 * Durable, checksum-verified file storage for the Enterprise Finance Portal.
 *
 * - Direct Finance Vault uploads are inspected with magic-byte verification
 *   (`fileInspection.js`), optionally malware-scanned (`malwareScan.js`),
 *   hashed with SHA-256, and persisted to authenticated private Cloudinary
 *   storage or MongoDB GridFS (`finance_vault_files`).
 * - Synced references (`BUSINESS_DOCUMENT`, `NATIONAL_PROJECT_DOCUMENT`,
 *   `FILE_ASSET`) NEVER duplicate binary bytes; instead they stream directly
 *   from their canonical source store and verify SHA-256 integrity on read.
 */

const VAULT_BUCKET = 'finance_vault_files';
const CLOUD_COLL = 'finance_vault_cloud_files';
const PROJECT_BUCKET = 'national_project_files';
const MAX_VAULT_BYTES = 32 * 1024 * 1024;
const INLINE_PREVIEW_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);

let vaultBucket = null;
let vaultBucketDb = null;

function getBucket(name = VAULT_BUCKET) {
  const db = mongoose.connection?.db;
  if (!db) {
    throw Object.assign(new Error('Finance storage is unavailable (database not connected).'), { status: 503, statusCode: 503, expose: true });
  }
  if (name === VAULT_BUCKET) {
    if (!vaultBucket || vaultBucketDb !== db) {
      vaultBucket = new mongoose.mongo.GridFSBucket(db, { bucketName: VAULT_BUCKET });
      vaultBucketDb = db;
    }
    return vaultBucket;
  }
  return new mongoose.mongo.GridFSBucket(db, { bucketName: name });
}

export function isInlinePreviewable(mimeType) {
  return INLINE_PREVIEW_MIMES.has(String(mimeType || '').toLowerCase());
}

/** Validates, scans, hashes and persists a direct Finance Vault upload. */
export async function storeVaultUpload({ buffer, originalName, metadata = {} }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw Object.assign(new Error('Uploaded file is empty.'), { status: 400, statusCode: 400, expose: true, code: 'EMPTY_FILE' });
  }
  if (buffer.length > MAX_VAULT_BYTES) {
    throw Object.assign(new Error(`File exceeds maximum size of ${Math.round(MAX_VAULT_BYTES / 1048576)} MB.`), { status: 413, statusCode: 413, expose: true, code: 'FILE_TOO_LARGE' });
  }

  const inspection = inspectFile(buffer, {
    fileName: originalName || 'document',
    allowLegacyOffice: process.env.DOCUMENTS_ALLOW_LEGACY_OFFICE === 'true',
  });
  if (!inspection.ok) {
    throw Object.assign(new Error(inspection.reason || 'Unsupported or unsafe file format.'), { status: 400, statusCode: 400, expose: true, code: inspection.code || 'BAD_FILE' });
  }

  const scan = await scanBuffer(buffer);
  if (scan && scan.clean === false) {
    throw Object.assign(new Error('File failed security malware scan and was rejected.'), { status: 422, statusCode: 422, expose: true, code: 'MALWARE_DETECTED' });
  }

  const safeName = sanitizeFileName(originalName || `finance.${inspection.type.ext}`, inspection.type.ext);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  const cloud = await storePrivateBlob(buffer, 'finance-vault', { fileName: safeName, mimeType: inspection.type.mime });
  if (cloud) {
    const id = new mongoose.Types.ObjectId();
    try {
      await mongoose.connection.db.collection(CLOUD_COLL).insertOne({
        _id: id,
        filename: safeName,
        length: buffer.length,
        metadata: { ...metadata, mimeType: inspection.type.mime, sha256, size: buffer.length },
        cloud,
        createdAt: new Date(),
      });
      return {
        id,
        storage: 'cloudinary',
        publicId: cloud.publicId,
        name: safeName,
        originalName: String(originalName || safeName).slice(0, 255),
        mimeType: inspection.type.mime,
        ext: inspection.type.ext,
        bytes: buffer.length,
        sha256,
        flags: inspection.flags || [],
        verifiedAt: new Date(),
      };
    } catch (err) {
      await removePrivateBlob(cloud).catch(() => {});
      throw err;
    }
  }

  const b = getBucket(VAULT_BUCKET);
  const id = await new Promise((resolve, reject) => {
    const upload = b.openUploadStream(safeName, {
      metadata: { ...metadata, mimeType: inspection.type.mime, sha256, size: buffer.length },
    });
    upload.once('error', reject);
    upload.once('finish', () => resolve(upload.id));
    upload.end(buffer);
  });

  return {
    id,
    storage: 'gridfs',
    publicId: null,
    name: safeName,
    originalName: String(originalName || safeName).slice(0, 255),
    mimeType: inspection.type.mime,
    ext: inspection.type.ext,
    bytes: buffer.length,
    sha256,
    flags: inspection.flags || [],
    verifiedAt: new Date(),
  };
}

/** Compensating cleanup ONLY if FinanceDocument metadata write fails right after upload. */
export async function removeVaultOrphan(id, storage) {
  try {
    const oid = new mongoose.Types.ObjectId(String(id));
    if (storage === 'cloudinary') {
      const coll = mongoose.connection.db.collection(CLOUD_COLL);
      const row = await coll.findOne({ _id: oid });
      if (row) {
        await removePrivateBlob(row.cloud);
        await coll.deleteOne({ _id: oid });
      }
    } else if (storage === 'gridfs') {
      await getBucket(VAULT_BUCKET).delete(oid);
    }
  } catch { /* best-effort orphan cleanup */ }
}

async function readGridFsBuffer(bucketName, id) {
  const oid = new mongoose.Types.ObjectId(String(id));
  const chunks = [];
  for await (const chunk of getBucket(bucketName).openDownloadStream(oid)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Reads bytes for any FinanceDocument (direct vault upload OR synced reference)
 * and strictly verifies SHA-256 checksum integrity before returning bytes.
 */
export async function readFinanceDocumentBytes(doc, { verifyChecksum = true } = {}) {
  if (!doc) throw Object.assign(new Error('Finance document not found.'), { status: 404, statusCode: 404, expose: true });

  let buffer = null;
  const sourceKind = doc.sourceKind;
  const storageId = doc.file?.storageId;

  if (sourceKind === 'FINANCE_VAULT') {
    const oid = new mongoose.Types.ObjectId(String(storageId || doc.sourceId));
    const cloud = await mongoose.connection.db.collection(CLOUD_COLL).findOne({ _id: oid });
    if (cloud) {
      buffer = await readPrivateBlob(cloud.cloud);
    } else {
      buffer = await readGridFsBuffer(VAULT_BUCKET, oid);
    }
  } else if (sourceKind === 'BUSINESS_DOCUMENT') {
    const bd = await BusinessDocument.findById(doc.sourceId)
      .setOptions({ skipPlantScope: true, skipDivisionScope: true })
      .select('file plant')
      .lean();
    if (!bd?.file?.id) {
      throw Object.assign(new Error('Referenced Sales Order business document is missing from storage.'), { status: 404, statusCode: 404, expose: true, code: 'SOURCE_MISSING' });
    }
    if (String(bd.plant) !== String(doc.plant)) {
      throw Object.assign(new Error('Cross-plant source document reference denied.'), { status: 403, statusCode: 403, expose: true, code: 'PLANT_MISMATCH' });
    }
    buffer = await documentStore.readFile(bd.file.id);
  } else if (sourceKind === 'NATIONAL_PROJECT_DOCUMENT') {
    const pd = await NationalProjectDocument.findById(doc.sourceId)
      .setOptions({ skipPlantScope: true })
      .select('+content +gridfsId plant bytes checksum')
      .lean();
    if (!pd) {
      throw Object.assign(new Error('Referenced National Project document is missing from storage.'), { status: 404, statusCode: 404, expose: true, code: 'SOURCE_MISSING' });
    }
    if (String(pd.plant) !== String(doc.plant)) {
      throw Object.assign(new Error('Cross-plant project document reference denied.'), { status: 403, statusCode: 403, expose: true, code: 'PLANT_MISMATCH' });
    }
    if (pd.content && Buffer.isBuffer(pd.content)) {
      buffer = pd.content;
    } else if (pd.content?.buffer) {
      buffer = Buffer.from(pd.content.buffer);
    } else if (pd.gridfsId) {
      buffer = await readGridFsBuffer(PROJECT_BUCKET, pd.gridfsId);
    } else {
      throw Object.assign(new Error('Project document binary payload unavailable.'), { status: 404, statusCode: 404, expose: true, code: 'SOURCE_MISSING' });
    }
  } else if (sourceKind === 'FILE_ASSET') {
    const asset = await FileAsset.findById(doc.sourceId).lean();
    if (!asset) {
      throw Object.assign(new Error('Referenced file asset is missing from storage.'), { status: 404, statusCode: 404, expose: true, code: 'SOURCE_MISSING' });
    }
    const read = await readFileAsset(asset);
    buffer = read?.buffer || null;
  }

  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw Object.assign(new Error('Unable to read financial document bytes from storage.'), { status: 502, statusCode: 502, expose: true, code: 'STORAGE_READ_FAILED' });
  }

  const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (verifyChecksum && doc.file?.sha256 && /^[a-f0-9]{64}$/.test(doc.file.sha256) && actualSha256 !== doc.file.sha256) {
    throw Object.assign(
      new Error(`Document integrity check failed (SHA-256 mismatch for ${doc.title}). Contact an administrator immediately.`),
      { status: 500, statusCode: 500, expose: true, code: 'CHECKSUM_MISMATCH' },
    );
  }

  return {
    buffer,
    sha256: actualSha256,
    bytes: buffer.length,
    mimeType: doc.file?.mimeType || 'application/octet-stream',
    fileName: doc.file?.name || `${doc.title || 'document'}.${doc.file?.ext || 'bin'}`,
    inlineSafe: isInlinePreviewable(doc.file?.mimeType),
  };
}

export default {
  isInlinePreviewable,
  storeVaultUpload,
  removeVaultOrphan,
  readFinanceDocumentBytes,
};
