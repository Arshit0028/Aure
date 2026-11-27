import express, { Router } from 'express';
import mongoose from 'mongoose';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import { STAGES, PHASES, COMMERCIAL_CHECKLIST, TECHNICAL_CHECKLIST } from '../../services/o2c/stages.js';
import policy from '../../services/o2c/policy.js';
import { deriveMany } from '../../services/o2c/derive.js';
import { tracker } from '../../services/o2c/tracker.js';
import { JOURNEY, journeyOf, controlTower } from '../../services/o2c/journey.js';
import { seeOf } from '../orderFlow/routes.js';
import { portfolio } from '../../services/o2c/overview.js';
import { notFound } from '../../utils/errors.js';

/**
 * Order-to-cash control tower — /api/o2c. It tracks; it does no work.
 *
 *   GET  /process                       the stage codes, phases, the eight journey stages, checklists
 *   GET  /policy · PUT /policy          gate switches (Setup › Order workflow; admin, with a reason)
 *   GET  /orders?journey=&stage=&department=&attention=&search=&include=closed&limit=
 *                                       every open order, its journey stage and the desk it waits on
 *   GET  /orders/:id                    the detailed steps (O2C-101 … 707) with their evidence
 *   GET  /orders/:id/tower              the whole sales order in one view: journey, design (design no.,
 *                                       BOM and revision, drawings, finalised cost), work orders, PDI,
 *                                       dispatch documents, invoices and payment, cost and margin
 *
 * Every change to an order is made by its department (modules/orderFlow/routes.js:
 * /api/sales/order-flow, /api/design/orders, /api/production/handovers, /api/quality,
 * /api/dispatch, /api/accounts/receivables); this router reads what they recorded.
 */

const READ = ['sales.read', 'design.read', 'production.read', 'costing.read', 'accounts.read', 'quality.read', 'dispatch.read', 'inventory.read', 'purchase.read', 'admin.read'];
const read = guard(...READ, { label: 'O2C read' });
const admin = guard('admin.update', { label: 'O2C policy' });

const router = Router();
const json = express.json({ limit: '256kb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, meta = null) => res.json({ data, meta, error: null });
const id = (req) => { if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Sales order not found.'); return req.params.id; };

router.use(authenticate);

router.get('/process', read, run(async (req, res) => send(res, { phases: PHASES, stages: STAGES, journey: JOURNEY.map(({ key, label, department }) => ({ key, label, department })), commercialChecklist: COMMERCIAL_CHECKLIST, technicalChecklist: TECHNICAL_CHECKLIST })));
router.get('/policy', read, run(async (req, res) => send(res, await policy.getPolicy())));
router.put('/policy', admin, json, run(async (req, res) => send(res, await policy.setPolicy(req.body || {}, req.user))));

/* Round 110 — automation from sales to dispatch (services/orderAutomation.js). */
const auto = () => import('../../services/orderAutomation.js');
const anyDesk = guard('sales.update', 'design.update', 'production.update', 'inventory.update', 'purchase.update', 'quality.update', 'dispatch.update', 'accounts.update', 'approvals.approve', 'admin.update', { label: 'Remind a desk' });
router.get('/automation', read, run(async (req, res) => send(res, await (await auto()).automationView())));
router.put('/automation', admin, json, run(async (req, res) => send(res, await (await auto()).saveAutomationSettings({ value: req.body?.settings || {}, reason: req.body?.reason, actor: req.user }))));
router.get('/orders/:id/automation', read, run(async (req, res) => send(res, await (await auto()).orderAutomationView(id(req)))));
router.post('/orders/:id/remind', anyDesk, run(async (req, res) => send(res, await (await auto()).sendOrderReminders({ soId: id(req), force: true, actor: req.user }))));

router.get('/orders', read, run(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 200);
  const q = { deletedAt: null };
  if (req.query.include !== 'closed') q.status = { $nin: ['CANCELLED', 'CLOSED'] };
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    q.$or = [{ number: rx }, { customerPoNumber: rx }];
  }
  const sos = await mongoose.model('SalesOrder').find(q).sort({ date: -1, createdAt: -1 }).limit(limit).select('_id').lean();
  let rows = await deriveMany(sos.map((s) => s._id));
  const custIds = [...new Set(rows.map((r) => String(r.order.customer)).filter(Boolean))];
  const customers = new Map((await mongoose.model('Customer').find({ _id: { $in: custIds } }).select('name code').lean()).map((c) => [String(c._id), c]));
  rows = rows.map((r) => ({ ...r, journey: journeyOf(r), order: { ...r.order, customer: customers.get(String(r.order.customer)) || null }, stages: undefined }));
  /*
   * The board gets what the board draws.
   *
   * Each row used to carry the whole derived order — every journey stage with its dates and its
   * own attention list, and the seven phases — about 3 kB a row, 600 kB for a screen of 200. The
   * board draws one dot per journey stage, the current step, the customer and the value; the
   * phases it never touched. Trimmed here, the same screen is a fifth of the size, which is the
   * difference between instant and a wait on a plant's connection. The order's own page
   * (/o2c/orders/:id) still returns everything.
   */
  const lean = (r) => ({
    order: r.order,
    enforced: r.enforced,
    current: { code: r.current.code, name: r.current.name, department: r.current.department, status: r.current.status, summary: r.current.summary },
    journey: { current: r.journey.current, stages: r.journey.stages.map((s) => ({ key: s.key, label: s.label, department: s.department, status: s.status, done: s.done, total: s.total })) },
    attention: r.attention.length,
  });
  const byJourney = Object.fromEntries(JOURNEY.map((j) => [j.key, rows.filter((r) => r.journey.current === j.key).length]));
  if (req.query.journey) rows = rows.filter((r) => r.journey.current === req.query.journey);
  if (req.query.stage) rows = rows.filter((r) => r.current.code === req.query.stage || r.current.code.startsWith(`${req.query.stage}`));
  if (req.query.department) {
    /* Costing became the design department's job: an old "Costing" filter (bookmark) means Design. */
    const dep = String(req.query.department).toLowerCase() === 'costing' ? 'design' : String(req.query.department).toLowerCase();
    rows = rows.filter((r) => String(r.current.department).toLowerCase().includes(dep));
  }
  if (req.query.attention === 'true') rows = rows.filter((r) => r.attention.length);
  const counts = {};
  for (const r of rows) counts[r.current.code] = (counts[r.current.code] || 0) + 1;
  send(res, rows.map(lean), { count: rows.length, byStage: counts, byJourney });
}));

