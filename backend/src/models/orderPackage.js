import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;

/**
 * The order package: everything engineered for one customer's sales-order line,
 * under one reference.
 *
 *   PKG/2026/00031-1   ← sales order SO/2026/00031, line 1
 *     BOM & Design package   the BOM(s) and drawing(s) this order is built to
 *     WO package             the work order(s) raised to build it
 *
 * Why one document and not two: the request was for a BOM & Design package and
 * a matching WO package carrying the same reference. Two collections sharing a
 * string would be two things that can disagree — a WO package pointing at a BOM
 * the design side no longer lists. One document with two faces cannot.
 *
 * What it does not do is hold copies. A BOM, a design revision and a work order
 * each stay the single record they always were; the package holds references
 * and the history of how they came to be in it. Membership is also read back
 * from the work orders themselves (services/orderPackages.js view), so a BOM a
 * work order is actually built to is always shown in its package, even if it
 * reached the work order by a path that never touched the package.
 *
 * Why it exists: designs used to be keyed on the product, so every customer's
 * drawing became a revision of one shared package — and approving customer B's
 * drawing moved customer A's work orders onto it. The package is the boundary
 * that stops that: an order's drawings belong to the order.
 */

const SOURCES = [
  'LIBRARY',   // an approved BOM / design picked from the product's library
  'ORDER',     // made for this order (uploaded on its work order or its inquiry)
  'REVISION',  // a revision of one already in the package
  'INQUIRY',   // settled by Design on the order inquiry the line was converted from
  'INHERITED', // taken from the line's first work order when a split was raised
  'BACKFILL',  // recorded from the work orders when packages were introduced
];

const bomEntry = new Schema({
  bom: { type: Schema.Types.ObjectId, ref: 'Bom', required: true },
  role: { type: String, enum: ['PRIMARY', 'ALTERNATE'], default: 'PRIMARY' },
  source: { type: String, enum: SOURCES, default: 'LIBRARY' },
  derivedFrom: { type: Schema.Types.ObjectId, ref: 'Bom' },
  note: String,
  addedAt: { type: Date, default: Date.now },
  addedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  addedByName: String,
}, { _id: true });

const designEntry = new Schema({
  package: { type: Schema.Types.ObjectId, ref: 'DesignPackage', required: true },
  role: { type: String, enum: ['PRIMARY', 'SUPPORTING'], default: 'PRIMARY' },
  source: { type: String, enum: SOURCES, default: 'LIBRARY' },
  /* The library drawing an order-specific design was started from. */
  derivedFrom: {
    package: { type: Schema.Types.ObjectId, ref: 'DesignPackage' },
    revision: { type: Schema.Types.ObjectId, ref: 'DesignRevision' },
    revisionNo: String,
  },
  note: String,
  addedAt: { type: Date, default: Date.now },
  addedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  addedByName: String,
}, { _id: true });

const event = new Schema({
  at: { type: Date, default: Date.now },
  by: { type: Schema.Types.ObjectId, ref: 'User' },
  byName: String,
  kind: { type: String, enum: ['CREATED', 'BOM', 'DESIGN', 'WORK_ORDER', 'NOTE'], default: 'NOTE' },
  text: String,
}, { _id: false });

const schema = makeSchema({
  ref: { type: String, required: true, unique: true },
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', required: true, index: true },
  salesOrderNumber: { type: String, index: true },
  salesOrderLine: { type: Schema.Types.ObjectId, required: true },
  lineNo: Number,
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', index: true },
  customerName: String,
  customerCode: String,
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true, index: true },
  itemSku: String,
  itemName: String,
  quantity: Number,
  boms: { type: [bomEntry], default: [] },
  designs: { type: [designEntry], default: [] },
  workOrders: [{ type: Schema.Types.ObjectId, ref: 'WorkOrder' }],
  events: { type: [event], default: [] },
  notes: String,
});
schema.index({ salesOrder: 1, salesOrderLine: 1 }, { unique: true });
schema.index({ 'boms.bom': 1 });
schema.index({ 'designs.package': 1 });
schema.index({ workOrders: 1 });

export const PACKAGE_SOURCES = SOURCES;
export const OrderPackage = model('OrderPackage', schema);
