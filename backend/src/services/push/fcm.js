import crypto from 'node:crypto';
import { logger } from '../../config/logger.js';

/**
 * Phone notifications, over Firebase Cloud Messaging's HTTP v1 API.
 *
 * The second transport, after the bell (notificationStore.js); notification e-mail
 * (notifications/notify.js) was removed in round 121. It follows the rules that one set,
 * because they were learned the hard way:
 *
 *   Never break the workflow. A sales order that was confirmed has been
 *   confirmed, and Google being unreachable must not roll that back. Every
 *   failure here is caught and logged; nothing propagates to the caller.
 *
 *   Degrade honestly. With no service account configured this logs what it
 *   would have sent and returns `{ sent: 0, mode: 'console' }`. It does not
 *   pretend a phone buzzed. That is what lets the whole feature ship and sit
 *   inert until Firebase is actually set up.
 *
 * No firebase-admin dependency. The v1 API is a signed JWT exchanged for an
 * access token and then one HTTPS POST per device; Node has had everything
 * needed for that since 18, and the SDK is 50 MB of transitive dependencies to
 * avoid writing the thirty lines below.
 */

const OAUTH_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/* Only these reach a phone. The store already assigns priority from severity,
   so there is no second list of events to keep in step with the first. */
const PUSH_PRIORITIES = new Set(['URGENT', 'HIGH']);

/** Pure. Tested. Should this notification ring a phone, or only the bell? */
export function pushWorthy(row) {
  return PUSH_PRIORITIES.has(String(row?.priority || '').toUpperCase());
}

/**
 * Pure. Tested. The FCM message for one row on one device.
 *
 * `data` values must be strings — FCM rejects a number outright — and the app
 * reads `link` from it to open the record the notification is about.
 */
export function buildMessage(row, token) {
  const title = String(row.entityNumber ? `${row.title} · ${row.entityNumber}` : row.title || 'NEMR ERP');
  const body = String(row.body || '').slice(0, 240);
  return {
    message: {
      token,
      notification: { title, body },
      data: {
        notificationId: String(row._id || ''),
        link: String(row.link || ''),
        type: String(row.type || ''),
        priority: String(row.priority || ''),
      },
      android: {
        /* URGENT wakes a dozing phone; HIGH can wait for the next window. */
        priority: row.priority === 'URGENT' ? 'HIGH' : 'NORMAL',
        notification: {
          channelId: 'nemr-erp',
          /* Collapsing on the dedupe key means a row that repeats replaces its
             own notification instead of stacking five of the same thing. */
          tag: String(row.dedupeKey || row._id || ''),
        },
      },
    },
  };
}

/**
 * Pure. Tested. Is this response telling us the token is gone for good?
 *
 * UNREGISTERED is an uninstall or a token Google rotated; INVALID_ARGUMENT on
 * a send means the token is malformed. Both are permanent, so the row goes.
 * Everything else — 429, 500, a timeout — is this minute's problem, not the
 * device's, and the row stays.
 */
export function isDeadToken(status, body) {
  if (status === 404) return true;
  const code = body?.error?.details?.find?.((d) => d?.errorCode)?.errorCode || body?.error?.status;
  if (code === 'UNREGISTERED') return true;
  return status === 400 && code === 'INVALID_ARGUMENT';
}

function credentials() {
  const projectId = process.env.FCM_PROJECT_ID;
  const clientEmail = process.env.FCM_CLIENT_EMAIL;
  /* Render stores a multi-line key as one line with literal backslash-n. */
  const privateKey = (process.env.FCM_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey };
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

let cachedToken = null; /* { value, expiresAt } */

async function accessToken(creds) {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: creds.clientEmail,
    scope: SCOPE,
    aud: OAUTH_URL,
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(creds.privateKey);
  const assertion = `${unsigned}.${b64url(signature)}`;

  const res = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`FCM auth failed (${res.status}): ${json?.error_description || json?.error || 'no token'}`);
  }
  cachedToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 };
  return cachedToken.value;
}

/** Test seam: drop the cached OAuth token. */
export function resetAuthCache() {
  cachedToken = null;
}

/**
 * Send one row to a set of device tokens.
 *
 * Returns `{ sent, dead, mode }` — `dead` is the tokens the caller should
 * delete. Never throws.
 */
export async function sendToTokens(row, tokens = []) {
  const list = [...new Set(tokens.filter(Boolean))];
  if (!list.length) return { sent: 0, dead: [], mode: 'noop' };

  const creds = credentials();
  if (!creds) {
    logger.info(
      { title: row?.title, devices: list.length },
      '[push] CONSOLE — FCM_PROJECT_ID/CLIENT_EMAIL/PRIVATE_KEY not set, no phone was told',
    );
    return { sent: 0, dead: [], mode: 'console' };
  }

  let bearer;
  try {
    bearer = await accessToken(creds);
  } catch (err) {
    logger.error({ err }, '[push] could not get an access token; no phone was told');
    return { sent: 0, dead: [], mode: 'error' };
  }

  const url = `https://fcm.googleapis.com/v1/projects/${creds.projectId}/messages:send`;
  const dead = [];
  let sent = 0;

  await Promise.all(list.map(async (token) => {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(buildMessage(row, token)),
      });
      if (res.ok) { sent += 1; return; }
      const body = await res.json().catch(() => ({}));
      if (isDeadToken(res.status, body)) { dead.push(token); return; }
      logger.warn({ status: res.status, body: body?.error?.message }, '[push] send refused');
    } catch (err) {
      logger.warn({ err }, '[push] send failed');
    }
  }));

  return { sent, dead, mode: 'fcm' };
}

export default { pushWorthy, buildMessage, isDeadToken, sendToTokens, resetAuthCache };
