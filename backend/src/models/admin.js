import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';
import { forgetUsers, forgetUser } from '../services/authCache.js';

const { Schema } = mongoose;

export const Plant = model('Plant', makeSchema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true },
  name: { type: String, required: true },
  legalName: String,
  gstin: String,
  address: String,
  city: String,
  state: String,
  country: { type: String, default: 'IN' },
  currency: { type: String, default: 'INR' },
  isDefault: { type: Boolean, default: false }
}));

export const Department = model('Department', makeSchema({
  code: { type: String, required: true, uppercase: true, trim: true },
  name: { type: String, required: true },
  head: { type: Schema.Types.ObjectId, ref: 'User' }
}));

/* Writes that can change who may do what: the signed-in-user cache is cleared on each (services/authCache.js). */
const WRITES = ['save', 'updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'insertMany'];
const clearsSignedInCache = (schema) => { schema.post(WRITES, () => forgetUsers()); return schema; };
/* A user write clears that one person when it names them (the sign-in stamp, a profile change), else everyone. */
const clearsChangedUser = (schema) => {
  schema.post(WRITES, function clearUser() {
    const id = this?._id ?? (typeof this?.getFilter === 'function' ? this.getFilter()?._id : undefined);
    if (typeof id === 'string' || id instanceof mongoose.Types.ObjectId) forgetUser(id); else forgetUsers();
  });
  return schema;
};

export const Role = model('Role', clearsSignedInCache(makeSchema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true },
  name: { type: String, required: true },
  description: String,
  permissions: { type: [String], default: [] },
  isSystem: { type: Boolean, default: false }
})));

const userSchema = makeSchema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true, select: false },
  phone: String,
  employeeCode: String,
  roles: [{ type: Schema.Types.ObjectId, ref: 'Role' }],
  extraPermissions: { type: [String], default: [] },
  deniedPermissions: { type: [String], default: [] },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  plants: [{ type: Schema.Types.ObjectId, ref: 'Plant' }],
  /* Production shop floors this person works (services/shopfloors.js): HT_PANEL, LT_PANEL,
     TRANSFORMER, MEDICAL, OTHER. Empty = every floor. Production managers always see every floor. */
  shopfloors: { type: [String], default: undefined },
  avatar: { type: Schema.Types.ObjectId, ref: 'FileAsset' },
  /* The photo's address, kept beside it so the menu can show it without a lookup (My profile). */
  avatarUrl: String,
  lastLoginAt: Date,
  refreshTokenHash: { type: String, select: false },
  /* One per signed-in device (services/authSessions.js): the refresh token's SHA-256, the one it
     replaced (accepted for a short grace), when it was last used and from where. Never read out. */
  sessions: {
    type: [{ _id: false, sid: String, hash: String, prevHash: String, rotatedAt: Date, createdAt: Date, lastUsedAt: Date, userAgent: String, ip: String }],
    select: false,
    default: undefined,
  },
  mustChangePassword: { type: Boolean, default: false },
  /* Tokens issued before this instant are refused (password change / reset revokes sessions). */
  sessionsRevokedAt: Date,
  passwordChangedAt: Date
});
userSchema.index({ name: 'text', email: 'text' });
/* Credential hashes never leave the server. `select: false` only covers reads —
   a document that was just created or had its password reset still carries the
   hash in memory, and the generic CRUD router sends that document back. */
userSchema.set('toJSON', {
  virtuals: true,
  transform: (doc, ret) => { delete ret.passwordHash; delete ret.refreshTokenHash; delete ret.sessions; return ret; }
});
clearsChangedUser(userSchema);
export const User = model('User', userSchema);

export const LoginHistory = model('LoginHistory', makeSchema({
  user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
  email: String,
  success: Boolean,
  ip: String,
  userAgent: String,
  reason: String
}));

export const Warehouse = model('Warehouse', makeSchema({
  code: { type: String, required: true, uppercase: true, trim: true },
  name: { type: String, required: true },
  plant: { type: Schema.Types.ObjectId, ref: 'Plant' },
  type: { type: String, enum: ['RAW', 'WIP', 'FG', 'SCRAP', 'QUARANTINE', 'GENERAL'], default: 'GENERAL' },
  address: String,
  isDefault: { type: Boolean, default: false }
}));

export const Bin = model('Bin', makeSchema({
  code: { type: String, required: true, uppercase: true, trim: true },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true, index: true },
  aisle: String, rack: String, level: String,
  capacity: Number
}));

export const WorkCenter = model('WorkCenter', makeSchema({
  code: { type: String, required: true, uppercase: true, trim: true },
  name: { type: String, required: true },
  plant: { type: Schema.Types.ObjectId, ref: 'Plant' },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  capacityHoursPerDay: { type: Number, default: 8 },
  costPerHour: { type: Number, default: 0 }
}));

export const Uom = model('Uom', makeSchema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true },
  name: String,
  decimals: { type: Number, default: 3 },
  baseUom: { type: Schema.Types.ObjectId, ref: 'Uom' },
  conversionToBase: { type: Number, default: 1 }
}));

export const Tax = model('Tax', makeSchema({
  code: { type: String, required: true, unique: true, uppercase: true },
  name: String,
  rate: { type: Number, required: true },
  type: { type: String, enum: ['GST', 'IGST', 'VAT', 'NONE'], default: 'GST' },
  components: [{ name: String, rate: Number, account: { type: Schema.Types.ObjectId, ref: 'Account' } }]
}));

export const NumberSeries = model('NumberSeries', makeSchema({
  documentType: { type: String, required: true, unique: true },
  prefix: { type: String, default: '' },
  suffix: { type: String, default: '' },
  padding: { type: Number, default: 5 },
  nextNumber: { type: Number, default: 1 },
  resetPolicy: { type: String, enum: ['NEVER', 'YEARLY', 'MONTHLY'], default: 'YEARLY' },
  lastResetKey: String
}));

export const FiscalPeriod = model('FiscalPeriod', makeSchema({
  name: { type: String, required: true },
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  isLocked: { type: Boolean, default: false },
  lockedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  lockedAt: Date
}));

export const DocumentType = model('DocumentType', makeSchema({
  code: { type: String, required: true, unique: true },
  module: String,
  label: String,
  approvalRequired: { type: Boolean, default: false },
  numberSeries: { type: Schema.Types.ObjectId, ref: 'NumberSeries' }
}));

export const ApiKey = model('ApiKey', makeSchema({
  label: String,
  keyHash: { type: String, select: false },
  scopes: [String],
  lastUsedAt: Date,
  expiresAt: Date
}));
