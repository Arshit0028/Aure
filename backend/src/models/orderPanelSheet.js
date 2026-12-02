import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;

/**
 * The BOQ sheet of one panel line of a sales order (round 117) — its feeders and components, as
 * the customer's BOQ writes them (services/panelBoq.js panelToSheet).
 *
 * It used to sit inside the order line (lines.panel.sheet). A 64-panel order then weighed ~880 KB,
 * and every screen and service that read the order — the order page, its dispatch, handoffs,
 * confirmation check, the plant queue, the dashboard — read all of it, though only the panel
 * screens use a sheet. Kept here, the order is a normal-sized document again, and the panel
 * screens read the sheets they need (services/panelOrders.js sheetsOf).
 *
 * `sheetKey` is on the order line's panel (lines.panel.sheetKey): it travels with the line through
 * an edit of the order, which gives lines new ids.
 */
export const OrderPanelSheet = model('OrderPanelSheet', makeSchema({
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', required: true, index: true },
  salesOrderNumber: String,
  sheetKey: { type: String, required: true },
  title: String,
  sheet: { type: Schema.Types.Mixed, required: true },
  /** Where it came from: the BOQ file and sheet name, or a move from the order line (round 117). */
  source: String,
}));
OrderPanelSheet.schema.index({ salesOrder: 1, sheetKey: 1 }, { unique: true });
