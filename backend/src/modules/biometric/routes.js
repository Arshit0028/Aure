import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import * as store from '../../services/biometric/store.js';
import { logger } from '../../config/logger.js';

/**
 * /api/biometric — where the OnTime bridge on the HR PC (sync.ps1) delivers (round 119).
 *
 *   POST /employees       { rows: [...] }  1–500 OnTime employees      → { accepted }
 *   POST /punches         { rows: [...] }  1–500 raw punches            → { accepted }
 *   POST /daily/batch     { snapshotId, batch, rows }                    → { accepted }
 *   POST /daily/complete  { snapshotId, batchCount, rowCount }           → { published, rowCount }
 *   POST /heartbeat       {}                                             → { ok: true }
 *
 * Bearer token only — BIOMETRIC_SYNC_TOKEN (64 hex) with BIOMETRIC_SOURCE_ID, both set on the
 * server (Render), never in the web app. Without them the endpoint answers 503 and stores nothing.
 * Wrong token: 401, and an address that keeps guessing is held off for 15 minutes. No ERP login
 * reaches these routes, and the token reaches nothing else.
 *
 * Mounted before the ERP's general request limits: the first sync sends the whole punch history
 * (≈510 batches) in one go.
 */
export function createBiometricRouter() {
  const r = Router();
  const guesses = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 30, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: 'Too many failed attempts — wait 15 minutes' }),
  });
  r.use((req, res, next) => {
    const cfg = store.syncConfig();
    if (!cfg) return res.status(503).json({ error: 'Biometric sync is not configured on this server' });
    return guesses(req, res, () => {
      if (!store.tokenMatches(req.get('authorization'), cfg.token)) return res.sendStatus(401);
      req.biometricSource = cfg.source;
      /* The token is the authorization for these writes (the ERP's unguarded-write check). */
      req.authz = { decided: true, rule: 'biometric-sync-token' };
      return next();
    });
  });
  const run = (fn) => async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      const status = Number(e.status) || 500;
      if (status >= 500) logger.error({ err: e.message, path: req.path }, 'biometric sync failed');
      res.status(status).json({ error: status >= 500 ? 'Sync failed; retry safely' : e.message });
    }
  };
  r.post('/employees', run(async (req) => ({ accepted: await store.upsertEmployees(req.biometricSource, store.cleanRows('employees', req.body)) })));
  r.post('/punches', run(async (req) => ({ accepted: await store.upsertPunches(req.biometricSource, store.cleanRows('punches', req.body)) })));
  r.post('/daily/batch', run(async (req) => ({ accepted: await store.stageDailyBatch(req.biometricSource, req.body) })));
  r.post('/daily/complete', run(async (req) => store.completeDaily(req.biometricSource, req.body, { log: (m) => logger.info(m) })));
  r.post('/heartbeat', run(async (req) => { await store.heartbeat(req.biometricSource); return { ok: true }; }));
  r.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return r;
}

export default createBiometricRouter;
