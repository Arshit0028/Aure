import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;

/**
 * A phone that has asked to be told.
 *
 * One row per install, keyed by the FCM registration token. The token is the
 * identity: it is issued by Google to that app on that device, it survives a
 * sign-out, and it changes on reinstall or when Google rotates it. So the
 * token is unique and the owner is a field on it — the same phone handed to a
 * different person re-registers the same token against the new user, and the
 * old row is gone rather than quietly still buzzing for someone who no longer
 * holds the phone.
 *
 * `enabled` is the app's own on/off switch, per device rather than per person:
 * "stop buzzing *this* phone" is what people actually mean, and someone with
 * a phone and a tablet can silence one without losing the other. Android's own
 * per-app setting sits on top of it and we never see that one, which is why
 * `failureCount` matters: a phone that has uninstalled, or revoked the
 * permission, starts failing, and the send path deletes it rather than letting
 * the table fill with ghosts.
 */
export const PushDevice = model('PushDevice', makeSchema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  token: { type: String, required: true, unique: true, trim: true },
  platform: { type: String, enum: ['android', 'ios', 'web'], default: 'android' },
  appId: { type: String, trim: true },
  enabled: { type: Boolean, default: true },
  lastSeenAt: { type: Date, default: Date.now },
  failureCount: { type: Number, default: 0 },
}));

export default { PushDevice };
