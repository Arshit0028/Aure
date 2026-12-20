import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { catalogueIsolationEnabled } from '../tenancy/cataloguePolicy.js';
import { Item, MaterialRequest } from '../models/index.js';
import { badRequest, conflict, forbidden } from '../utils/errors.js';
import { withTransaction } from '../config/db.js';
import { homePlant } from '../tenancy/plantScope.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';

// A durable submission receipt works across restarts and concurrent API processes.
// Only a reference and digests are kept. Always read the result through the
// current user's scope rather than replaying an old response body.
const Receipt = mongoose.models.MrpSubmission || mongoose.model('MrpSubmission', new mongoose.Schema({
  _id: String, digest: String, request: mongoose.Schema.Types.ObjectId,
  createdAt: { type: Date, default: Date.now, expires: 7 * 86400 },
}, { versionKey: false }));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function raiseRequisition({ lines, requiredBy }, actor, key) {
  if (!Array.isArray(lines) || !lines.length) throw badRequest('Select at least one line');
  if (key && !/^[a-zA-Z0-9_-]{8,128}$/.test(key)) throw badRequest('Invalid submission reference.');
  const doc = {
    source: 'MRP', createdBy: actor._id, requiredBy,
    lines: lines.map(l => ({ item: l.item, quantity: l.quantity, availableQty: l.free, shortageQty: l.shortage, requiredBy })),
  };
  const save = async (request, session) => {
    // A selection can outlive its workspace. Check catalogue ownership in
    // the active request and transaction before allocating a document number.
    if (catalogueIsolationEnabled()) {
      const ids = [...new Set(doc.lines.map(line => String(line.item)))];
      if (!ids.every(id => mongoose.isObjectIdOrHexString(id))) throw badRequest('Invalid material reference.');
      const visible = await Item.find({ _id: { $in: ids } }).select('_id').session(session).lean();
      if (visible.length !== ids.length) throw forbidden('Recalculate in the working plant before raising this request.');
    }
    const [mr] = await MaterialRequest.create([{ ...doc, _id: request, number: await nextNumber('MaterialRequest') }], { session });
    await recordAudit({ action: 'CREATE', module: 'purchase', entityType: 'MaterialRequest', entityId: mr._id,
      entityNumber: mr.number, actor, message: 'Raised from MRP suggestions' }, session);
    return mr;
  };
  const request = new mongoose.Types.ObjectId();
  if (!key) return save(request, null);
  const _id = hash([actor._id, await homePlant(), key]);
  const digest = hash(doc);
  const replay = async receipt => {
    if (receipt.digest !== digest) throw conflict('The selected items changed. Recalculate before submitting.');
    const existing = await MaterialRequest.findOne({ _id: receipt.request, createdBy: actor._id, source: 'MRP' });
    if (!existing) throw conflict('This submission was recorded. Check the request register before retrying.');
    return existing;
  };
  const previous = await Receipt.findById(_id).lean();
  if (previous) return replay(previous);
  try {
    return await withTransaction(async session => {
      await Receipt.create([{ _id, digest, request }], { session });
      return save(request, session);
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const winner = await Receipt.findById(_id).lean();
    if (!winner) throw error;
    return replay(winner);
  }
}
