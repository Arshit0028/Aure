import express, { Router } from 'express';
import * as v from '../../services/visibility.js';

/**
 *   GET  /api/visibility/me                 my levels per module
 *   GET  /api/visibility/rules              role × module matrix          (admin.read)
 *   PUT  /api/visibility/rules              save changes + reason         (admin.update)
 *   POST /api/visibility/reports-to/:userId { reportsTo, reason }         (admin.update | hr.approve)
 *   POST /api/visibility/transfer           { from, to, modules, reason, apply }  (admin.update | hr.approve)
 */
export function installVisibility(app, { authenticate, requirePermission }) {
  const r = Router();
  const json = express.json({ limit: '64kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data) => res.json({ data, meta: null, error: null });
  r.use(authenticate);
  r.get('/me', run(async (req, res) => send(res, await v.me(req.user))));
  r.get('/employees/:userId', requirePermission('admin.read', 'admin.update'), run(async(req,res)=>send(res,await v.employeeRules(req.params.userId))));
  r.put('/employees/:userId', requirePermission('admin.update'), json, run(async(req,res)=>send(res,await v.saveEmployeeRules({userId:req.params.userId,levels:req.body?.levels,version:req.body?.version,reason:req.body?.reason,actor:req.user}))));
  r.get('/rules', requirePermission('admin.read', 'admin.update'), run(async (req, res) => send(res, await v.rules())));
  r.put('/rules', requirePermission('admin.update'), json, run(async (req, res) => send(res, await v.saveRules({ changes: req.body?.changes, reason: req.body?.reason, actor: req.user }))));
  r.post('/reports-to/:userId', requirePermission('admin.update', 'hr.approve'), json, run(async (req, res) => send(res, await v.setReportsTo({ userId: req.params.userId, reportsTo: req.body?.reportsTo, reason: req.body?.reason, actor: req.user }))));
  r.post('/transfer', requirePermission('admin.update', 'hr.approve'), json, run(async (req, res) => send(res, await v.transfer({ ...req.body, actor: req.user }))));
  r.use((e, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = Number(e.status || e.statusCode) || (/^(CastError|BSONError)$/.test(e.name) ? 400 : 500);
    if (status >= 500 && !e.expose) console.error('[visibility]', req.originalUrl, e);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || e.expose ? e.message : 'Something went wrong.', code: e.code || 'ERROR' } });
  });
  app.use('/api/visibility', r);
}
export default installVisibility;
