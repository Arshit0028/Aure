import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, docStatusField, approvalStateField, money } from './base.js';

const { Schema } = mongoose;

export const ACCOUNT_TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'];

export const Account = model('Account', makeSchema({
  code: { type: String, required: true, unique: true, trim: true },
  name: { type: String, required: true },
  type: { type: String, enum: ACCOUNT_TYPES, required: true, index: true },
  subType: String,
  parent: { type: Schema.Types.ObjectId, ref: 'Account' },
  isGroup: { type: Boolean, default: false },
  isBank: { type: Boolean, default: false },
  currency: { type: String, default: 'INR' },
  openingBalance: money(0),
  currentBalance: money(0),
  taxTag: String
}));

export const CostCenter = model('CostCenter', makeSchema({
  code: { type: String, required: true, unique: true, uppercase: true },
  name: { type: String, required: true },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  budget: money(0)
}));

const jeLine = new Schema({
  account: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
  debit: { type: Number, default: 0, min: 0 },
  credit: { type: Number, default: 0, min: 0 },
  costCenter: { type: Schema.Types.ObjectId, ref: 'CostCenter' },
  party: { type: Schema.Types.ObjectId, refPath: 'lines.partyType' },
  partyType: { type: String, enum: ['Customer', 'Supplier', null], default: null },
  narration: String
}, { _id: false });

export const JournalEntry = model('JournalEntry', makeSchema({
  number: { type: String, unique: true, required: true },
  date: { type: Date, default: Date.now, index: true },
  type: { type: String, enum: ['JOURNAL', 'SALES', 'PURCHASE', 'RECEIPT', 'PAYMENT', 'CONTRA', 'INVENTORY', 'REVERSAL', 'OPENING'], default: 'JOURNAL', index: true },
  lines: { type: [jeLine], default: [] },
  totalDebit: money(0),
  totalCredit: money(0),
  narration: String,
  referenceType: String,
  referenceId: { type: Schema.Types.ObjectId, index: true },
  referenceNumber: String,
  status: docStatusField('DRAFT'),
  approval: approvalStateField(),
  postedAt: Date,
  postedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  reversedBy: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  reverses: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  idempotencyKey: { type: String, index: true, sparse: true },
  attachments: attachmentRef()
}));

export const Expense = model('Expense', makeSchema({
  number: { type: String, unique: true, required: true },
  date: { type: Date, default: Date.now },
  category: String,
  account: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
  costCenter: { type: Schema.Types.ObjectId, ref: 'CostCenter' },
  paidThrough: { type: Schema.Types.ObjectId, ref: 'Account' },
  amount: money(0),
  taxAmount: money(0),
  vendor: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  description: String,
  /** Booked to an order (optional): once posted it counts in that order's cost and profit. */
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
  workOrder: { type: Schema.Types.ObjectId, ref: 'WorkOrder', index: true },
  status: docStatusField('DRAFT'),
  approval: approvalStateField(),
  journalEntry: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  attachments: attachmentRef()
}));
