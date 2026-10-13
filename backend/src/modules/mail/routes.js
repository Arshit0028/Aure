import express, { Router } from 'express';
import * as mc from '../../services/mail/mailCentre.js';

/**
 * Mail centre — /api/mail
 *
 *   GET  /me                                  how I send (as me / on my behalf), am I verified
 *   POST /me/verify/send · /me/verify/confirm  verify my own address with a code
 *   GET  /settings · PUT /settings            admin
 *   POST /settings/test                       admin: test mail to myself through the real path
 *   GET  /users                               admin: every login with its verification
 *   POST /users/:id/verify/send|confirm       admin: verify a user while setting them up
 *   GET  /history?q=&status=&entityType=&from=&to=&page=   admin: all mail; others: their own
 *   GET  /history/:id
 *   GET  /purchase-orders/:id/compose · POST /purchase-orders/:id/send
 */
export function createMailRouter({ authenticate, requirePermission, service = mc }) {
  const r = Router();
  const json = express.json({ limit: '256kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const has = (req, p) => Boolean(req.user?.permissionSet?.has?.(p));
  r.use(authenticate);

  r.get('/me', run(async (req, res) => send(res, await service.senderFor(req.user))));
  r.post('/me/verify/send', run(async (req, res) => send(res, await service.sendVerificationCode({ userId: req.user._id, actor: req.user }))));
  r.post('/me/verify/confirm', json, run(async (req, res) => send(res, await service.confirmVerificationCode({ userId: req.user._id, code: req.body?.code, actor: req.user }))));

  r.get('/settings', requirePermission('admin.read'), run(async (req, res) => send(res, await service.getSettings())));
  r.put('/settings', requirePermission('admin.update'), json, run(async (req, res) => send(res, await service.saveSettings(req.body || {}, req.user))));
  r.post('/settings/test', requirePermission('admin.update'), run(async (req, res) => {
    const env = await service.envelope({ actor: req.user, to: [req.user.email] });
    const log = await service.sendAndLog({ actor: req.user, env, subject: 'Test mail from the ERP', html: `<p>This test went out through the ERP's mail settings.</p><p>From: ${env.from}<br>Reply-To: ${env.replyTo || '—'}<br>Archive BCC: ${env.bcc.join(', ') || 'none'}</p>`, entityType: 'User', entityId: req.user._id, entityNumber: req.user.email, templateCode: 'TEST' });
    send(res, { sent: true, from: env.from, bcc: env.bcc, transport: log.transport });
  }));
  r.get('/users', requirePermission('admin.read'), run(async (req, res) => send(res, await service.usersWithVerification())));
  r.post('/users/:id/verify/send', requirePermission('admin.update'), run(async (req, res) => send(res, await service.sendVerificationCode({ userId: req.params.id, actor: req.user }))));
  r.post('/users/:id/verify/confirm', requirePermission('admin.update'), json, run(async (req, res) => send(res, await service.confirmVerificationCode({ userId: req.params.id, code: req.body?.code, actor: req.user }))));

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
