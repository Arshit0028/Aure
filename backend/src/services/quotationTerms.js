import mongoose from 'mongoose';
import { TermsTemplate } from '../models/salesCrm.js';
import { groupOf } from './productCatalog.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

/**
 * Quotation terms and conditions — the template library and how a quotation takes its terms.
 *
 * ── The template ───────────────────────────────────────────────────────────
 *
 *   headline terms   payment, delivery, warranty (printed above the clause list)
 *   variables        advance %, delivery weeks, warranty months … each with a standard value
 *                    and the range Sales may offer
 *   clauses          numbered; each mandatory or not, fixed or editable; text may use
 *                    {{terms.<variable>}}, {{plant.*}} and {{doc.*}} placeholders
 *
 * Lifecycle (maker–checker): DRAFT → submitted (PENDING) → APPROVED by Sales management, never by
 * the person who drafted it. An approved template is never edited in place: a revision is a new
 * version with its own approval, and retiring stops it being offered. Every step is audited.
 *
 * ── A quotation ────────────────────────────────────────────────────────────
 *
 * The approved template is rendered with the quotation's values and COPIED onto the quotation
 * (`terms`, the headline terms, `termsValues`, the template code and version). The copy is what
 * prints and what the customer accepts; the quotation locks when sent, and later template
 * revisions never touch it. Sales may offer a different value, reword an editable clause or add a
 * special one — each recorded in `termsDeviations` for the approver — but cannot drop a mandatory
 * clause, reword a fixed one, or offer a value outside the template's range.
 *
 * Which template applies: one made for the customer, then the default for the quotation's
 * product group, then the general default — approved and active only.
 */

const S = (v) => String(v?._id ?? v ?? '');
const txt = (v, max = 4000) => String(v ?? '').trim().slice(0, max);
const nameOf = (u) => u?.name || u?.email || null;
const KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
export const VARIABLE_TYPES = ['number', 'percent', 'days', 'weeks', 'months', 'text'];
export const CLAUSE_CATEGORIES = ['Commercial', 'Delivery', 'Technical', 'Warranty', 'Legal'];
export const GROUP_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

/* -------------------------------------------------------------------------- *
 * Standard templates (starting points — reviewed and approved before use)
 * -------------------------------------------------------------------------- */

/**
 * NEMR's own terms of sale, as used on its quotations. The values a salesperson changes from
 * quotation to quotation are variables; company and bank details print from the quotation's plant
 * profile ({{plant.*}}, {{bank.*}}), so a quotation from another plant never carries this plant's
 * GSTIN or account.
 */
const NEMR_TEMPLATE = Object.freeze({
  code: 'TC-STD',
  name: 'NEMR standard terms',
  description: 'NEMR Industries standard terms of sale for quotations.',
  appliesTo: ['Quotation'],
  paymentTerms: '{{terms.advancePct}}% advance along with order & the balance {{terms.balancePct}}% against Proforma Invoice before dispatch of the Material.',
  deliveryTerms: '{{terms.deliveryPeriod}} from the date of Order/advance payment.',
  warrantyTerms: '{{terms.warrantyMonths}} Month from the actual dispatch date of each unit against any Manufacturing assembly defect only.',
  variables: [
    { key: 'advancePct', label: 'Advance along with order', type: 'percent', default: 50, min: 0, max: 100, help: 'The balance (100 − advance) is worked out for you.' },
    { key: 'freight', label: 'Freight', type: 'text', default: 'Ex-Works, Solan, Freight Extra as Actual' },
    { key: 'deliveryPeriod', label: 'Delivery period', type: 'text', default: '12-15 days', help: 'e.g. 12-15 days, 4-6 weeks' },
    { key: 'warrantyMonths', label: 'Warranty from unit dispatch date', type: 'months', default: 12, min: 0, max: 60 },
    { key: 'validityDays', label: 'Offer validity', type: 'days', default: 7, min: 1, max: 90 },
  ],
  clauses: [
    ['PAYMENT', 'Commercial', 'Payment terms', '{{terms.advancePct}}% advance along with order & the balance {{terms.balancePct}}% against Proforma Invoice before dispatch of the Material.', true, true],
    ['FREIGHT', 'Delivery', 'Freight', '{{terms.freight}}.', true, true],
    ['PACKAGING', 'Delivery', 'Packaging', 'Material is packed in standard plastic foil. In case hard packaging is needed the charges will be extra at actual.', false, true],
    ['DELIVERY', 'Delivery', 'Delivery', '{{terms.deliveryPeriod}} from the date of Order/advance payment.', true, true],
    ['WARRANTY', 'Warranty', 'Warranty', '{{terms.warrantyMonths}} Month from date of delivery against any Manufacturing assembly defect only. Consumables like HRC Fuses, contactors, auxiliary contacts & coils are not covered under warranty.', true, true],
    ['VALIDITY', 'Commercial', 'Validity', 'This offer is valid for {{terms.validityDays}} days or till the switchgear price revision.', true, true],
    ['INSTALLATION', 'Technical', 'Installation, testing and commissioning', 'Installation, Testing & Commissioning will be in customer scope, however support will be provided subject to mutual agreement. Extra charges will be applicable for on-site technical support as per man day basis.', false, true],
    ['PURCHASE_ORDER', 'Legal', 'Purchase order', 'In favour of: {{plant.legalName}}\nAddress: {{plant.address}}\nGST No: {{plant.gstin}}, TAN No: {{plant.tan}}', true, false],
    ['INSURANCE', 'Delivery', 'Insurance', 'Transit insurance if required, to be arranged by the customer at their cost.', false, true],
    ['BANK_DETAILS', 'Commercial', 'Bank details', 'Bank Name: {{bank.name}}, Branch: {{bank.branch}}\nBank Account No: {{bank.accountNumber}}, RTGS/NEFT IFSC: {{bank.ifsc}}', true, false],
  ].map(([key, category, heading, body, mandatory, editable], i) => ({ key, category, heading, body, mandatory, editable, sortOrder: i + 1 })),
});

