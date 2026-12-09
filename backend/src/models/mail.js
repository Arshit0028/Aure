import mongoose from 'mongoose';

/**
 * Mail centre.
 *
 *   MailSetting  one document ("default"): the archive BCC every document mail carries and the
 *                company name shown in the "Sent by" line.
 *
 * Round 121: every mail leaves from the sender's own Gmail (services/google/gmail.js), and an
 * administrator verifies each person's address (fields on the users collection, see
 * services/mail/verified.js). There is no company mailbox, so no SMTP password anywhere.
 *
 *   sendAs / senderDomains / requireVerifiedSender  read by nothing since round 121; kept in the
 *                schema only so existing settings documents load unchanged.
 *   EmailOtp     the mailed verification codes of rounds 119–120. Nothing writes or reads it any
 *                more; the model stays so old rows expire through their TTL index instead of
 *                lingering, and so an older backup still restores.
 * Both collections are shared across plants (see SHARED in tenancy/plantScope.js).
 */
const { Schema } = mongoose;

const mailSettingSchema = new Schema({
  key: { type: String, default: 'default', unique: true },
  /** Unused since round 121 (always the sender's own Gmail). */
  sendAs: { type: String, enum: ['USER', 'COMPANY'], default: 'COMPANY' },
  senderDomains: { type: [String], default: [] },
  /** Archive copy on every mail the ERP sends (quotations, proformas, POs, reminders, the test mail). */
  alwaysBcc: { type: [String], default: [] },
  requireVerifiedSender: { type: Boolean, default: true },
  companyName: { type: String, maxlength: 120 },
  /** Round 122: confirming a delivery also mails the customer (from the confirming person's Gmail). */
  autoDeliveryMail: { type: Boolean, default: true },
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
