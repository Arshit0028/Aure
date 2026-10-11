import mongoose from 'mongoose';
import applySalesUpgrade from './models/salesUpgrade.js';
import { applyJobWorkflowModelExtensions } from './models/salesJobWorkflow.js';
import salesV2Router, { publicRouter } from './modules/sales/v2/index.js';
import { SALES_NUMBER_SERIES } from './services/salesNumbering.js';
import { SALES_PERMISSION_KEYS } from './config/salesPermissions.js';
import { resolveSalesIdentity, whoamiHandler } from './services/salesIdentity.js';
import { pickField, safeUpsert, describeSchema } from './seed/schemaSafe.js';

/**
 * Single entry point that wires the sales v2 upgrade into the existing app.
 *
 * Call it from app.js after the models are loaded and after your authenticate middleware is
 * defined. It is idempotent — calling twice adds nothing twice.
 *
 *   import installSalesV2 from './salesV2.install.js';
 *   installSalesV2(app, { authenticate });
 */

let applied = false;

export function installSalesV2(app, { authenticate, basePath = '/api/sales' } = {}) {
  if (applied) return app;

  // 1. Extend the existing Lead / Quotation / SalesOrder schemas.
  applySalesUpgrade();
  applyJobWorkflowModelExtensions();

  // 2. Make sure the new models are compiled before any route touches them.
  //    Importing for side effects is enough; the module guards against double compilation.
  import('./models/salesCrm.js');

  // 3. Public endpoints first — the customer clicking a link in their inbox has no session.
  app.use(basePath, publicRouter);

  /*
   * 4. Everything else behind auth, with the identity resolver in between.
   *
   *    The resolver is not optional. It turns whatever your auth middleware puts on
   *    req.user into the flat permission-key array the sales checks read. Without it an
   *    admin whose role is an unpopulated ObjectId reads as holding zero permissions and
   *    every route returns 403.
   */
  const chain = [authenticate, resolveSalesIdentity()].filter(Boolean);

  app.get(`${basePath}/whoami`, ...chain, whoamiHandler);
  app.use(basePath, ...chain, salesV2Router);

  applied = true;
  console.log(`[sales-v2] mounted at ${basePath} (${SALES_PERMISSION_KEYS.length} permissions registered)`);
  console.log(`[sales-v2] permission diagnostic: GET ${basePath}/whoami`);
  return app;
}

/**
 * Registers the new document number series with the existing numbering service.
 *
 * Your NumberSeries schema is not this module's to define, so the identifying field and the
 * counter field are both discovered at runtime rather than assumed. If neither can be found
 * the function reports the schema it saw and skips, leaving numbering to be wired by hand —
 * a seed that cannot map a collection should not take the process down.
 */
export async function registerNumberSeries() {
  const Series = mongoose.models.NumberSeries;
  if (!Series) {
    console.warn('[sales-v2] NumberSeries model not found — register the series manually.');
    return 0;
  }

  const idField = pickField(Series, [
    'key', 'code', 'name', 'type', 'documentType', 'series', 'entity', 'entityType', 'doctype'
  ]);
  const counterField = pickField(Series, [
    'currentValue', 'current', 'lastNumber', 'lastValue', 'sequence', 'counter', 'value', 'next', 'nextNumber'
  ]);

  if (!idField) {
    console.warn('[sales-v2] Could not identify the key field on NumberSeries. Seen — ' + describeSchema(Series));
    console.warn('[sales-v2] Add the seven sales series by hand, or add the field name to registerNumberSeries().');
    return 0;
  }

  let added = 0;
  for (const series of SALES_NUMBER_SERIES) {
    const payload = { ...series };
    delete payload.key;
    if (counterField) payload[counterField] = 0;

    const outcome = await safeUpsert(
      Series,
      { [idField]: series.key },
      payload,
      `number series ${series.key}`
    );
    if (outcome === 'created') added += 1;
  }

  console.log(`[sales-v2] number series keyed on "${idField}"${counterField ? `, counter "${counterField}"` : ''}`);
  return added;
}

/**
 * There is no permission catalogue to write.
 *
 * Sales permissions resolve to this application's existing `<module>.<action>` keys, so the
 * roles already carry everything the module checks. Kept as a no-op because the seed calls
 * it, and because a function that does nothing is clearer than a caller that has to know it
 * should not call anything.
 */
export async function registerPermissions() {
  return 0;
}

export default installSalesV2;
