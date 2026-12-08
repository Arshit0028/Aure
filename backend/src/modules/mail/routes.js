import express, { Router } from 'express';
import * as mc from '../../services/mail/mailCentre.js';

/**
 * Mail centre — /api/mail
 *
 *   GET  /me                                  can I send now (from my own Gmail), and if not, why
 *   POST /me/test                             a test mail from my own Gmail to myself
 *   GET  /settings · PUT /settings            admin: archive copy, company name in the "Sent by" line
 *   POST /settings/test                       admin: the same test mail (kept for the settings screen)
 *   GET  /users                               admin: every login, its address, verified / waiting, Gmail
 *   POST /users/:id/verify    { email }       admin: verify that exact address (round 121)
 *   POST /users/:id/unverify  { reason }      admin: remove it — Google sign-in and Gmail stop
 *   GET  /history?q=&status=&entityType=&from=&to=&page=   admin: all mail; others: their own
 *   GET  /history/:id
 *   GET  /purchase-orders/:id/compose · POST /purchase-orders/:id/send
 *
 * Round 121: there is no company mailbox and no code mailed to verify an address — an
 * administrator verifies it, and every mail leaves from the sender's own Gmail.
 */
export function createMailRouter({ authenticate, requirePermission, service = mc }) {
  const r = Router();
  const json = express.json({ limit: '256kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const has = (req, p) => Boolean(req.user?.permissionSet?.has?.(p));
  r.use(authenticate);

  r.get('/me', run(async (req, res) => send(res, await service.senderFor(req.user))));
  r.post('/me/test', run(async (req, res) => {
    req.authz = { decided: true, rule: 'own-test-mail' }; // to yourself, from your own Gmail
    send(res, await service.sendTestMail(req.user));
  }));

  r.get('/settings', requirePermission('admin.read'), run(async (req, res) => send(res, await service.getSettings())));
  r.put('/settings', requirePermission('admin.update'), json, run(async (req, res) => send(res, await service.saveSettings(req.body || {}, req.user))));
  r.post('/settings/test', requirePermission('admin.update'), run(async (req, res) => send(res, await service.sendTestMail(req.user))));
  r.get('/users', requirePermission('admin.read'), run(async (req, res) => send(res, await service.usersWithVerification())));
  r.post('/users/:id/verify', requirePermission('admin.update'), json, run(async (req, res) => send(res, await service.verifyAddress({ userId: req.params.id, email: req.body?.email, actor: req.user }))));
  r.post('/users/:id/unverify', requirePermission('admin.update'), json, run(async (req, res) => send(res, await service.unverifyAddress({ userId: req.params.id, reason: req.body?.reason, actor: req.user }))));

  r.get('/history', run(async (req, res) => send(res, await service.history(req.query, req.user, { all: has(req, 'admin.read') }))));
  r.get('/history/:id', run(async (req, res) => send(res, await service.historyItem(req.params.id, req.user, { all: has(req, 'admin.read') }))));

  r.get('/purchase-orders/:id/compose', requirePermission('purchase.read'), run(async (req, res) => send(res, await service.composePurchaseOrder(req.params.id, req.user))));
  r.post('/purchase-orders/:id/send', requirePermission('purchase.update', 'purchase.approve'), json, run(async (req, res) => send(res, await service.sendPurchaseOrder({ id: req.params.id, ...(req.body || {}), actor: req.user }))));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[mail]', req.method, req.originalUrl, err);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'Something went wrong.', code: err.code || 'ERROR' } });
  });
  return r;
}

export function installMail(app, { authenticate, requirePermission }) {
  app.use('/api/mail', createMailRouter({ authenticate, requirePermission }));
}
export default createMailRouter;