const EXTENDED_TEMPLATE = Object.freeze({
  code: 'TC-EXT',
  name: 'Extended terms — transformers, panels and equipment (with legal clauses)',
  description: 'General terms of sale for supply of transformers, HT/LT panels and electrical / medical equipment from our works.',
  appliesTo: ['Quotation'],
  paymentTerms: '{{terms.advancePct}}% advance with the purchase order; balance {{terms.balanceMode}}.',
  deliveryTerms: 'Within {{terms.deliveryWeeks}} weeks from receipt of a techno-commercially clear purchase order with the advance and approved drawings.',
  warrantyTerms: '{{terms.warrantyCommissioningMonths}} months from commissioning or {{terms.warrantySupplyMonths}} months from the date of supply, whichever is earlier.',
  variables: [
    { key: 'priceBasis', label: 'Price basis', type: 'text', default: 'ex-works {{plant.city}}', help: 'e.g. ex-works, FOR site, FOR destination' },
    { key: 'advancePct', label: 'Advance with the order', type: 'percent', default: 30, min: 0, max: 100 },
    { key: 'balanceMode', label: 'Balance payment', type: 'text', default: 'before dispatch, against our proforma invoice' },
    { key: 'interestPctPa', label: 'Interest on delayed payment (% a year)', type: 'percent', default: 18, min: 0, max: 24 },
    { key: 'deliveryWeeks', label: 'Delivery period', type: 'weeks', default: 8, min: 1, max: 104 },
    { key: 'drawingApprovalDays', label: 'Customer drawing approval within', type: 'days', default: 7, min: 1, max: 60 },
    { key: 'inspectionNoticeDays', label: 'Inspection call notice', type: 'days', default: 7, min: 1, max: 30 },
    { key: 'warrantyCommissioningMonths', label: 'Warranty from commissioning', type: 'months', default: 12, min: 0, max: 60 },
    { key: 'warrantySupplyMonths', label: 'Warranty from supply', type: 'months', default: 18, min: 0, max: 72 },
    { key: 'ldPctPerWeek', label: 'Liquidated damages per week of delay', type: 'percent', default: 0.5, min: 0, max: 2 },
    { key: 'ldCapPct', label: 'Liquidated damages limit', type: 'percent', default: 5, min: 0, max: 10 },
    { key: 'storageGraceDays', label: 'Free storage after readiness', type: 'days', default: 15, min: 0, max: 90 },
  ],
  clauses: [
    ['PRICES', 'Commercial', 'Prices', 'Prices are in Indian Rupees on {{terms.priceBasis}} basis and are firm for the validity of this offer. They cover the scope of supply in the commercial offer; anything not expressly included is excluded.', true, true],
    ['TAXES', 'Commercial', 'Taxes and duties', 'GST is extra at the rate applicable on the date of invoice. Any new tax, duty or levy, or a change in rate, imposed after the date of this offer is to the customer\'s account.', true, false],
    ['PAYMENT', 'Commercial', 'Payment', '{{terms.advancePct}}% advance with the purchase order and the balance {{terms.balanceMode}}. Payment by RTGS / NEFT in favour of {{plant.legalName}} to the account shown in this quotation. The delivery period runs from receipt of the advance.', true, true],
    ['DELAYED_PAYMENT', 'Commercial', 'Delayed payment', 'Amounts not paid when due carry interest at {{terms.interestPctPa}}% a year from the due date until paid. Dispatch may be held while any amount is overdue.', false, true],
    ['DELIVERY', 'Delivery', 'Delivery', 'Within {{terms.deliveryWeeks}} weeks from the latest of: receipt of a techno-commercially clear purchase order, receipt of the advance, and approval of drawings / GTP. Part deliveries are allowed unless the order states otherwise.', true, true],
    ['DRAWINGS', 'Technical', 'Drawings and approvals', 'We submit general arrangement drawings and guaranteed technical particulars for approval. The customer approves or comments within {{terms.drawingApprovalDays}} days; a later approval, or a change after approval, extends the delivery period and may revise the price.', false, true],
    ['INSPECTION', 'Technical', 'Inspection and testing', 'Routine tests are carried out at our works to the standard stated in the technical offer, and test certificates are furnished. Type tests, special tests and third-party inspection are charged extra unless included in the offer. The customer may witness the tests on {{terms.inspectionNoticeDays}} days\' notice of our inspection call; if not inspected in that time, the equipment is dispatched on our test certificates.', false, true],
    ['PACKING', 'Delivery', 'Packing', 'Standard packing suitable for road transport is included. Special or sea-worthy packing is charged extra.', false, true],
    ['FREIGHT', 'Delivery', 'Freight, transit insurance and unloading', 'Freight and transit insurance are to the customer\'s account unless included in the offer. Unloading, handling at site, foundations and civil works are in the customer\'s scope.', false, true],
    ['ERECTION', 'Technical', 'Erection and commissioning', 'Erection, testing and commissioning at site are not included. Supervision of erection and commissioning is available at our prevailing per-diem rates plus travel and lodging.', false, true],
    ['WARRANTY', 'Warranty', 'Warranty', 'We warrant the equipment against defects in design, material and workmanship for {{terms.warrantyCommissioningMonths}} months from commissioning or {{terms.warrantySupplyMonths}} months from the date of supply, whichever is earlier. Defective parts are repaired or replaced, at our option, ex-works. Normal wear, consumables, and damage from improper storage, handling, installation, operation or maintenance, overloading, external causes or repairs by others are not covered.', true, true],
    ['LD', 'Delivery', 'Liquidated damages', 'If delivery is delayed for reasons attributable solely to us, liquidated damages of {{terms.ldPctPerWeek}}% of the ex-works value of the delayed portion apply for each completed week of delay, up to {{terms.ldCapPct}}% of that value. This is the customer\'s sole remedy for delay.', true, true],
    ['STORAGE', 'Delivery', 'Readiness and storage', 'If the customer does not take delivery within {{terms.storageGraceDays}} days of our notice of readiness, the equipment is stored at the customer\'s risk and cost, and payment due on dispatch falls due on that day.', false, true],
    ['RISK_TITLE', 'Legal', 'Risk and title', 'Risk passes to the customer on dispatch from our works, or on notice of readiness where the customer delays delivery. Title passes on receipt of full payment.', true, false],
    ['FORCE_MAJEURE', 'Legal', 'Force majeure', 'Neither party is liable for delay or failure caused by events beyond its reasonable control, including natural calamity, epidemic, war, riot, strike, fire, flood, government action and shortage of materials or transport. The delivery period extends by the duration of such events.', true, false],
    ['CANCELLATION', 'Legal', 'Cancellation', 'An accepted order may be cancelled only with our written consent, and the customer pays for work done, materials procured and commitments made up to the date of cancellation.', false, true],
    ['LIABILITY', 'Legal', 'Limitation of liability', 'Our total liability under or in connection with the order is limited to the value of the order. We are not liable for loss of profit, loss of production or any indirect or consequential loss.', true, false],
    ['JURISDICTION', 'Legal', 'Governing law and jurisdiction', 'The contract is governed by the laws of India. Disputes are subject to the exclusive jurisdiction of the courts at {{plant.city}}.', true, false],
    ['VALIDITY', 'Commercial', 'Validity', 'This offer is valid until {{doc.validUntil}}. Prices, delivery and these terms are binding only on our written acceptance of the purchase order.', true, false],
    ['ORDER', 'Legal', 'Placing the order', 'Purchase orders are to be placed on {{plant.legalName}}, GSTIN {{plant.gstin}}, quoting our quotation {{doc.number}}. These terms prevail over any terms in the customer\'s purchase order unless we agree otherwise in writing.', true, false],
  ].map(([key, category, heading, body, mandatory, editable], i) => ({ key, category, heading, body, mandatory, editable, sortOrder: i + 1 })),
});