/*
 * The portfolio (round 99): every open order with its delay against the committed date, the
 * department holding it and for how long, its costing and money (to those who may see them),
 * and what is waiting on a decision across the plant. services/o2c/overview.js.
 */
router.get('/overview', read, run(async (req, res) => {
  const out = await portfolio({ user: req.user, see: seeOf(req), include: req.query.include === 'closed' ? 'closed' : 'open', limit: req.query.limit, fresh: req.query.refresh === '1' || req.query.fresh === '1' });
  send(res, out.rows, { summary: out.summary, departments: out.departments, decisions: out.decisions, journeys: out.journeys, sees: seeOf(req) });
}));

/*
 * Actual cost and profit for up to 40 orders at a time, filled in after the portfolio has drawn —
 * each one works through every work order's issues and bookings, so the table never waits on it.
 * Profit is for whoever sees profit; everyone else gets 403 rather than a quiet blank.
 */
router.get('/overview/profit', guard('profit.read', 'approvals.approve', { label: 'O2C profit', allowMixedTiers: true }), run(async (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter((x) => mongoose.isValidObjectId(x)).slice(0, 40);
  const { soProfit } = await import('../../services/soProfit.js');
  const { remember } = await import('../../services/shortCache.js');
  const out = {};
  let i = 0;
  const worker = async () => {
    while (i < ids.length) {
      const soId = ids[i]; i += 1;
      // eslint-disable-next-line no-await-in-loop
      const p = await remember(`o2c:profit:${soId}`, 60_000, () => soProfit(soId)).catch(() => null);
      if (p) out[soId] = { revenue: p.revenue, actualCost: p.actualCost, costStarted: p.costStarted, costComplete: p.costComplete, actualProfit: p.profit, marginPct: p.marginPct, expectedMarginPct: p.expectedMarginPct, costVariancePct: p.costVariancePct };
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  send(res, out);
}));

router.get('/orders/:id', read, run(async (req, res) => send(res, await tracker(id(req)))));
router.get('/orders/:id/tower', read, run(async (req, res) => {
  const out = await controlTower(id(req), { see: seeOf(req) });
  if (!out) throw notFound('Sales order not found.');
  send(res, out);
}));

export default router;
