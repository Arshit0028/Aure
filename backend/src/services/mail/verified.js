/**
 * Round 121: whether a login's e-mail address may be used — to sign in with Google and to send mail
 * from that person's own Gmail.
 *
 * An address counts as verified only when an administrator verified that exact address on that
 * login. A code mailed to the person, or Google saying the address is real, is not enough. The
 * verification names the address it was given for, so it lapses by itself if the login's address
 * is changed (and an address change also clears it: services/mail/mailCentre.js).
 *
 * The fields live on the users collection, outside the User schema, so the general Setup › Users
 * form can never write them; only mailCentre.verifyAddress / unverifyAddress do.
 *   emailVerifiedAt / emailVerifiedFor / emailVerifiedBy / emailVerifiedByName
 *   googleRequestedAt / googleRequestedEmail   someone tried "Sign in with Google" before verification
 */
export const VERIFY_PROJECTION = {
  name: 1, email: 1, isActive: 1,
  emailVerifiedAt: 1, emailVerifiedFor: 1, emailVerifiedBy: 1, emailVerifiedByName: 1,
  googleRequestedAt: 1, googleRequestedEmail: 1,
};

export const lower = (s) => String(s ?? '').trim().toLowerCase();

/** True only for an address an administrator verified, and only while it is still the login's address. */
export function isAdminVerified(u) {
  return Boolean(u && u.emailVerifiedAt && u.emailVerifiedBy && lower(u.email) && lower(u.emailVerifiedFor) === lower(u.email));
}

/** What the screens show about one login. Pure. */
export function verificationState(u) {
  const verified = isAdminVerified(u);
  const asked = !verified && u?.googleRequestedAt && lower(u.googleRequestedEmail) === lower(u?.email);
  return {
    verified,
    verifiedAt: verified ? u.emailVerifiedAt : null,
    verifiedBy: verified ? u.emailVerifiedBy : null,
    verifiedByName: verified ? (u.emailVerifiedByName || null) : null,
    requestedAt: asked ? u.googleRequestedAt : null,
  };
}

export default { VERIFY_PROJECTION, lower, isAdminVerified, verificationState };
