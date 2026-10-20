import * as defaultService from '../../services/documents/businessDocuments.js';

/**
 * No PO, no production.
 *
 * Confirming a sales order releases it to engineering, store, purchase and
 * production. From here on the plant spends money against it, so the
 * customer's commitment — their purchase order, or a letter of intent — must
 * be on file first, and the order's PO number must agree with it.
 *
 * Mounted in front of the confirmation routes WITHOUT editing them (same seam
 * as modules/salesLifecycle): it runs, and either refuses with 409 or calls
 * next() and the existing handler proceeds exactly as before.
 *
 *   SALES_PO_GATE=require   default
 *   SALES_PO_GATE=off       switch the rule off (e.g. during data migration)
 *
 * An order that is already confirmed is let through, so repeated or
 * idempotent calls on historical orders keep working.
 */

export const GATED_ROUTES = [
  { method: 'post', path: '/api/sales/orders/:id/confirm' },
  { method: 'post', path: '/api/workflow/orders/:id/accept' },
];

export const gatePolicy = (env = process.env) => (String(env.SALES_PO_GATE || 'require').toLowerCase() === 'off' ? 'off' : 'require');

/* The company's policy (Sales › order policy), with SALES_PO_GATE=off still overriding it. */
const companyPolicy = async () => ((await (await import('../../services/orderPolicy.js')).getOrderPolicy()).requireCommitmentToConfirm ? 'require' : 'off');

const refuse = (res, status, code, message, details) => res.status(status).json({ data: null, meta: null, error: { message, code, ...(details ? { details } : {}) } });

export function createPoGate({ service = defaultService, policy = companyPolicy } = {}) {
  return async function customerPoGate(req, res, next) {
    if ((await policy()) === 'off') return next();
    const id = String(req.params?.id || '');
    if (!/^[a-f0-9]{24}$/i.test(id)) return next(); // the real handler answers malformed ids

    let status;
    try {
      status = await service.commitmentStatus({ entityId: id });
    } catch (err) {
      if (Number(err.status || err.statusCode) === 404) return next(); // not visible / not found: the real handler answers
      console.error('[po-gate] could not check the customer PO:', err);
      return refuse(res, 503, 'PO_CHECK_FAILED', 'The customer PO could not be checked, so the order was not confirmed. Try again; if it persists, tell the administrator.');
    }

    if (status.confirmed) return next();
    if (!status.hasCommitment) {
      return refuse(res, 409, 'CUSTOMER_PO_REQUIRED',
        `Attach the customer's purchase order (or letter of intent) to ${status.orderNumber} before confirming it — open the order and use Customer documents.`);
    }
    if (status.headerMatchesPo === false) {
      const po = status.documents.find((d) => d.docType === 'CUSTOMER_PO');
      return refuse(res, 409, 'PO_HEADER_MISMATCH',
        `${status.orderNumber} says PO ${status.header.number || '—'}, but the attached PO is ${po?.reference}. Correct whichever is wrong before confirming.`,
        { header: status.header, document: po });
    }
    return next();
  };
}

/** Puts the gate in front of each confirmation route. Mount BEFORE the sales and workflow routers. */
export function installPoGate(app, { authenticate, service, routes = GATED_ROUTES } = {}) {
  if (typeof authenticate !== 'function') throw new Error('installPoGate needs authenticate.');
  const gate = createPoGate({ service });
  for (const r of routes) app[r.method](r.path, authenticate, gate);
  return routes.map((r) => `${r.method.toUpperCase()} ${r.path}`);
}

export default { createPoGate, installPoGate, GATED_ROUTES, gatePolicy };
