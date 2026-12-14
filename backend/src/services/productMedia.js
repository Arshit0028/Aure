import crypto from 'node:crypto';
import { storePrivateBlob, removePrivateBlob, blobBytes } from './privateCloudStorage.js';
export { blobBytes };
import mongoose from 'mongoose';
import { ProductMediaBlob, MEDIA_SLOTS } from '../models/productMedia.js';
import { recordAudit } from './audit.js';
import { badRequest, notFound } from '../utils/errors.js';

/**
 * Uploading, ordering and removing a product's images, datasheets and drawings.
 *
 * The product already had the slots — images[], primaryImage, datasheets[],
 * drawings[], each a reference to FileAsset — and every Product Master screen
 * reads them. Nothing could put a file into them. This fills them, so the hero
 * image, the list thumbnail and the document dots light up with no change to
 * those screens.
 *
 * ── Rules ─────────────────────────────────────────────────────────────────
 *
 *   type is checked by the file's own bytes, not the name or the browser's claim
 *   images: PNG / JPEG ≤ 2 MB (printable on quotation PDFs, which embed them)
 *   datasheets, drawings: PDF / PNG / JPEG ≤ 10 MB
 *   the first image becomes primary; removing the primary promotes the next
 *   an identical file uploaded twice to the same slot is refused
 *
 * Writes to Item go through the driver: the slot fields are on the generic
 * Item endpoint's protected path, and this is their dedicated owner.
 */

const Item = () => mongoose.model('Item');
const FileAsset = () => mongoose.models.FileAsset || null;
const oid = (v) => new mongoose.Types.ObjectId(String(v));

function sniff(buf) {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 4 && buf.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  if(buf.length>=16&&buf.toString('ascii',4,8)==='ftyp'&&buf.readUInt32BE(0)>=16&&buf.readUInt32BE(0)<=buf.length&&['isom','iso2','mp41','mp42','avc1','M4V '].includes(buf.toString('ascii',8,12)))return 'video/mp4';
  return null;
}

/* Relative by default (same origin, or the Vite proxy in development); absolute
   when the API is served from its own host. Same rule as plant logos. */
const mediaUrl = (blobId) => `${(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/media/product/${blobId}`;

async function loadItem(itemId) {
  if (!mongoose.isValidObjectId(itemId)) throw notFound('Product not found');
  const item = await Item().findById(itemId).select('sku name images primaryImage datasheets drawings gtps videos technicalDocuments').lean();
  if (!item) throw notFound('Product not found');
  return item;
}

/** Everything in the three slots, in order, with the primary flagged. */
export async function listMedia(itemId) {
  const item = await loadItem(itemId);
  const ids = Object.keys(MEDIA_SLOTS).flatMap((s) => item[s] || []);
  const blobs = await ProductMediaBlob.find({ item: item._id, detachedAt: null }).select('-data').lean();
  const assets = FileAsset() && ids.length
    ? await FileAsset().collection.find({ _id: { $in: ids.map(oid) } }).project({ filename: 1, url: 1, mimeType: 1, size: 1, createdAt: 1 }).toArray()
    : [];
  const view = (slot) => (item[slot] || []).map((id) => {
    const a = assets.find((x) => String(x._id) === String(id));
    const b = blobs.find((x) => String(x.fileAsset) === String(id));
    return a ? {
      _id: a._id, filename: a.filename, url: MEDIA_SLOTS[slot].private?null:a.url, mimeType: a.mimeType, size: a.size, private:Boolean(MEDIA_SLOTS[slot].private), bundleEligible:Boolean(b),
      uploadedAt: b?.createdAt || a.createdAt, primary: slot === 'images' && String(item.primaryImage) === String(a._id),
    } : null;
  }).filter(Boolean);
  return Object.fromEntries(Object.keys(MEDIA_SLOTS).map(slot=>[slot,view(slot)]));
}

