import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;

/**
 * A component as a panel BOQ / quotation cost sheet writes it ("6A, 10kA 1P MCB - Control",
 * make "SIEMENS/SCHNEIDER") and the Store Master item it is (round 114). Matched once — by hand
 * or by creating the item — and remembered, so the next order that writes it the same way is
 * matched without asking. `key` is the description and make, normalised (services/panelBoq.js
 * materialKey). Changing the item of a key changes it for the BOMs made after, never for BOMs
 * already made.
 */
export const MaterialAlias = model('MaterialAlias', makeSchema({
  key: { type: String, required: true, unique: true },
  description: String,
  make: String,
  unit: String,
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true, index: true },
  itemSku: String,
  itemName: String,
  /** MATCHED: chosen from the Store Master · CREATED: the item was created from this line. */
  source: { type: String, enum: ['MATCHED', 'CREATED'], default: 'MATCHED' },
  setBy: { type: Schema.Types.ObjectId, ref: 'User' },
  setByName: String,
  setAt: Date,
  /** Where it was first matched (an order number), for the history. */
  firstSeenOn: String,
}));
