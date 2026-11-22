import mongoose from 'mongoose';
import { logger } from '../../config/logger.js';
import { pushWorthy, sendToTokens } from './fcm.js';

/**
 * Rows in, phones buzzed.
 *
 * Sits between the notification store and the FCM transport so neither has to
 * know about the other: the store keeps being the one place a notification is
 * written, and `fcm.js` keeps being a thing you can hand a row and some tokens.
 *
 * Nothing in here throws. It is called without `await` from the write path, so
 * a rejection would be an unhandled one and, worse, a slow Google would add its
 * latency to confirming a sales order.
 */

const devices = () => mongoose.models.PushDevice;

/**
 * Pure. Tested. One send per (recipient, row) — a person with two phones gets
 * one call carrying both their tokens, not two calls.
 */
export function groupByRecipient(rows = []) {
  const byUser = new Map();
  for (const row of rows) {
    if (!row?.recipient || !pushWorthy(row)) continue;
    const id = String(row.recipient);
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id).push(row);
  }
  return byUser;
}

export async function pushNotifications(rows = []) {
  const PushDevice = devices();
  if (!PushDevice) return { sent: 0, pruned: 0 };

  const byUser = groupByRecipient(rows);
  if (!byUser.size) return { sent: 0, pruned: 0 };

  let sent = 0;
  let pruned = 0;
  try {
    const found = await PushDevice.find({
      user: { $in: [...byUser.keys()] },
      enabled: true,
    }).select('user token').lean();
    if (!found.length) return { sent: 0, pruned: 0 };

    const tokensOf = new Map();
    for (const d of found) {
      const id = String(d.user);
      if (!tokensOf.has(id)) tokensOf.set(id, []);
      tokensOf.get(id).push(d.token);
    }

    const allDead = new Set();
    for (const [userId, userRows] of byUser) {
      const tokens = tokensOf.get(userId);
      if (!tokens?.length) continue;
      for (const row of userRows) {
        const res = await sendToTokens(row, tokens);
        sent += res.sent;
        for (const t of res.dead) allDead.add(t);
      }
    }

    if (allDead.size) {
      /* An uninstalled phone, or a token Google rotated. Keeping it would mean
         retrying it forever and counting a failure every time. */
      const { deletedCount } = await PushDevice.deleteMany({ token: { $in: [...allDead] } });
      pruned = deletedCount || 0;
      logger.info({ pruned }, '[push] pruned devices that no longer exist');
    }
  } catch (err) {
    logger.warn({ err }, '[push] fan-out failed — the bell and the e-mail still went');
  }
  return { sent, pruned };
}

export default { pushNotifications, groupByRecipient };
