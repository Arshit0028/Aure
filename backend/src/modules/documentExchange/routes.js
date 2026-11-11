import express, { Router } from 'express';
import mongoose from 'mongoose';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import exchange from '../../services/documentExchange.js';
import { notFound } from '../../utils/errors.js';

/**
 * Document exchange between Sales and Design (/api/document-exchange).
 *
 *   GET  /inbox?side=SALES|DESIGN&state=pending|sent|all     a department's transmittals
 *   GET  /:entityType/:entityId                               a record's exchange (OrderInquiry, SalesOrder)
 *   POST /:entityType/:entityId/send     { from, documentIds, note }
 *   POST /transmittals/:id/review        { reviews: [{ doc, status: ACCEPTED|NOT_ACCEPTED|ON_HOLD, remark }] }
 *
 * Who may send or answer for which side, and which records a person sees, is decided in
 * services/documentExchange.js on top of these guards.
 */

const json = express.json({ limit: '128kb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, meta = null) => res.json({ data, meta, error: null });

export const documentExchangeRouter = Router();
{
  const r = documentExchangeRouter;
  const read = guard('sales.read', 'design.read', { label: 'Document exchange read' });
  const write = guard('sales.create', 'sales.update', 'design.update', { label: 'Document exchange' });
  r.use(authenticate);
  r.get('/inbox', read, run(async (req, res) => {
    const out = await exchange.inbox({ side: req.query.side, state: req.query.state || 'pending', q: req.query.q, actor: req.user });
    send(res, out.rows, { counts: out.counts, count: out.rows.length });
  }));
  r.post('/transmittals/:id/review', write, json, run(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Transmittal not found.');
    const t = await exchange.review({ id: req.params.id, reviews: req.body?.reviews, actor: req.user });
    send(res, await exchange.listFor({ entityType: t.entityType, entityId: t.entityId, actor: req.user }));
  }));
  r.get('/:entityType/:entityId', read, run(async (req, res) => send(res, await exchange.listFor({ entityType: req.params.entityType, entityId: req.params.entityId, actor: req.user }))));
  r.post('/:entityType/:entityId/send', write, json, run(async (req, res) => {
    await exchange.send({ entityType: req.params.entityType, entityId: req.params.entityId, from: req.body?.from, documentIds: req.body?.documentIds, note: req.body?.note, actor: req.user });
    res.status(201);
    send(res, await exchange.listFor({ entityType: req.params.entityType, entityId: req.params.entityId, actor: req.user }));
  }));
}

export default documentExchangeRouter;
