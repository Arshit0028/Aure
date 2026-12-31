import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import google from '../../src/services/google/oauth.js';
import { buildMime } from '../../src/services/google/gmail.js';

/*
 * Round 119 — Sign in with Google and sending through Gmail. The ID token is the only thing the
 * server believes about who signed in, so every check on it is pinned here: Google's signature,
 * issuer, audience, expiry, a verified address, and the work domain (a personal Gmail or another
 * company's Workspace is refused). Refresh tokens are sealed at rest; the raw mail keeps Bcc for
 * Gmail to deliver.
 */

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: strangerKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let server; let cfg;
const b64u = (b) => Buffer.from(b).toString('base64url');
const sign = (claims, { key = privateKey, alg = 'RS256', kid = 'k1' } = {}) => {
  const h = b64u(JSON.stringify({ alg, kid, typ: 'JWT' }));
  const p = b64u(JSON.stringify(claims));
  return `${h}.${p}.${b64u(crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key))}`;
};
const now = () => Math.floor(Date.now() / 1000);
const good = (o = {}) => ({ iss: 'https://accounts.google.com', aud: 'cid.apps.googleusercontent.com', sub: '1234567890', email: 'Tarun@NemrGroup.com', email_verified: true, hd: 'nemrgroup.com', exp: now() + 3600, iat: now(), name: 'Tarun', ...o });

before(async () => {
  server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cfg = google.config({ GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 's', GOOGLE_WORKSPACE_DOMAINS: '@NemrGroup.com', GOOGLE_JWKS_URL: `http://127.0.0.1:${server.address().port}/certs`, PUBLIC_API_URL: 'https://erp.example.com' });
});
after(() => server.close());