export async function uploadMedia(itemId, slot, file, actor) {
  const rule = MEDIA_SLOTS[slot];
  if (!rule) throw badRequest(`Unknown slot "${slot}". Use a supported product media category.`);
  if (!file?.buffer?.length) throw badRequest('No file received. Attach it in the "file" field.');
  const item = await loadItem(itemId);

  const mimeType = sniff(file.buffer);
  if (!mimeType || !rule.mime.includes(mimeType)) {
    throw badRequest(`${rule.label}s must be ${rule.mime.map((m) => m.split('/')[1].toUpperCase()).join(', ')}.${slot === 'images' ? ' (PNG/JPEG print on quotation PDFs; WebP and HEIC do not.)' : ''}`);
  }
  if (file.buffer.length > rule.maxBytes) throw badRequest(`${rule.label}s are limited to ${rule.maxBytes / 1024 / 1024} MB.`);

  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
  if (await ProductMediaBlob.exists({ item: item._id, slot, sha256, detachedAt: null })) {
    throw badRequest(`That exact file is already in ${item.sku}'s ${slot}.`);
  }

  const fileName = String(file.originalname || `${slot}`).replace(/[^\w.\- ]+/g, '_').slice(0, 200);
  const cloudinaryBlob = await storePrivateBlob(file.buffer, 'product-media', { fileName, mimeType });
  let blob;
  try {
    blob = await ProductMediaBlob.create({ item: item._id, slot, fileName, mimeType, size: file.buffer.length, sha256, ...(cloudinaryBlob ? { cloudinaryBlob } : { data: file.buffer }), uploadedBy: actor?._id });
  } catch (error) { if (cloudinaryBlob) await removePrivateBlob(cloudinaryBlob).catch(() => {}); throw error; }

  /* The FileAsset the product screens populate. Written through the driver:
     its own schema belongs to the upload module, whose required fields differ
     by storage provider. */
  const assetId = new mongoose.Types.ObjectId();
  if (FileAsset()) {
    await FileAsset().collection.insertOne({
      _id: assetId, filename: fileName, originalName: file.originalname, url: rule.private?`${(process.env.PUBLIC_API_URL||'').replace(/\/$/,'')}/api/design/library/${item._id}/files/${assetId}`:mediaUrl(blob._id), mimeType,
      size: file.buffer.length, provider: cloudinaryBlob ? 'cloudinary-private' : 'database', storageKey: String(blob._id),
      entityType: 'Item', entityId: item._id, purpose: slot, uploadedBy: actor?._id || null,
      createdAt: new Date(), updatedAt: new Date(),
    });
  }
  await ProductMediaBlob.updateOne({ _id: blob._id }, { $set: { fileAsset: assetId } });

  const update = { $push: { [slot]: assetId } };
  if (slot === 'images' && !item.primaryImage) update.$set = { primaryImage: assetId };
  await Item().collection.updateOne({ _id: item._id }, update);

  await recordAudit({
    action: 'UPLOAD', module: 'inventory', entityType: 'Item', entityId: item._id, entityNumber: item.sku, actor,
    message: `${rule.label} uploaded: ${fileName} (${Math.round(file.buffer.length / 1024)} KB)`,
  }).catch(() => {});
  return listMedia(item._id);
}

export async function setPrimaryImage(itemId, assetId, actor) {
  const item = await loadItem(itemId);
  if (!(item.images || []).some((id) => String(id) === String(assetId))) throw notFound('That image is not on this product.');
  await Item().collection.updateOne({ _id: item._id }, { $set: { primaryImage: oid(assetId) } });
  await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityId: item._id, entityNumber: item.sku, actor, message: 'Primary image changed' }).catch(() => {});
  return listMedia(item._id);
}

export async function removeMedia(itemId, assetId, actor) {
  const item = await loadItem(itemId);
  const slot = Object.keys(MEDIA_SLOTS).find((s) => (item[s] || []).some((id) => String(id) === String(assetId)));
  if (!slot) throw notFound('That file is not on this product.');

  const update = { $pull: { [slot]: oid(assetId) } };
  if (slot === 'images' && String(item.primaryImage) === String(assetId)) {
    const next = (item.images || []).find((id) => String(id) !== String(assetId));
    update.$set = { primaryImage: next ? oid(next) : null };
  }
  await Item().collection.updateOne({ _id: item._id }, update);
  /* Detached, not deleted. Quotations and orders snapshot the image url when
     a line is added; an issued document must not lose its picture because the
     master changed afterwards. The bytes and the FileAsset stay. */
  const blob = await ProductMediaBlob.findOneAndUpdate({ fileAsset: assetId }, { $set: { detachedAt: new Date(), detachedBy: actor?._id } })
    .select('fileName').lean();
  await recordAudit({
    action: 'DELETE', module: 'inventory', entityType: 'Item', entityId: item._id, entityNumber: item.sku, actor,
    message: `${MEDIA_SLOTS[slot].label} removed: ${blob?.fileName || assetId}`,
  }).catch(() => {});
  return listMedia(item._id);
}

export async function readBlob(blobId) {
  if (!mongoose.isValidObjectId(blobId)) return null;
  return ProductMediaBlob.findById(blobId).lean();
}

export default { listMedia, uploadMedia, setPrimaryImage, removeMedia, readBlob };
