import mongoose from 'mongoose';
import { PlantDocumentProfile, PlantNumberCounter, NUMBERED_KINDS } from '../models/plantDocuments.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { assertPlantAccess } from '../tenancy/plantScope.js';

/**
 * Per-plant document numbers.
 *
 *   NLG/2627/00001     prefix "NLG/", financial year 2026-27, sequence 1
 *
 * ── Why per plant ─────────────────────────────────────────────────────────
 *
 * GST (CGST Rule 46(b)) wants each registration's tax invoices numbered in one
 * consecutive series per financial year, at most 16 characters. Two plants are
 * two GSTINs; a shared series would interleave them and leave gaps in both.
 *
 * ── Guarantees ────────────────────────────────────────────────────────────
 *
 *   atomic        one $inc per number; concurrent invoices never share one
 *   consecutive   a number is taken only when the document is being created;
 *                 there is no "reserve" that can be abandoned
 *   FY reset      the counter key includes the Indian financial year (Apr–Mar)
 *   prefix lock   the prefix in force when a year's first number was issued is
 *                 used for the whole year — editing it mid-year applies from
 *                 the next April, so a year's series never changes shape
 *   collision     if a number already exists (imported data, restored
 *                 backup), the next one is taken and the skip is audited
 *   fallback      a plant/kind with no series configured uses the caller's
 *                 global series, so nothing breaks before setup
 */

const pad = (n, width) => String(n).padStart(width, '0');

/**
 * Indian financial year for a date: Apr 2026–Mar 2027 → "2627".
 *
 * Read in IST, not server time: on a UTC server an invoice raised at 00:30 IST
 * on 1 April is still 31 March in UTC and would land in the previous year.
 */
const IST_PARTS = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' });
export function financialYear(date = new Date()) {
  const parts = Object.fromEntries(IST_PARTS.formatToParts(new Date(date)).map((p) => [p.type, p.value]));
  const year = Number(parts.year);
  const startYear = Number(parts.month) >= 4 ? year : year - 1;
  return `${String(startYear).slice(2)}${String(startYear + 1).slice(2)}`;
}

export const formatNumber = (prefix, fy, seq, padding = 5) => `${prefix}${fy}/${pad(seq, padding)}`;

function assertKind(kind) {
  if (!NUMBERED_KINDS.includes(kind)) {
    throw badRequest(`Numbering is configured for ${NUMBERED_KINDS.join(', ')} only; "${kind}" is not one of them.`);
  }
}

const seriesOf = (profile, kind) => {
  const n = profile?.numbering;
  const s = n instanceof Map ? n.get(kind) : n?.[kind];
  return s?.prefix ? { prefix: s.prefix, padding: s.padding || 5, startAt: s.startAt || 1 } : null;
};

/**
 * The next number for a document, taken atomically.
 *
 * @param {string}   kind      SALES_INVOICE | DELIVERY_CHALLAN | PURCHASE_ORDER
 * @param {object}   opts
 * @param {string}   opts.plant     plant id; without one the fallback is used
 * @param {Date}     opts.date      document date (decides the financial year)
 * @param {Function} opts.fallback  async () => number from the global series
 * @param {Function} opts.exists    async (number) => boolean — collision check
 * @param {object}   opts.actor     for the audit line when a collision is skipped
 */
export async function nextDocumentNumber(kind, { plant, date = new Date(), fallback, exists, actor } = {}) {
  assertKind(kind);
  const plantId = plant && mongoose.isValidObjectId(String(plant)) ? String(plant) : null;
  const profile = plantId ? await PlantDocumentProfile.findOne({ plant: plantId, isActive: true }).select('numbering').lean() : null;
  const series = seriesOf(profile, kind);

  if (!series) {
    if (!fallback) throw conflict(`No ${kind.replace(/_/g, ' ').toLowerCase()} series is configured for this plant.`);
    return fallback();
  }

  const fy = financialYear(date);
  const key = { plant: plantId, kind, fy };

  /* First number of the year creates the counter with the prefix locked and the
     sequence positioned so the first $inc lands on startAt. Two first numbers
     at once race on the unique index; the loser simply retries the $inc. */
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await PlantNumberCounter.updateOne(
        key,
        { $setOnInsert: { ...key, prefix: series.prefix, seq: series.startAt - 1, offset: 0 } },
        { upsert: true },
      );
      break;
    } catch (err) {
      if (err?.code !== 11000 || attempt === 1) throw err;
    }
  }

  for (let skips = 0; skips < 25; skips += 1) {
    const counter = await PlantNumberCounter.findOneAndUpdate(key, { $inc: { seq: 1 } }, { new: true }).lean();
    const number = formatNumber(counter.prefix, fy, counter.seq, series.padding);
    if (number.length > 16) {
      throw conflict(`${number} is ${number.length} characters; GST allows 16. Shorten the ${kind} prefix or padding.`);
    }
    if (!exists || !(await exists(number))) return number;

    await recordAudit({
      action: 'UPDATE', module: 'admin', entityType: 'PlantNumberCounter', entityNumber: `${kind}/${fy}`, actor,
      message: `${number} already exists; skipped to keep numbers unique`,
    }).catch(() => {});
  }
  throw conflict(`Could not find a free ${kind} number after 25 attempts — the counter is far behind existing documents. Set the next number in Setup › Plant documents › Numbering.`);
}

