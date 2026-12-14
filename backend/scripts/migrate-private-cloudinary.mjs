/**
 * Read-only by default. Explicit --apply + --backup-confirmed enables migration.
 * Run from backend with the intended database and Cloudinary configuration.
 * Copies only verified private originals. Original database bytes remain as rollback evidence.
 * Never touches business identities, historical versions, approvals or attachment URLs.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { env, isCloudinaryConfigured } from '../src/config/env.js';
import { storePrivateBlob, readPrivateBlob, removePrivateBlob, blobBytes } from '../src/services/privateCloudStorage.js';

const apply = process.argv.includes('--apply');
if (apply && (!process.argv.includes('--backup-confirmed') || !isCloudinaryConfigured())) {
  throw new Error('Apply requires a verified database backup, --backup-confirmed and Cloudinary credentials.');
}
const dbConn = await mongoose.createConnection(env.mongoUri, { serverSelectionTimeoutMS: 15000 }).asPromise();
const db = dbConn.db;
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const verify = (b, size, sha) => {
  if (!Buffer.isBuffer(b) || b.length !== size || !/^[a-f0-9]{64}$/.test(sha || '') || hash(b) !== sha) throw new Error('Original size/checksum mismatch');
};
const stats = { checked: 0, ready: 0, migrated: 0, alreadyCloud: 0, failed: 0 };
async function attempt(fn) {
  stats.checked++;
  try { await fn(); } catch { stats.failed++; }
}
try {
  const docs = db.collection('business_documents');
  const cloud = db.collection('business_document_cloud_files');
  const bucket = new mongoose.mongo.GridFSBucket(db, { bucketName: 'business_document_files' });
  for await (const group of docs.aggregate([
    { $match: { 'file.storage': 'gridfs' } },
    { $group: { _id: '$file.id', sizes: { $addToSet: '$file.size' }, hashes: { $addToSet: '$file.sha256' } } },
  ])) await attempt(async () => {
    if (!group._id || group.sizes.length !== 1 || group.hashes.length !== 1) throw new Error('Conflicting references');
    const [size] = group.sizes, [sha] = group.hashes;
    if (!Number.isSafeInteger(size) || size < 1 || size > 25 * 1024 * 1024) throw new Error('Invalid size');
    const original = await db.collection('business_document_files.files').findOne({ _id: group._id });
    if (!original || original.length !== size || original.metadata?.sha256 !== sha) throw new Error('Missing or inconsistent GridFS metadata');
    const chunks = []; let total = 0;
    for await (const part of bucket.openDownloadStream(group._id)) {
      total += part.length; if (total > size) throw new Error('Oversized GridFS stream'); chunks.push(part);
    }
    const bytes = Buffer.concat(chunks); verify(bytes, size, sha);
    stats.ready++;
    if (!apply) return;
    const existing = await cloud.findOne({ _id: group._id });
    if (existing) {
      verify(await readPrivateBlob(existing.cloud), size, sha);
    } else {
      const ref = await storePrivateBlob(bytes, 'business-documents', { fileName: original.filename, mimeType: original.metadata?.mimeType });
      if (!ref) throw new Error('Cloudinary unavailable');
      try {
        await cloud.insertOne({ _id: group._id, filename: original.filename, length: size, metadata: original.metadata, cloud: ref });
      } catch (err) {
        // An ambiguous database result may have committed: never delete the cloud copy blindly.
        const saved = await cloud.findOne({ _id: group._id });
        if (saved && saved.cloud?.publicId !== ref.publicId) await removePrivateBlob(ref).catch(() => {});
        throw err;
      }
    }
    await docs.updateMany({ 'file.id': group._id, 'file.storage': 'gridfs', 'file.size': size, 'file.sha256': sha }, { $set: { 'file.storage': 'cloudinary' } });
    stats.migrated++;
  });
  for (const [collection, category] of [['product_media_blobs','product-media'], ['brand_assets','company-brand'], ['plant_brand_assets','plant-brand']]) {
    const coll = db.collection(collection);
    for await (const record of coll.find({ 'cloudinaryBlob.publicId': { $exists: false } })) await attempt(async () => {
      const bytes = await blobBytes(record);
      verify(bytes, record.size, record.sha256);
      stats.ready++;
      if (!apply) return;
      const ref = await storePrivateBlob(bytes, category, { fileName: record.fileName, mimeType: record.mimeType });
      if (!ref) throw new Error('Cloudinary unavailable');
      const result = await coll.updateOne({ _id: record._id, sha256: record.sha256, 'cloudinaryBlob.publicId': { $exists: false } }, { $set: { cloudinaryBlob: ref } });
      if (result.modifiedCount !== 1) {
        await removePrivateBlob(ref).catch(() => {});
        throw new Error('Concurrent change; retry');
      }
      // FileAsset remains an ERP delivery URL; change only its provider marker.
      if (collection === 'product_media_blobs' && record.fileAsset) {
        await db.collection('fileassets').updateOne({ _id: record.fileAsset, storageKey: String(record._id), provider: 'database' }, { $set: { provider: 'cloudinary-private' } });
      }
      stats.migrated++;
    });
  }
  const local = await db.collection('fileassets').countDocuments({ provider: 'local' });
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', ...stats, localRecordsRequiringOriginals: local, originalsRetained: true }));
  if (stats.failed) process.exitCode = 1;
} finally {
  await dbConn.close();
}
