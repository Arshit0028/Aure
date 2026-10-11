import mongoose from 'mongoose';

/**
 * Mail centre.
 *
 *   MailSetting  one document ("default"): who mail is sent as, which domains a
 *                user may send as, the archive BCC every document mail carries,
 *                and whether only verified addresses may send.
 *   EmailOtp     a one-time code proving an address is real and reachable:
 *                6 digits, stored only as a hash, 10 minutes, 5 attempts.
 *                Expired codes are removed by a TTL index.
 *
 * SMTP credentials are NOT here — they stay in backend/.env (SMTP_*), so a
 * database dump never contains the mail password.
 * Both collections are shared across plants (see SHARED in tenancy/plantScope.js).
 */
const { Schema } = mongoose;

const mailSettingSchema = new Schema({
  key: { type: String, default: 'default', unique: true },
  /** USER: documents go out from the sender's own verified address (domain must be listed below).
   *  COMPANY: from the company mailbox (SMTP_FROM), "Name via Company", replies to the sender. */
  sendAs: { type: String, enum: ['USER', 'COMPANY'], default: 'COMPANY' },
  senderDomains: { type: [String], default: [] },
  /** Archive copy of every document mail (quotations, proformas, POs). Never on verification codes. */
  alwaysBcc: { type: [String], default: [] },
  requireVerifiedSender: { type: Boolean, default: true },
  companyName: { type: String, maxlength: 120 },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true, collection: 'mail_settings' });

const emailOtpSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  email: { type: String, required: true, lowercase: true },
  purpose: { type: String, enum: ['VERIFY_EMAIL'], default: 'VERIFY_EMAIL' },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  consumedAt: Date,
  requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true, collection: 'email_otps' });
emailOtpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600 }); // kept an hour after expiry for the rate limit, then gone

export const MailSetting = mongoose.models.MailSetting || mongoose.model('MailSetting', mailSettingSchema);
export const EmailOtp = mongoose.models.EmailOtp || mongoose.model('EmailOtp', emailOtpSchema);
export default { MailSetting, EmailOtp };