/* -------------------------------------------------------------------------- *
 * Administration
 * -------------------------------------------------------------------------- */

/** Series, this year's counters, and the next number each would issue. */
export async function numberingStatus(plantId, date = new Date()) {
  if (!mongoose.isValidObjectId(String(plantId))) throw notFound('Plant not found');
  await assertPlantAccess(plantId, 'Plant');
  const profile = await PlantDocumentProfile.findOne({ plant: plantId }).select('numbering').lean();
  const fy = financialYear(date);
  const counters = await PlantNumberCounter.find({ plant: plantId }).sort({ fy: -1 }).lean();

  return {
    financialYear: fy,
    kinds: NUMBERED_KINDS.map((kind) => {
      const series = seriesOf(profile, kind);
      const current = counters.find((c) => c.kind === kind && c.fy === fy) || null;
      const prefixInForce = current?.prefix || series?.prefix || null;
      const nextSeq = current ? current.seq + 1 : series?.startAt || 1;
      return {
        kind,
        series,
        configured: Boolean(series),
        thisYear: current ? { prefix: current.prefix, lastSeq: current.seq, updatedAt: current.updatedAt } : null,
        next: prefixInForce ? formatNumber(prefixInForce, fy, nextSeq, series?.padding || 5) : null,
        prefixChangePending: Boolean(current && series && current.prefix !== series.prefix),
        history: counters.filter((c) => c.kind === kind && c.fy !== fy).map((c) => ({ fy: c.fy, prefix: c.prefix, lastSeq: c.seq })),
      };
    }),
  };
}

/** Saves the series definitions. Validation (prefix shape, 16-char limit) is on the schema. */
export async function saveSeries(plantId, numbering = {}, actor) {
  await assertPlantAccess(plantId, 'Plant');
  const profile = await PlantDocumentProfile.findOne({ plant: plantId });
  if (!profile) throw notFound('Set up this plant’s document profile before its numbering.');

  const next = new Map();
  for (const [kind, s] of Object.entries(numbering || {})) {
    assertKind(kind);
    if (!s || !String(s.prefix || '').trim()) continue; // blank prefix = use the global series
    next.set(kind, {
      prefix: String(s.prefix).trim().toUpperCase(),
      padding: Number(s.padding) || 5,
      startAt: Math.max(1, Number(s.startAt) || 1),
    });
  }
  profile.numbering = next;
  profile.version += 1;
  profile.updatedBy = actor?._id;
  try {
    await profile.save();
  } catch (err) {
    if (err?.name === 'ValidationError') throw badRequest(Object.values(err.errors).map((e) => e.message).join(' '));
    throw err;
  }

  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'PlantDocumentProfile', entityId: profile._id, actor,
    message: `Numbering saved: ${[...next.entries()].map(([k, v]) => `${k}=${v.prefix}…${'0'.repeat(v.padding)}`).join(', ') || 'all global'}`,
  });
  return numberingStatus(plantId);
}

/**
 * Moves this year's counter forward — for continuing a series started in
 * another system mid-year. Never backwards: going back would reissue numbers
 * already on documents a customer holds.
 */
export async function setNextNumber(plantId, kind, nextSeq, actor) {
  await assertPlantAccess(plantId, 'Plant');
  assertKind(kind);
  const n = Number(nextSeq);
  if (!Number.isInteger(n) || n < 1) throw badRequest('The next number must be a whole number of at least 1.');

  const profile = await PlantDocumentProfile.findOne({ plant: plantId }).select('numbering').lean();
  const series = seriesOf(profile, kind);
  if (!series) throw badRequest(`Configure a ${kind} series for this plant first.`);

  const fy = financialYear();
  const key = { plant: plantId, kind, fy };
  const current = await PlantNumberCounter.findOne(key).lean();
  if (current && n <= current.seq) {
    throw conflict(`${formatNumber(current.prefix, fy, current.seq, series.padding)} has already been issued. The next number can only move forward.`);
  }

  await PlantNumberCounter.updateOne(
    key,
    { $set: { seq: n - 1 }, $setOnInsert: { plant: plantId, kind, fy, prefix: series.prefix, offset: 0 } },
    { upsert: true },
  );
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'PlantNumberCounter', entityNumber: `${kind}/${fy}`, actor,
    message: `Next number set to ${formatNumber(current?.prefix || series.prefix, fy, n, series.padding)}`,
  });
  return numberingStatus(plantId);
}

export default { nextDocumentNumber, numberingStatus, saveSeries, setNextNumber, financialYear, formatNumber };