/** The starting points offered on the template screen; NEMR's own terms are the standard. */
export const STANDARD_TEMPLATES = Object.freeze({ NEMR: NEMR_TEMPLATE, EXTENDED: EXTENDED_TEMPLATE });
export const STANDARD_TEMPLATE = NEMR_TEMPLATE;

/**
 * Values worked out from a variable, usable as {{terms.x}} without being variables themselves:
 * the balance is always what the advance leaves, so the two can never disagree on a quotation.
 */
export const DERIVED = Object.freeze({
  balancePct: { from: 'advancePct', label: 'Balance % (100 − advance)', calc: (v) => Math.round((100 - Number(v.advancePct)) * 100) / 100 },
});

/* -------------------------------------------------------------------------- *
 * Pure rules (tested)
 * -------------------------------------------------------------------------- */

/** A template body from a form: trimmed, keyed, ordered, validated. Throws 400 on a bad template. */
export function normaliseTemplate(body = {}, { partial = false } = {}) {
  const out = {};
  const problems = [];
  if (!partial || body.name !== undefined) { out.name = txt(body.name, 160); if (!out.name) problems.push('Give the template a name.'); }
  if (!partial || body.code !== undefined) {
    out.code = txt(body.code, 40).toUpperCase().replace(/[^A-Z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!out.code) problems.push('Give the template a code (e.g. TC-STD).');
  }
  for (const k of ['description', 'paymentTerms', 'deliveryTerms', 'warrantyTerms']) if (!partial || body[k] !== undefined) out[k] = txt(body[k], 2000);
  if (!partial || body.productGroups !== undefined) out.productGroups = [...new Set((body.productGroups || []).map((g) => String(g).toUpperCase()).filter((g) => GROUP_LETTERS.includes(g)))];
  if (!partial || body.appliesTo !== undefined) out.appliesTo = ['Quotation', ...((body.appliesTo || []).filter((a) => ['ProformaInvoice', 'SalesOrder'].includes(a)))];
  if (!partial || body.customer !== undefined) out.customer = body.customer && mongoose.isValidObjectId(S(body.customer)) ? S(body.customer) : null;

  if (!partial || body.variables !== undefined) {
    const seen = new Set();
    out.variables = (Array.isArray(body.variables) ? body.variables : []).map((v, i) => {
      const key = txt(v.key, 40);
      const type = VARIABLE_TYPES.includes(v.type) ? v.type : 'number';
      if (!KEY.test(key)) problems.push(`Variable ${i + 1}: the key must start with a letter and use letters, digits or _ (e.g. advancePct).`);
      else if (seen.has(key)) problems.push(`Variable ${key} is listed twice.`);
      seen.add(key);
      const num = (x) => (x === '' || x == null || Number.isNaN(Number(x)) ? undefined : Number(x));
      const row = { key, label: txt(v.label, 120) || key, type, help: txt(v.help, 200) || undefined };
      if (type === 'text') row.default = txt(v.default, 300);
      else {
        row.default = num(v.default); row.min = num(v.min); row.max = num(v.max);
        if (row.default == null) problems.push(`Variable ${key}: give its standard value.`);
        if (row.min != null && row.max != null && row.min > row.max) problems.push(`Variable ${key}: the minimum is above the maximum.`);
        if (row.default != null && ((row.min != null && row.default < row.min) || (row.max != null && row.default > row.max))) problems.push(`Variable ${key}: the standard value is outside its range.`);
      }
      return row;
    });
  }

  if (!partial || body.clauses !== undefined) {
    const seen = new Set();
    out.clauses = (Array.isArray(body.clauses) ? body.clauses : []).map((c, i) => {
      const heading = txt(c.heading, 160);
      const text = txt(c.body ?? c.text, 4000);
      let key = txt(c.key, 40).toUpperCase().replace(/[^A-Z0-9_]+/g, '_') || heading.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || `CLAUSE_${i + 1}`;
      while (seen.has(key)) key = `${key}_${i + 1}`;
      seen.add(key);
      if (!text) problems.push(`Clause ${i + 1}${heading ? ` (${heading})` : ''} has no text.`);
      return { key, category: CLAUSE_CATEGORIES.includes(c.category) ? c.category : 'Commercial', heading, body: text, sortOrder: i + 1, mandatory: Boolean(c.mandatory), editable: c.editable !== false };
    }).filter((c) => c.body);
    if (!out.clauses.length) problems.push('Add at least one clause.');
  }

  /* Every {{terms.x}} used must be a variable of the template (or worked out from one). */
  const vars = new Set((out.variables || body.variables || []).map((v) => v.key));
  for (const [k, d] of Object.entries(DERIVED)) if (vars.has(d.from)) vars.add(k);
  const texts = [out.paymentTerms, out.deliveryTerms, out.warrantyTerms, ...(out.clauses || []).map((c) => `${c.heading} ${c.body}`)].filter(Boolean).join(' ');
  if (out.variables || out.clauses) {
    const used = [...texts.matchAll(/\{\{\s*terms\.([a-zA-Z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
    const unknown = [...new Set(used.filter((k) => !vars.has(k)))];
    if (unknown.length) problems.push(`These placeholders have no variable: ${unknown.map((k) => `{{terms.${k}}}`).join(', ')}. Add the variable or correct the placeholder.`);
  }
  if (problems.length) throw badRequest(problems.join(' '), { problems });
  return out;
}

/** The value a quotation offers for each variable: what it sent, else the standard. Throws 400 when out of range. */
export function resolveValues(template, given = {}) {
  const values = {};
  const problems = [];
  for (const v of template.variables || []) {
    const raw = given?.[v.key];
    if (v.type === 'text') { values[v.key] = raw == null || String(raw).trim() === '' ? (v.default ?? '') : txt(raw, 300); continue; }
    const n = raw == null || raw === '' ? Number(v.default) : Number(raw);
    if (Number.isNaN(n)) { problems.push(`${v.label || v.key}: give a number.`); continue; }
    if (v.min != null && n < v.min) problems.push(`${v.label || v.key}: ${n} is below the ${v.min} this template allows.`);
    if (v.max != null && n > v.max) problems.push(`${v.label || v.key}: ${n} is above the ${v.max} this template allows.`);
    values[v.key] = n;
  }
  if (problems.length) throw badRequest(`These terms are outside what ${template.code} v${template.version ?? 1} allows: ${problems.join(' ')} Ask Sales management to approve a template that covers them.`, { problems });
  for (const [k, d] of Object.entries(DERIVED)) if (values[d.from] != null && !(k in values)) values[k] = d.calc(values);
  return values;
}

/** Fills {{terms.x}}; plant and document placeholders are left for the print, which fills them from the plant. */
export function fillTerms(text, values) {
  return String(text ?? '').replace(/\{\{\s*terms\.([a-zA-Z0-9_]+)\s*\}\}/g, (m, k) => (values[k] == null || values[k] === '' ? m : String(values[k])));
}

/** The template rendered with values: headline terms and numbered clauses. */
export function renderTemplate(template, values) {
  return {
    paymentTerms: fillTerms(template.paymentTerms, values),
    deliveryTerms: fillTerms(template.deliveryTerms, values),
    warrantyTerms: fillTerms(template.warrantyTerms, values),
    clauses: [...(template.clauses || [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)).map((c, i) => ({
      key: c.key, heading: fillTerms(c.heading, values), body: fillTerms(c.body, values), sortOrder: i + 1,
      mandatory: Boolean(c.mandatory), editable: c.editable !== false, source: 'TEMPLATE',
    })),
  };
}

const same = (a, b) => String(a ?? '').replace(/\s+/g, ' ').trim() === String(b ?? '').replace(/\s+/g, ' ').trim();

/**
 * Reconciles the clauses a quotation sends with the rendered template. Returns the clauses to
 * store and the deviations; throws 400 when a mandatory clause is missing or a fixed one reworded.
 * `offered` undefined = take the template as rendered.
 */
export function reconcile(template, values, offered, headline = {}) {
  const std = renderTemplate(template, values);
  const deviations = [];
  for (const v of template.variables || []) {
    const standard = v.type === 'text' ? String(v.default ?? '') : Number(v.default);
    if (!same(values[v.key], standard)) deviations.push({ kind: 'VALUE', key: v.key, label: v.label || v.key, standard: String(standard), offered: String(values[v.key]) });
  }
  const out = {};
  for (const k of ['paymentTerms', 'deliveryTerms', 'warrantyTerms']) {
    const given = headline[k];
    out[k] = given == null ? std[k] : txt(given, 2000);
    if (given != null && std[k] && !same(given, std[k])) deviations.push({ kind: 'HEADLINE', key: k, label: { paymentTerms: 'Payment terms', deliveryTerms: 'Delivery terms', warrantyTerms: 'Warranty' }[k], standard: std[k], offered: out[k] });
  }
  if (!Array.isArray(offered)) return { ...out, clauses: std.clauses, deviations };

  const byKey = new Map(std.clauses.map((c) => [c.key, c]));
  const problems = [];
  const clauses = [];
  const used = new Set();
  for (const c of offered) {
    const heading = txt(c.heading, 160);
    const body = txt(c.body ?? c.text, 4000);
    if (!body) continue;
    const base = c.key && byKey.get(c.key);
    if (base && !used.has(base.key)) {
      used.add(base.key);
      const changed = !same(body, base.body) || !same(heading, base.heading);
      if (changed && !base.editable) { problems.push(`"${base.heading}" is a fixed clause of ${template.code} — it prints as approved.`); continue; }
      if (changed) deviations.push({ kind: 'CLAUSE_EDITED', key: base.key, label: base.heading, standard: base.body, offered: body });
      clauses.push({ key: base.key, heading: changed ? heading : base.heading, body: changed ? body : base.body, mandatory: base.mandatory, source: changed ? 'EDITED' : 'TEMPLATE' });
    } else {
      deviations.push({ kind: 'CLAUSE_ADDED', key: '', label: heading || 'Special clause', standard: '', offered: body });
      clauses.push({ key: undefined, heading, body, mandatory: false, source: 'ADDED' });
    }
  }
  for (const c of std.clauses) {
    if (used.has(c.key)) continue;
    if (c.mandatory) problems.push(`"${c.heading}" is a mandatory clause of ${template.code} and cannot be left off.`);
    else deviations.push({ kind: 'CLAUSE_REMOVED', key: c.key, label: c.heading, standard: c.body, offered: '' });
  }
  if (problems.length) throw badRequest(problems.join(' '), { problems });
  return { ...out, clauses: clauses.map((c, i) => ({ ...c, sortOrder: i + 1 })), deviations };
}

/* -------------------------------------------------------------------------- *
 * Choosing a template
 * -------------------------------------------------------------------------- */

const USABLE = { isActive: { $ne: false }, status: 'APPROVED', appliesTo: 'Quotation' };

/** Product Master group letters of a quotation's lines. */
export async function groupsOfLines(lines = []) {
  const ids = lines.map((l) => S(l.item)).filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) return [];
  const items = await mongoose.model('Item').find({ _id: { $in: ids } }).select('category specSheet').lean();
  return [...new Set(items.map((i) => groupOf(i).letter).filter((l) => GROUP_LETTERS.includes(l)))];
}

/** The approved templates a quotation may use, and the one recommended for it. */
export async function usableTemplates({ customer, groups = [] } = {}) {
  const rows = await TermsTemplate.find({ ...USABLE, $or: [{ customer: null }, { customer: { $exists: false } }, ...(customer && mongoose.isValidObjectId(S(customer)) ? [{ customer }] : [])] })
    .sort({ code: 1, version: -1 }).lean();
  /* Latest approved version of each code only. */
  const latest = [];
  const seen = new Set();
  for (const t of rows) { if (seen.has(t.code)) continue; seen.add(t.code); latest.push(t); }
  const recommended = latest.find((t) => customer && S(t.customer) === S(customer))
    || latest.find((t) => !t.customer && groups.length && (t.productGroups || []).some((g) => groups.includes(g)))
    || latest.find((t) => !t.customer && t.isDefault)
    || null;
  return { templates: latest, recommended: recommended?._id || null };
}

/* -------------------------------------------------------------------------- *
 * A quotation takes its terms (create, edit, revision)
 * -------------------------------------------------------------------------- */

/**
 * Applies the chosen template to a quotation payload, in place. With no template the payload's
 * own terms stand (quotations written before templates, or by a company without one).
 * `current` is the quotation being edited: it may keep a template that has since been revised
 * or retired, but a newly chosen template must be approved and active.
 */
export async function applyTermsToPayload(payload, { current = null } = {}) {
  for (const k of ['termsDeviations', 'termsTemplateCode', 'termsTemplateVersion']) delete payload[k];
  const templateId = payload.termsTemplate === undefined ? current?.termsTemplate : payload.termsTemplate;
  if (!templateId) return payload;
  if (!mongoose.isValidObjectId(S(templateId))) throw badRequest('That terms template does not exist.');
  const template = await TermsTemplate.findById(templateId).lean();
  if (!template) throw badRequest('That terms template does not exist.');
  const keeping = current && S(current.termsTemplate) === S(templateId);
  if (!keeping && (template.status !== 'APPROVED' || template.isActive === false)) {
    throw conflict(`${template.code} v${template.version ?? 1} is ${template.isActive === false ? 'retired' : `not approved (${String(template.status).toLowerCase()})`} — choose an approved terms template.`);
  }
  /* Only what this request changes is re-checked; an edit that does not touch the terms keeps them. */
  const touches = ['termsTemplate', 'termsValues', 'terms', 'paymentTerms', 'deliveryTerms', 'warrantyTerms'].some((k) => payload[k] !== undefined);
  if (!touches) return payload;
  /* A template written before clauses carried keys (the old picker): its clauses are copied as
     they are when it is first chosen, and the quotation's own text stands after that — there is
     nothing to measure a deviation against. */
  if (!(template.clauses || []).some((c) => c.key)) {
    const fresh = !keeping;
    Object.assign(payload, {
      termsTemplate: template._id, termsTemplateCode: template.code, termsTemplateVersion: template.version ?? 1, termsDeviations: [],
      ...(fresh && payload.terms === undefined ? { terms: (template.clauses || []).map((c, i) => ({ heading: c.heading, body: c.body, sortOrder: c.sortOrder ?? i + 1 })) } : {}),
      ...(fresh ? { paymentTerms: payload.paymentTerms ?? template.paymentTerms, deliveryTerms: payload.deliveryTerms ?? template.deliveryTerms, warrantyTerms: payload.warrantyTerms ?? template.warrantyTerms } : {}),
    });
    return payload;
  }
  const values = resolveValues(template, payload.termsValues ?? current?.termsValues ?? {});
  if(payload.warrantyMonths!=null&&values.warrantyMonths!=null&&Number(values.warrantyMonths)!==Number(payload.warrantyMonths))throw badRequest('Warranty duration must match the warranty variable in the commercial terms.');
  if(values.warrantyMonths!=null&&Number.isInteger(Number(values.warrantyMonths))&&payload.warrantyMonths===undefined&&payload.warrantyTerms===undefined)payload.warrantyMonths=Number(values.warrantyMonths);
  const headline = {};
  for (const k of ['paymentTerms', 'deliveryTerms', 'warrantyTerms']) {
    if (payload[k] !== undefined) headline[k] = payload[k];
    else if (keeping && current?.[k] != null && payload.termsValues === undefined) headline[k] = current[k];
  }
  const offered = payload.terms !== undefined ? payload.terms : (keeping && payload.termsValues === undefined ? current?.terms : undefined);
  const out = reconcile(template, values, Array.isArray(offered) && offered.length ? offered : undefined, headline);
  Object.assign(payload, {
    termsTemplate: template._id, termsTemplateCode: template.code, termsTemplateVersion: template.version ?? 1,
    termsValues: values, termsDeviations: out.deviations,
    paymentTerms: out.paymentTerms, deliveryTerms: out.deliveryTerms, warrantyTerms: out.warrantyTerms,
    terms: out.clauses.map((c) => ({ key: c.key, heading: c.heading, body: c.body, sortOrder: c.sortOrder, mandatory: c.mandatory, source: c.source })),
  });
  return payload;
}

/* -------------------------------------------------------------------------- *
 * Template lifecycle (maker–checker, audited)
 * -------------------------------------------------------------------------- */

const audit = (actor, t, action, message) => recordAudit({ action, module: 'sales', entityType: 'SalesTermsTemplate', entityId: t._id, entityNumber: `${t.code} v${t.version ?? 1}`, actor, message }).catch(() => {});

async function load(id) {
  if (!mongoose.isValidObjectId(S(id))) throw notFound('That terms template does not exist.');
  const t = await TermsTemplate.findById(id);
  if (!t) throw notFound('That terms template does not exist.');
  return t;
}

export async function listTemplates({ status, includeRetired = false, search } = {}) {
  const q = {};
  if (!includeRetired) q.isActive = { $ne: false };
  if (status && ['DRAFT', 'PENDING', 'APPROVED'].includes(status)) q.status = status;
  if (search) { const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); q.$or = [{ code: rx }, { name: rx }]; }
  return TermsTemplate.find(q).populate('customer', 'name code').sort({ code: 1, version: -1 }).lean();
}

/** One template with its whole version history (same code) and who did what. */
export async function getTemplate(id) {
  const t = await TermsTemplate.findById(id).populate('customer', 'name code').populate('createdBy approvedBy submittedBy retiredBy', 'name').lean();
  if (!t) throw notFound('That terms template does not exist.');
  const history = await TermsTemplate.find({ code: t.code }).select('version status isActive isDefault changeReason approvedAt createdAt retiredAt').populate('approvedBy createdBy', 'name').sort({ version: -1 }).lean();
  const used = await mongoose.models.Quotation?.countDocuments({ termsTemplate: t._id }).catch(() => null);
  return { ...t, history, usedOn: used ?? null };
}

export async function createTemplate(body, actor) {
  const data = normaliseTemplate(body);
  if (await TermsTemplate.exists({ code: data.code })) throw conflict(`A template with code ${data.code} exists — revise it to change its terms, or choose another code.`);
  const t = await TermsTemplate.create({ ...data, version: 1, status: 'DRAFT', isDefault: false, isActive: true, createdBy: actor?._id });
  await audit(actor, t, 'CREATE', `Terms template ${t.code} "${t.name}" drafted (${t.clauses.length} clauses, ${t.variables.length} variables)`);
  return t.toObject();
}

export async function updateDraft(id, body, actor) {
  const t = await load(id);
  if (t.status !== 'DRAFT') throw conflict(`${t.code} v${t.version} is ${t.status === 'PENDING' ? 'waiting for approval — the approver sends it back to edit it' : 'approved — revise it to change it'}.`);
  const data = normaliseTemplate({ ...t.toObject(), ...body, code: t.code }, {});
  delete data.code;
  Object.assign(t, data);
  t.updatedBy = actor?._id;
  await t.save();
  await audit(actor, t, 'UPDATE', `Draft ${t.code} v${t.version} edited`);
  return t.toObject();
}

export async function submitTemplate(id, actor) {
  const t = await load(id);
  if (t.status !== 'DRAFT') throw conflict(`${t.code} v${t.version} is ${t.status.toLowerCase()}, not a draft.`);
  normaliseTemplate(t.toObject());
  Object.assign(t, { status: 'PENDING', submittedBy: actor?._id, submittedAt: new Date() });
  await t.save();
  await audit(actor, t, 'SUBMIT', `${t.code} v${t.version} sent for approval`);
  try {
    const { notify, usersWithPermission } = await import('./salesNotifications.js');
    const to = (await usersWithPermission('sales.approve')).filter((u) => S(u) !== S(actor?._id));
    if (to.length) await notify({ recipients: to, type: 'APPROVAL', title: `Terms template ${t.code} v${t.version} for approval`, body: `${nameOf(actor) || 'Sales'} submitted "${t.name}". Review the clauses and approve or send back.`, module: 'sales', entityType: 'SalesTermsTemplate', entityId: t._id, entityNumber: t.code, link: `/sales/terms-templates?open=${t._id}` });
  } catch { /* the template list shows it as waiting */ }
  return t.toObject();
}

/**
 * Approves a submitted template — by someone other than the person who drafted or submitted it.
 * An administrator may approve their own (a company with one administrator has no one else), but
 * only with a reason, which is kept on the template and in the audit log. The new version
 * supersedes the earlier approved version of the same code (which is retired), and becomes the
 * default for its audience when asked.
 */
export async function approveTemplate(id, { makeDefault = false, selfApprovalReason, actor } = {}) {
  const t = await load(id);
  if (t.status === 'APPROVED') throw conflict(`${t.code} v${t.version} is already approved.`);
  if (t.status !== 'PENDING') throw conflict(`Submit ${t.code} v${t.version} for approval first.`);
  const own = [S(t.createdBy), S(t.submittedBy)].includes(S(actor?._id));
  const why = txt(selfApprovalReason, 500);
  if (own) {
    const admin = actor?.permissionSet?.has?.('admin.update') || actor?.permissionSet?.has?.('*');
    if (!admin) throw forbidden('You drafted or submitted this template — another approver (a sales manager or an administrator) signs it off.');
    if (why.length < 10) throw badRequest('You drafted or submitted this template. As an administrator you may approve it yourself — say why (at least 10 characters); it is kept on the template and in the audit log.');
  }
  normaliseTemplate(t.toObject());
  const previous = await TermsTemplate.find({ code: t.code, status: 'APPROVED', isActive: { $ne: false }, _id: { $ne: t._id } });
  const wasDefault = previous.some((p) => p.isDefault);
  for (const p of previous) Object.assign(p, { isActive: false, isDefault: false, retiredAt: new Date(), retiredBy: actor?._id });
  await Promise.all(previous.map((p) => p.save()));
  Object.assign(t, { status: 'APPROVED', approvedBy: actor?._id, approvedAt: new Date(), rejection: undefined, selfApproved: own, selfApprovalReason: own ? why : undefined });
  if (makeDefault || wasDefault) {
    const scope = t.customer ? { customer: t.customer } : { $or: [{ customer: null }, { customer: { $exists: false } }] };
    await TermsTemplate.updateMany({ ...scope, _id: { $ne: t._id } }, { $set: { isDefault: false } });
    t.isDefault = true;
  }
  await t.save();
  await audit(actor, t, 'APPROVE', `${t.code} v${t.version} approved${t.isDefault ? ' as the default' : ''}${previous.length ? `; v${previous.map((p) => p.version).join(', v')} superseded` : ''}${own ? ` — self-approved by an administrator: ${why}` : ''}`);
  return t.toObject();
}

export async function rejectTemplate(id, { reason, actor } = {}) {
  const why = txt(reason, 1000);
  if (why.length < 5) throw badRequest('Say what has to change (at least 5 characters) — it goes back to the drafter.');
  const t = await load(id);
  if (t.status !== 'PENDING') throw conflict(`${t.code} v${t.version} is not waiting for approval.`);
  Object.assign(t, { status: 'DRAFT', rejection: { by: actor?._id, byName: nameOf(actor), at: new Date(), reason: why } });
  await t.save();
  await audit(actor, t, 'REJECT', `${t.code} v${t.version} sent back: ${why}`);
  return t.toObject();
}

/** A new draft version of an approved template; the approved one stays in use until the new one is approved. */
export async function reviseTemplate(id, { changeReason, actor } = {}) {
  const why = txt(changeReason, 1000);
  if (why.length < 5) throw badRequest('Say why the terms are being revised — it stays with the version.');
  const t = await load(id);
  if (t.status !== 'APPROVED') throw conflict(`${t.code} v${t.version} is ${t.status.toLowerCase()} — edit the draft instead.`);
  const open = await TermsTemplate.findOne({ code: t.code, status: { $in: ['DRAFT', 'PENDING'] }, isActive: { $ne: false } }).select('version status').lean();
  if (open) throw conflict(`${t.code} already has v${open.version} ${open.status === 'PENDING' ? 'waiting for approval' : 'in draft'} — continue with that one.`);
  const latest = await TermsTemplate.findOne({ code: t.code }).sort({ version: -1 }).select('version').lean();
  const { _id, createdAt, updatedAt, __v, approvedAt, approvedBy, submittedAt, submittedBy, rejection, retiredAt, retiredBy, ...rest } = t.toObject();
  const next = await TermsTemplate.create({ ...rest, version: (latest?.version ?? t.version) + 1, supersedes: t._id, changeReason: why, status: 'DRAFT', isDefault: false, isActive: true, createdBy: actor?._id });
  await audit(actor, next, 'CREATE', `${t.code} v${next.version} drafted from v${t.version}: ${why}`);
  return next.toObject();
}

/** Stops a template being offered for new quotations. Quotations issued under it keep their copy. */
export async function retireTemplate(id, { reason, actor } = {}) {
  const t = await load(id);
  if (t.isActive === false) return t.toObject();
  Object.assign(t, { isActive: false, isDefault: false, retiredAt: new Date(), retiredBy: actor?._id });
  await t.save();
  await audit(actor, t, 'UPDATE', `${t.code} v${t.version} retired${reason ? `: ${txt(reason, 300)}` : ''}`);
  return t.toObject();
}

export async function setDefault(id, actor) {
  const t = await load(id);
  if (t.status !== 'APPROVED' || t.isActive === false) throw conflict('Only an approved, active template can be the default.');
  const scope = t.customer ? { customer: t.customer } : { $or: [{ customer: null }, { customer: { $exists: false } }] };
  await TermsTemplate.updateMany({ ...scope, _id: { $ne: t._id } }, { $set: { isDefault: false } });
  t.isDefault = true;
  await t.save();
  await audit(actor, t, 'UPDATE', `${t.code} v${t.version} made the default${t.customer ? ' for its customer' : ''}`);
  return t.toObject();
}

/** What a quotation would print with these values (the template screen's and the quotation form's preview). */
export async function previewTemplate(id, values) {
  const t = await TermsTemplate.findById(id).lean();
  if (!t) throw notFound('That terms template does not exist.');
  const v = resolveValues(t, values);
  return { ...renderTemplate(t, v), values: v, code: t.code, version: t.version ?? 1 };
}

/**
 * One-time index fix, run at start-up (idempotent). Templates were unique on `code` alone, which
 * made every revision (v2 shares v1's code) fail with a duplicate-key error. The unique index moves
 * to (code, version). Only the index changes — no template is touched.
 */
export async function ensureTemplateIndexes() {
  const coll = TermsTemplate.collection;
  const indexes = await coll.indexes().catch(() => []);
  const old = indexes.find((i) => i.unique && JSON.stringify(i.key) === JSON.stringify({ code: 1 }));
  if (old) await coll.dropIndex(old.name);
  await TermsTemplate.createIndexes();
  return { dropped: old ? old.name : null };
}

export default {
  ensureTemplateIndexes,
  STANDARD_TEMPLATE, STANDARD_TEMPLATES, DERIVED, VARIABLE_TYPES, CLAUSE_CATEGORIES, GROUP_LETTERS,
  normaliseTemplate, resolveValues, fillTerms, renderTemplate, reconcile,
  groupsOfLines, usableTemplates, applyTermsToPayload,
  listTemplates, getTemplate, createTemplate, updateDraft, submitTemplate, approveTemplate, rejectTemplate, reviseTemplate, retireTemplate, setDefault, previewTemplate,
};
