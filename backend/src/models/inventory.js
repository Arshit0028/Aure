import { registerWorkspaceIndexes } from './workspaceIndexes.js';
import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, docStatusField, money } from './base.js';

const { Schema } = mongoose;

/** Immutable stock ledger. One row per movement, never edited after posting. */
const ledgerSchema = makeSchema({
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true, index: true },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true, index: true },
  bin: { type: Schema.Types.ObjectId, ref: 'Bin' },
  batchNo: { type: String, index: true },
  serialNo: { type: String, index: true },
  direction: { type: String, enum: ['IN', 'OUT'], required: true },
  quantity: { type: Number, required: true, min: 0 },
  signedQuantity: { type: Number, required: true },
  unitCost: money(0),
  value: money(0),
  balanceAfter: { type: Number, required: true },
  valuationAfter: money(0),
  referenceType: { type: String, required: true, index: true },
  referenceId: { type: Schema.Types.ObjectId, index: true },
  referenceNumber: String,
  movementType: { type: String, enum: ['OPENING', 'RECEIPT', 'ISSUE', 'TRANSFER_IN', 'TRANSFER_OUT', 'ADJUSTMENT', 'PRODUCTION_CONSUME', 'PRODUCTION_OUTPUT', 'SCRAP', 'RETURN_IN', 'RETURN_OUT', 'SALES_DELIVERY',
    /* Posted by store issues (storeIssueService) but missing here, so every MRO issue and RGP/NRGP
       gate pass failed validation and never moved stock. Additive: no existing row changes. */
    'MRO_ISSUE', 'GATE_PASS_OUT', 'GATE_PASS_IN'], required: true },
  postedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  postedAt: { type: Date, default: Date.now, index: true },
  remarks: String
});
ledgerSchema.index({ item: 1, warehouse: 1, postedAt: -1 });
const immutable = () => { throw new Error('Stock ledger entries are immutable — post a correcting movement instead'); };
ledgerSchema.pre(['findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany'], { query: true, document: false }, immutable);
ledgerSchema.pre('deleteOne', { document: true, query: false }, immutable);
ledgerSchema.pre('save', function () { if (!this.isNew) immutable(); });
export const StockLedgerEntry = model('StockLedgerEntry', ledgerSchema);

/** Denormalised running balance, always written in the same unit of work as the ledger row. */
const balanceSchema = makeSchema({
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true, index: true },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true, index: true },
  batchNo: { type: String, default: '' },
  quantity: { type: Number, default: 0 },
  reserved: { type: Number, default: 0 },
  valuation: money(0),
  avgCost: money(0),
  postingVersion: { type: Number, default: 0 },
  lastMovementAt: Date
});
balanceSchema.index({ item: 1, warehouse: 1, batchNo: 1 }, { unique: true });
registerWorkspaceIndexes(balanceSchema, 'stockbalances');
export const StockBalance = model('StockBalance', balanceSchema);

const lineSchema = new Schema({
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true },
  description: String,
  quantity: { type: Number, required: true },
  uom: { type: Schema.Types.ObjectId, ref: 'Uom' },
  unitCost: { type: Number, default: 0 },
  batchNo: String,
  serialNo: String,
  bin: { type: Schema.Types.ObjectId, ref: 'Bin' },
  remarks: String
}, { _id: false });

/** One document shape covers receipt / issue / transfer / adjustment. */
export const StockMovement = model('StockMovement', makeSchema({
  number: { type: String, unique: true, required: true },
  type: { type: String, enum: ['RECEIPT', 'ISSUE', 'TRANSFER', 'ADJUSTMENT', 'OPENING'], required: true, index: true },
  date: { type: Date, default: Date.now },
  fromWarehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  toWarehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  lines: { type: [lineSchema], default: [] },
  reason: String,
  status: docStatusField('DRAFT'),
  postedAt: Date,
  postedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  attachments: attachmentRef(),
  remarks: String
}));

export const StockReservation = model('StockReservation', makeSchema({
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true, index: true },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true },
  quantity: { type: Number, required: true },
  consumed: { type: Number, default: 0 },
  referenceType: { type: String, enum: ['SalesOrder', 'WorkOrder'], required: true },
  referenceId: { type: Schema.Types.ObjectId, required: true, index: true },
  referenceNumber: String,
  status: { type: String, enum: ['ACTIVE', 'RELEASED', 'CONSUMED'], default: 'ACTIVE' }
}));

export const CycleCount = model('CycleCount', makeSchema({
  number: { type: String, unique: true, required: true },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true },
  date: { type: Date, default: Date.now },
  status: docStatusField('DRAFT'),
  lines: [{
    item: { type: Schema.Types.ObjectId, ref: 'Item' },
    batchNo: String,
    systemQty: Number,
    countedQty: Number,
    variance: Number,
    remarks: String
  }],
  adjustmentMovement: { type: Schema.Types.ObjectId, ref: 'StockMovement' },
  attachments: attachmentRef()
}));
