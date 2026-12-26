import mongoose from 'mongoose';

/**
 * HRMS — people of every plant.
 *
 *   Employee         the person: job, plant, department, shift, manager, statutory
 *                    numbers. Linked (optionally) to their ERP login (User), so
 *                    production entries they booked count as attendance and they
 *                    can apply for leave themselves.
 *   AttendanceDay    one record per employee per India-time day; where it came from
 *                    (marked, imported, production booking, approved leave).
 *   LeaveType        CL / SL / EL / LOP …: yearly quota, paid or not, half days.
 *   LeaveRequest     applied → approved / rejected / cancelled; approval writes the
 *                    leave into attendance.
 *   LeaveAdjustment  opening balances, carry-forward, encashment — never edits.
 *   Holiday          per plant, or for all plants.
 *
 * Privacy: Aadhaar is never stored in full (last four digits only). A bank
 * account number is stored encrypted (AES-256-GCM, key HR_DATA_KEY) and shown
 * masked; PAN is shown masked unless the user may approve HR records.
 * All plant-owned: the tenancy plugin scopes every query by the user's plants.
 */
const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });
const reg = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

export const EMPLOYMENT_TYPES = ['PERMANENT', 'PROBATION', 'CONTRACT', 'TRAINEE', 'APPRENTICE', 'CASUAL'];
export const EMPLOYEE_STATUSES = ['ACTIVE', 'ON_NOTICE', 'EXITED'];
export const ATTENDANCE = ['PRESENT', 'ABSENT', 'HALF_DAY', 'LEAVE', 'WEEKLY_OFF', 'HOLIDAY', 'ON_DUTY'];
/**
 * Joining (services/hrOnboarding.js): HR / admin create the login — User ID,
 * temporary password, roles, plant — and the person fills in their own details
 * at first sign-in; HR verifies them.
 *   DETAILS_PENDING  login made, waiting for the person's details
 *   SUBMITTED        the person sent them; HR to verify
 *   RETURNED         HR sent them back with a note; the person corrects and resubmits
 *   VERIFIED         HR checked them
 * No value = a record HR keyed in themselves (nothing to collect).
 */
export const ONBOARDING_STATES = ['DETAILS_PENDING', 'SUBMITTED', 'RETURNED', 'VERIFIED'];

const employeeSchema = new Schema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true, maxlength: 30 },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  gender: { type: String, enum: ['MALE', 'FEMALE', 'OTHER', null] },
  dateOfBirth: Date,
  phone: { type: String, maxlength: 20 },
  email: { type: String, lowercase: true, trim: true, maxlength: 120 },
  address: { type: String, maxlength: 500 },
  emergencyContact: { name: String, relation: String, phone: String },

  plant: { ...oid('Plant'), required: true, index: true },
  department: { ...oid('Department'), index: true },
  designation: { type: String, maxlength: 80 },
  grade: { type: String, maxlength: 20 },
  employmentType: { type: String, enum: EMPLOYMENT_TYPES, default: 'PERMANENT' },
  dateOfJoining: { type: Date, required: true },
  probationEndDate: Date,
  confirmationDate: Date,
  reportingManager: oid('Employee'),
  shift: oid('Shift'),
  /** 0 = Sunday … 6 = Saturday */
  weeklyOffs: { type: [Number], default: [0] },
  user: oid('User'), // unique among linked employees — see the index below

  status: { type: String, enum: EMPLOYEE_STATUSES, default: 'ACTIVE', index: true },
  noticeDate: Date,
  exitDate: Date,
  exitReason: { type: String, maxlength: 300 },

  statutory: {
    pan: { type: String, uppercase: true, match: /^[A-Z]{5}[0-9]{4}[A-Z]$/ },
    aadhaarLast4: { type: String, match: /^\d{4}$/ },
    uan: { type: String, match: /^\d{12}$/ },
    esicNumber: { type: String, maxlength: 17 },
    pfApplicable: { type: Boolean, default: true },
    esiApplicable: { type: Boolean, default: false },
  },
  bank: {
    name: { type: String, maxlength: 80 },
    ifsc: { type: String, uppercase: true, match: /^[A-Z]{4}0[A-Z0-9]{6}$/ },
    accountLast4: String,
    accountEncrypted: { type: String, select: false },
  },
  onboarding: {
    status: { type: String, enum: [...ONBOARDING_STATES, null], index: true },
    invitedAt: Date,
    invitedBy: oid('User'),
    submittedAt: Date,
    returnedAt: Date,
    returnNote: { type: String, maxlength: 300 },
    verifiedAt: Date,
    verifiedBy: oid('User'),
  },
  createdBy: oid('User'),
  updatedBy: oid('User'),
}, { timestamps: true, collection: 'hr_employees' });
employeeSchema.index({ name: 'text', code: 'text', designation: 'text' });
employeeSchema.index({ user: 1 }, { unique: true, partialFilterExpression: { user: { $type: 'objectId' } } });

