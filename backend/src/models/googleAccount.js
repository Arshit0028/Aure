import mongoose from 'mongoose';

const { Schema, model } = mongoose;

/**
 * Google Workspace sign-in and Gmail sending (round 119).
 *
 *   GoogleAccount   a person's Google account tied to their ERP login: the Google ID (sub), the
 *                   address Google confirmed, the scopes granted, and — when they allowed the ERP to
 *                   send mail as them — the refresh token, encrypted (AES-256-GCM). Never sent to the
 *                   browser. Disconnecting removes the token and revokes it at Google.
 *   OAuthState      one sign-in or connect in progress (PKCE verifier, where to return): single use,
 *                   gone after 10 minutes.
 *   OAuthTicket     the one-time ticket the browser trades for an ERP session after Google answers:
 *                   single use, gone after 2 minutes, only for the browser that started (hash of its
 *                   own random value).
 * All three are the system's, not a plant's.
 */
const googleAccountSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  sub: { type: String, required: true, index: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  hd: String,
  scopes: [String],
  refreshTokenEnc: { type: String, select: false },
  sendReady: { type: Boolean, default: false },
  connectedAt: Date,
  lastSignInAt: Date,
  lastSentAt: Date,
  lastError: String,
}, { timestamps: true });
export const GoogleAccount = model('GoogleAccount', googleAccountSchema);

const oauthStateSchema = new Schema({
  state: { type: String, required: true, unique: true },
  mode: { type: String, enum: ['LOGIN', 'CONNECT'], required: true },
  codeVerifier: { type: String, required: true },
  clientHash: String,
  origin: { type: String, required: true },
  returnTo: { type: String, required: true },
  user: { type: Schema.Types.ObjectId, ref: 'User' },
  createdAt: { type: Date, default: Date.now, expires: 600 },
});
export const OAuthState = model('OAuthState', oauthStateSchema);

const oauthTicketSchema = new Schema({
  ticket: { type: String, required: true, unique: true },
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  clientHash: { type: String, required: true },
  email: String,
  createdAt: { type: Date, default: Date.now, expires: 120 },
});
export const OAuthTicket = model('OAuthTicket', oauthTicketSchema);
