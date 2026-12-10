import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

/*
 * Employee record access set to "own records" for Sales: the bell's history and unread counts must still
 * show the notifications about the person's own orders, and hide the ones about somebody else's. The
 * history filter is a $lookup pipeline, and a $lookup reads its `let` variables as $$name. Written with a
 * single $, the join never matched, so the person's own notifications vanished from history while new
 * ones still arrived live.
 *
 * Needs a real database (an aggregation cannot be stubbed meaningfully). It runs when one is configured
 * and skips otherwise. It writes only rows with fresh ids and removes them again.
 */
const URI = process.env.MONGO_URI || process.env.MONGODB_URI;

test('restricted history keeps own-record notifications and hides others', async (t) => {
  if (!URI) return t.skip('no MONGO_URI — needs a real database for the aggregation');
  // The fixture must never be inserted into a live ERP database.
  if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/[\w-]*(?:ci|test|scratch)[\w-]*(?:\?|$)/i.test(URI)) throw new Error('Notification history integration requires a local CI/test/scratch database.');
  try { await mongoose.connect(URI, { serverSelectionTimeoutMS: 4000 }); }
  catch { return t.skip('MongoDB not reachable'); }
  const O = () => new mongoose.Types.ObjectId();
  const made = [];
  const put = async (model, docs) => {
    const c = model.collection ?? mongoose.connection.db.collection(model);
    await c.insertMany(docs);
    made.push([c, docs.map((d) => d._id)]);
  };
  try {
    await import('../../src/models/index.js');
    await import('../../src/models/salesCrm.js');
    const { notificationVisibilityStages, visibleUnread } = await import('../../src/services/notifications/recordAccess.js');
    const N = mongoose.models.SalesNotification || mongoose.models.Notification;
    const { SalesOrder, ApprovalRequest } = mongoose.models;

    const role = { _id: O(), code: `T_SALES_${Date.now()}`, permissions: ['sales.read', 'sales.create', 'sales.update'] };
    const me = { _id: O(), name: 'Record scope test', email: `scope-${Date.now()}@test.local`, roles: [role._id], isActive: true };
    const other = { _id: O(), name: 'Someone else', email: `other-${Date.now()}@test.local`, roles: [role._id], isActive: true };
    await put('roles', [role]);
    await put('users', [me, other]);
    await put('employeevisibility', [{ _id: me._id, levels: { sales: 'OWN' } }]);

    const mine = { _id: O(), number: `SO/T/${Date.now()}/1`, owner: me._id };
    const theirs = { _id: O(), number: `SO/T/${Date.now()}/2`, owner: other._id };
    await put(SalesOrder, [mine, theirs]);
    const apMine = { _id: O(), entityType: 'SalesOrder', entityId: mine._id, status: 'PENDING' };
    const apTheirs = { _id: O(), entityType: 'SalesOrder', entityId: theirs._id, status: 'PENDING' };
    await put(ApprovalRequest, [apMine, apTheirs]);

    const row = (title, entityType, entityId, module = 'sales') => ({ _id: O(), recipient: me._id, type: 'INFO', title, module, entityType, entityId, isRead: false, createdAt: new Date() });
    await put(N, [
      row('my order', 'SalesOrder', mine._id),
      row('their order', 'SalesOrder', theirs._id),
      row('approval on my order', 'ApprovalRequest', apMine._id),
      row('approval on their order', 'ApprovalRequest', apTheirs._id),
      row('a goods receipt', 'Grn', O(), 'store'),
    ]);

    const stages = await notificationVisibilityStages(me._id);
    const seen = (await N.aggregate([{ $match: { recipient: me._id } }, ...stages])).map((r) => r.title).sort();
    assert.deepEqual(seen, ['a goods receipt', 'approval on my order', 'my order']);

    const unread = Object.fromEntries((await visibleUnread(N, me._id)).map((r) => [r._id, r.count]));
    assert.deepEqual(unread, { sales: 2, store: 1 });
  } finally {
    for (const [c, ids] of made) await c.deleteMany({ _id: { $in: ids } }).catch(() => {});
    await mongoose.disconnect();
  }
});