test('config: off unless client, secret and a work domain are all set; callback on this server', () => {
  assert.equal(google.config({}).enabled, false);
  assert.equal(google.config({ GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' }).enabled, false);
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.domains, ['nemrgroup.com','nationalgroupinc.com']);
  assert.equal(cfg.redirectUri, 'https://erp.example.com/api/auth/google/callback');
  assert.equal(google.config({ GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y', GOOGLE_WORKSPACE_DOMAINS: 'a.com', GOOGLE_GMAIL_SEND: 'off' }).gmailSend, false);
});

test('authorization URL: PKCE S256, the work domain, Gmail sending, consent only when connecting', () => {
  const { verifier, challenge } = google.pkce();
  assert.equal(challenge, b64u(crypto.createHash('sha256').update(verifier).digest()));
  const u = new URL(google.authorizationUrl(cfg, { state: 'st', challenge, mode: 'LOGIN', loginHint: 'tarun@nemrgroup.com' }));
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('hd'), 'nemrgroup.com');
  assert.match(u.searchParams.get('scope'), /openid email profile https:\/\/www\.googleapis\.com\/auth\/gmail\.send/);
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('prompt'), 'select_account');
  assert.equal(new URL(google.authorizationUrl(cfg, { state: 'st', challenge, mode: 'CONNECT' })).searchParams.get('prompt'), 'consent select_account');
});

test('ID token: a good one gives the person (address lower-cased)', async () => {
  const who = await google.verifyIdToken(cfg, sign(good()));
  assert.deepEqual(who, { sub: '1234567890', email: 'tarun@nemrgroup.com', name: 'Tarun', hd: 'nemrgroup.com' });
});

test('ID token: forged, altered, wrong app, expired or from elsewhere is refused', async () => {
  const refused = async (token, code) => assert.rejects(google.verifyIdToken(cfg, token), (e) => e.code === code);
  await refused(sign(good(), { key: strangerKey }), 'BAD_TOKEN');
  const t = sign(good()).split('.');
  await refused(`${t[0]}.${b64u(JSON.stringify(good({ email: 'ceo@nemrgroup.com' })))}.${t[2]}`, 'BAD_TOKEN');
  await refused(sign(good({ aud: 'another-app' })), 'BAD_TOKEN');
  await refused(sign(good({ iss: 'https://evil.example' })), 'BAD_TOKEN');
  await refused(sign(good({ exp: now() - 600 })), 'BAD_TOKEN');
  await refused(sign(good(), { alg: 'HS256' }), 'BAD_TOKEN');
  await refused('not-a-token', 'BAD_TOKEN');
});

test('ID token: only a verified address of the work domain signs in', async () => {
  const refused = async (claims, code) => assert.rejects(google.verifyIdToken(cfg, sign(claims)), (e) => e.code === code);
  await refused(good({ email_verified: false }), 'NOT_VERIFIED');
  await refused(good({ email: 'tarun@gmail.com', hd: undefined }), 'WRONG_DOMAIN');
  await refused(good({ email: 'tarun@othercompany.com', hd: 'othercompany.com' }), 'WRONG_DOMAIN');
  await refused(good({ hd: undefined }), 'WRONG_DOMAIN'); // the domain's address but not its Workspace
});

test('refresh tokens are sealed: never stored as themselves, and a changed one does not open', () => {
  const s = google.seal('1//refresh-token-value');
  assert.ok(s.startsWith('v1.') && !s.includes('refresh-token-value'));
  assert.notEqual(google.seal('1//refresh-token-value'), s);
  assert.equal(google.unseal(s), '1//refresh-token-value');
  const parts = s.split('.'); parts[3] = b64u(Buffer.from('tampered'));
  assert.throws(() => google.unseal(parts.join('.')));
});

test('raw mail for Gmail: From, To, Cc, Bcc kept for Gmail to deliver, the PDF attached', async () => {
  const pdf = Buffer.from('%PDF-1.4 test purchase order');
  const raw = (await buildMime({ from: '"Tarun" <tarun@nemrgroup.com>', to: 'buyer@supplier.com', cc: 'stores@nemrgroup.com', bcc: 'archive@nemrgroup.com', replyTo: 'tarun@nemrgroup.com', subject: 'Purchase order PO-0042', html: '<p>Please find attached</p>', text: 'Please find attached', attachments: [{ filename: 'PO-0042.pdf', content: pdf, contentType: 'application/pdf' }] })).toString();
  assert.match(raw, /^From: "?Tarun"? <tarun@nemrgroup\.com>/m);
  assert.match(raw, /^To: buyer@supplier\.com/m);
  assert.match(raw, /^Cc: stores@nemrgroup\.com/m);
  assert.match(raw, /^Bcc: archive@nemrgroup\.com/m);
  assert.match(raw, /^Subject: Purchase order PO-0042/m);
  assert.match(raw, /filename=PO-0042\.pdf/);
  assert.ok(raw.includes(pdf.toString('base64')));
});

test('National work domain: verified Workspace only and exact domain matching',async()=>{
 const national=good({email:'employee@nationalgroupinc.com',hd:'nationalgroupinc.com'});
 assert.equal((await google.verifyIdToken(cfg,sign(national))).email,national.email);
 await assert.rejects(google.verifyIdToken(cfg,sign({...national,hd:'nemrgroup.com'})),e=>e.code==='WRONG_DOMAIN');
 await assert.rejects(google.verifyIdToken(cfg,sign({...national,email:'employee@nationalgroupinc.com.evil.test'})),e=>e.code==='WRONG_DOMAIN');
});

test('Google-only login policy disables manual password login whenever Google SSO is enabled unless break-glass ALLOW_PASSWORD_LOGIN=true', () => {
  const off = google.config({});
  assert.equal(off.enabled, false);
  assert.equal(off.passwordLogin, true);
  assert.equal(off.googleOnly, false);

  const on = google.config({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', GOOGLE_WORKSPACE_DOMAINS: 'nemrgroup.com' });
  assert.equal(on.enabled, true);
  assert.equal(on.passwordLogin, false);
  assert.equal(on.googleOnly, true);

  const breakGlass = google.config({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', GOOGLE_WORKSPACE_DOMAINS: 'nemrgroup.com', ALLOW_PASSWORD_LOGIN: 'true' });
  assert.equal(breakGlass.enabled, true);
  assert.equal(breakGlass.passwordLogin, true);
  assert.equal(breakGlass.googleOnly, false);
});

test('POST /api/auth/login returns 403 GOOGLE_ONLY and GET /api/auth/google/config reports googleOnly when Google SSO is enabled', async () => {
  const { default: express } = await import('express');
  const { default: authRoutes } = await import('../../src/modules/auth/routes.js');
  const { LoginHistory } = await import('../../src/models/index.js');
  const prevCreate = LoginHistory.create;
  const logged = [];
  LoginHistory.create = async (doc) => { logged.push(doc); return doc; };
  const prevEnv = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_WORKSPACE_DOMAINS: process.env.GOOGLE_WORKSPACE_DOMAINS,
    ALLOW_PASSWORD_LOGIN: process.env.ALLOW_PASSWORD_LOGIN,
  };
  process.env.GOOGLE_CLIENT_ID = 'cid.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = 'sec';
  process.env.GOOGLE_WORKSPACE_DOMAINS = 'nemrgroup.com';
  delete process.env.ALLOW_PASSWORD_LOGIN;

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use((err, _req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ error: { code: err.code, message: err.message } });
  });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const cfgRes = await fetch(`${base}/api/auth/google/config`);
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.data.enabled, true);
    assert.equal(cfgBody.data.passwordLogin, false);
    assert.equal(cfgBody.data.googleOnly, true);

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'user@nemrgroup.com', password: 'Password123' }),
    });
    assert.equal(loginRes.status, 403);
    const loginBody = await loginRes.json();
    assert.equal(loginBody.error.code, 'GOOGLE_ONLY');
    assert.match(loginBody.error.message, /Sign in with Google/i);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].reason, 'password login disabled (google-only)');
  } finally {
    await new Promise((r) => srv.close(r));
    LoginHistory.create = prevCreate;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

