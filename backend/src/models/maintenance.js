import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, docStatusField, money } from './base.js';

const { Schema } = mongoose;

export const MaintenanceSchedule = model('MaintenanceSchedule', makeSchema({
  code: { type: String, required: true, unique: true },
  machine: { type: Schema.Types.ObjectId, ref: 'Machine', required: true, index: true },
  title: String,
  frequency: { type: String, enum: ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY', 'HOURS'], default: 'MONTHLY' },
  intervalValue: { type: Number, default: 1 },
  checklist: [{ label: String, mandatory: Boolean }],
  lastPerformedAt: Date,
  nextDueAt: { type: Date, index: true },
  assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
  isActive: { type: Boolean, default: true }
}));

export const BreakdownTicket = model('BreakdownTicket', makeSchema({
  number: { type: String, unique: true, required: true },
  machine: { type: Schema.Types.ObjectId, ref: 'Machine', required: true, index: true },
  reportedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  reportedAt: { type: Date, default: Date.now },
  severity: { type: String, enum: ['LOW', 'MEDIUM', 'HIGH', 'LINE_DOWN'], default: 'MEDIUM' },
  symptom: String,
  downtimeReason: String,
  assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
  acknowledgedAt: Date,
  resolvedAt: Date,
  downtimeMinutes: { type: Number, default: 0 },
  rootCause: String,
  actionTaken: String,
  spares: [{ item: { type: Schema.Types.ObjectId, ref: 'Item' }, quantity: Number, cost: Number }],
  cost: money(0),
  status: { type: String, enum: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'], default: 'OPEN', index: true },
  attachments: attachmentRef()
}));

export const MaintenanceLog = model('MaintenanceLog', makeSchema({
  machine: { type: Schema.Types.ObjectId, ref: 'Machine', required: true, index: true },
  schedule: { type: Schema.Types.ObjectId, ref: 'MaintenanceSchedule' },
  ticket: { type: Schema.Types.ObjectId, ref: 'BreakdownTicket' },
  type: { type: String, enum: ['PREVENTIVE', 'BREAKDOWN', 'CALIBRATION', 'INSPECTION'], default: 'PREVENTIVE' },
  performedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  performedAt: { type: Date, default: Date.now },
  durationMinutes: Number,
  checklistResults: [{ label: String, ok: Boolean, remarks: String }],
  cost: money(0),
  status: docStatusField('COMPLETED'),
  attachments: attachmentRef(),
  notes: String
}));
