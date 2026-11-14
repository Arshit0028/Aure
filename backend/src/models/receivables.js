import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

/**
 * Payment follow-up on a sales invoice — O2C-703 … 705 (services/o2c/finance.js).
 *
 * One row per contact with the customer about money owed: a call, an email, a visit, or a
 * formal payment reminder (kind REMINDER, numbered, levels 1–3). What the customer said is kept
 * with it — a promise to pay by a date, a dispute, no answer — and when to chase next. The
 * invoice's outstanding and ageing at that moment are stamped on the row, so the history reads
 * as it stood then.
 */
export const FOLLOW_UP_KINDS = ['CALL', 'EMAIL', 'VISIT', 'MEETING', 'WHATSAPP', 'LETTER', 'REMINDER'];
export const FOLLOW_UP_OUTCOMES = ['PROMISED', 'PART_PAYMENT_PROMISED', 'DISPUTE', 'NO_RESPONSE', 'PAID_CLAIMED', 'ESCALATED', 'REMINDER_SENT', 'OTHER'];

export const PaymentFollowUp = model('PaymentFollowUp', makeSchema({
  invoice: { ...oid('SalesInvoice'), required: true, index: true },
  invoiceNumber: String,
  salesOrder: { ...oid('SalesOrder'), index: true },
  salesOrderNumber: String,
  customer: { ...oid('Customer'), index: true },
  customerName: String,
  kind: { type: String, enum: FOLLOW_UP_KINDS, required: true },
  outcome: { type: String, enum: FOLLOW_UP_OUTCOMES, required: true },
  at: { type: Date, default: Date.now },
  by: oid('User'),
  byName: String,
  contactPerson: String,
  remarks: String,
  promisedDate: Date,
  promisedAmount: Number,
  nextFollowUpOn: { type: Date, index: true },
  /* One call often covers several invoices of a customer (Sales › Payment follow-up): the rows it
     wrote share this key, so the history reads as one conversation. Absent on a single-invoice row. */
  conversation: { type: String, index: true },
  /* As it stood at the time of the follow-up. */
  outstanding: Number,
  dueDate: Date,
  daysOverdue: Number,
  bucket: { type: String, enum: ['NOT_DUE', 'D1_30', 'D31_60', 'D61_90', 'D90_PLUS'] },
  /* REMINDER only */
  reminderNumber: String,
  reminderLevel: Number,
  letter: String,
  emailTo: [String],
  emailLog: oid('EmailLog'),
  emailStatus: { type: String, enum: ['NOT_SENT', 'SENT', 'FAILED'] },
  emailError: String,
}));

PaymentFollowUp.schema.index({ invoice: 1, at: -1 });

export default PaymentFollowUp;