const attendanceSchema = new Schema({
  employee: { ...oid('Employee'), required: true },
  plant: { ...oid('Plant'), index: true },
  day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // IST calendar day
  status: { type: String, enum: ATTENDANCE, required: true },
  fraction: { type: Number, default: 1 }, // 0.5 for a half-day leave / half day worked
  inTime: String,
  outTime: String,
  hours: Number,
  source: { type: String, enum: ['MANUAL', 'IMPORT', 'PRODUCTION', 'LEAVE', 'BIOMETRIC'], default: 'MANUAL' },
  leaveRequest: oid('LeaveRequest'),
  remarks: { type: String, maxlength: 200 },
  markedBy: oid('User'),
}, { timestamps: true, collection: 'hr_attendance' });
attendanceSchema.index({ employee: 1, day: 1 }, { unique: true });
attendanceSchema.index({ plant: 1, day: 1 });

const leaveTypeSchema = new Schema({
  code: { type: String, required: true, unique: true, uppercase: true, maxlength: 10 },
  name: { type: String, required: true, maxlength: 60 },
  annualQuota: { type: Number, default: 0, min: 0 },
  paid: { type: Boolean, default: true },
  allowHalfDay: { type: Boolean, default: true },
  allowNegative: { type: Boolean, default: false },
  maxCarryForward: { type: Number, default: 0 },
  isActive: { type: Boolean, default: true },
}, { timestamps: true, collection: 'hr_leave_types' });

const leaveRequestSchema = new Schema({
  number: { type: String, required: true, unique: true },
  employee: { ...oid('Employee'), required: true, index: true },
  plant: { ...oid('Plant'), index: true },
  type: { ...oid('LeaveType'), required: true },
  typeCode: String,
  from: { type: String, required: true }, // YYYY-MM-DD
  to: { type: String, required: true },
  halfDay: { type: Boolean, default: false },
  days: { type: Number, required: true, min: 0.5 },
  leaveYear: { type: String, required: true },
  reason: { type: String, required: true, maxlength: 500 },
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'], default: 'PENDING', index: true },
  appliedBy: oid('User'),
  appliedByName: String,
  decidedBy: oid('User'),
  decidedByName: String,
  decidedAt: Date,
  decisionNote: String,
}, { timestamps: true, collection: 'hr_leave_requests' });

const leaveAdjustmentSchema = new Schema({
  employee: { ...oid('Employee'), required: true, index: true },
  plant: oid('Plant'),
  type: { ...oid('LeaveType'), required: true },
  leaveYear: { type: String, required: true },
  days: { type: Number, required: true }, // + credit, − debit
  kind: { type: String, enum: ['OPENING', 'CARRY_FORWARD', 'CREDIT', 'ENCASHMENT', 'CORRECTION'], required: true },
  reason: { type: String, required: true, maxlength: 300 },
  by: oid('User'),
  byName: String,
}, { timestamps: true, collection: 'hr_leave_adjustments' });

const holidaySchema = new Schema({
  plant: { ...oid('Plant'), required: true, index: true }, // "all plants" is one row per plant
  day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  name: { type: String, required: true, maxlength: 80 },
  kind: { type: String, enum: ['NATIONAL', 'FESTIVAL', 'OPTIONAL'], default: 'FESTIVAL' },
  /* Departments the holiday applies to; empty = the whole plant. */
  departments: [oid('Department')],
  note: { type: String, maxlength: 200 },
  updatedBy: oid('User'),
}, { timestamps: true, collection: 'hr_holidays' });
holidaySchema.index({ plant: 1, day: 1 }, { unique: true });

export const Employee = reg('Employee', employeeSchema);
export const AttendanceDay = reg('AttendanceDay', attendanceSchema);
export const LeaveType = reg('LeaveType', leaveTypeSchema);
export const LeaveRequest = reg('LeaveRequest', leaveRequestSchema);
export const LeaveAdjustment = reg('LeaveAdjustment', leaveAdjustmentSchema);
export const Holiday = reg('Holiday', holidaySchema);
export default { Employee, AttendanceDay, LeaveType, LeaveRequest, LeaveAdjustment, Holiday };
