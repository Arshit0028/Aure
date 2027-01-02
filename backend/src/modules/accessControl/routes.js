import express, { Router } from 'express';
import * as ac from '../../services/accessControl.js';
import { OPERATIONAL_DIVISIONS } from '../../services/prDivisions.js';
import * as plants from '../../services/plantIsolation.js';
import { workspaceShopfloors } from '../../services/shopfloors.js';
import { homePlant } from '../../tenancy/plantScope.js';
import { SS_FLOORS } from '../../tenancy/shopfloorPolicy.js';

/**
 * /api/access — divisions, people, exceptions, policy, denied attempts.
 * Reads: admin.read. Changes: management or administrators only (checked in the service too).
 */
export function installAccessControl(app, { authenticate, requirePermission }) {
  const r = Router();
  const json = express.json({ limit: '64kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data) => res.json({ data, meta: null, error: null });
  const read = requirePermission('admin.read');
  const write = read; // and the service allows only management / administrators to change anything
  r.use(authenticate);
  /* Anyone signed in: their own divisions (banner, division choice on general requisitions). */
  r.get('/me', run(async (req, res) => send(res, await ac.myAccess(req.user))));
  r.get('/divisions', read, run(async (req, res) => send(res, await ac.divisions())));
  r.get('/operational-divisions', read, run(async (req,res)=>{
    const boundaries=(await ac.divisions()).filter(d=>d.active!==false);
    const options=OPERATIONAL_DIVISIONS.map(d=>({...d,_id:d.code,boundaryIds:boundaries.filter(b=>!d.parent||b.code===d.parent).flatMap(b=>[String(b._id),b.code])}));
    const floors=(await workspaceShopfloors()).filter(f=>SS_FLOORS.includes(f.key));
    if(floors.length){
      const plant=String(await homePlant());
      options.push(...floors.map(f=>({_id:f.key,code:f.key,name:f.label,plantFloor:true,plant,boundaryIds:[]})));
    }
    send(res,options);
  }));
  r.put('/divisions', write, json, run(async (req, res) => send(res, await ac.saveDivision({ body: req.body, actor: req.user }))));
  r.get('/people', read, run(async (req, res) => send(res, await ac.people())));
  r.post('/people/bulk', write, json, run(async (req, res) => send(res, await ac.assignPeople({ body: req.body, actor: req.user }))));
  r.patch('/people/:id', write, json, run(async (req, res) => send(res, await ac.assignPerson({ userId: req.params.id, body: req.body, actor: req.user }))));
  r.patch('/people/:id/shopfloors', write, json, run(async (req, res) => send(res, await ac.assignShopfloors({ userId: req.params.id, body: req.body, actor: req.user }))));
  r.post('/sync-shopfloors', write, json, run(async (req, res) => send(res, await ac.syncFromShopfloors({ body: req.body, actor: req.user }))));
  r.get('/exceptions', read, run(async (req, res) => send(res, await ac.grants())));
  r.post('/exceptions', write, json, run(async (req, res) => send(res, await ac.grant({ body: req.body, actor: req.user }))));
  r.post('/exceptions/:id/revoke', write, json, run(async (req, res) => send(res, await ac.revoke({ id: req.params.id, body: req.body, actor: req.user }))));
  r.get('/policy', read, run(async (req, res) => send(res, await ac.preflight())));
  r.post('/policy', write, json, run(async (req, res) => send(res, await ac.setPolicy({ activate: Boolean(req.body?.activate), reason: req.body?.reason, actor: req.user }))));
  r.get('/denials', read, run(async (req, res) => send(res, await ac.denials(req.query))));
  /* Plant isolation: who works where, records without a plant, the strict switch. */
  r.get('/plants', read, run(async (req, res) => send(res, await plants.overview())));
  r.post('/plants/strict', write, json, run(async (req, res) => send(res, await plants.setStrict({ on: Boolean(req.body?.on), reason: req.body?.reason, actor: req.user }))));
  /* Records with no plant (invisible to people assigned to a plant): preview, then give them one. */
  r.post('/plants/backfill', write, json, run(async (req, res) => send(res, await plants.assignMissingPlants({
    apply: req.body?.apply === true, defaultPlant: req.body?.defaultPlant || null, reason: req.body?.reason, actor: req.user,
  }))));
  r.use((e, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = Number(e.status || e.statusCode) || (/^(CastError|BSONError)$/.test(e.name) ? 400 : 500);
    if (status >= 500 && !e.expose) console.error('[access]', req.originalUrl, e);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || e.expose ? e.message : 'Something went wrong.', code: e.code || 'ERROR', ...(e.details ? { details: e.details } : {}) } });
  });
  app.use('/api/access', r);

  /* Guards in front of Setup › Plant setup's own create / update / delete. */
  const guard = (fn) => [authenticate, json, run(async (req, res, next) => { await fn(req); next(); })];
  const fail = (e, req, res, next) => (e?.code === 'PLANT_HAS_DATA' || e?.code === 'PLANT_IDENTITY_LOCKED'
    ? res.status(409).json({ data: null, meta: null, error: { message: e.message, code: e.code } }) : next(e));
  app.delete('/api/admin/plants/:id', ...guard((req) => plants.guardPlantDelete(req.params.id)), fail);
  app.put('/api/admin/plants/:id', ...guard((req) => plants.guardPlantIdentity(req.params.id, req.body)), fail);
  app.patch('/api/admin/plants/:id', ...guard((req) => plants.guardPlantIdentity(req.params.id, req.body)), fail);
}
export default installAccessControl;

