import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Checks that every file in the sales module is the current version.
 *
 * Copying twenty-odd files by hand goes wrong silently: a download lands as `guards(1).js`,
 * a move targets the wrong folder, an editor holds an unsaved buffer. The failure then shows
 * up as behaviour — a value that stays zero, an action that runs twice — rather than as an
 * error naming the file, and it can take several rounds to trace back.
 *
 * Each entry below names a string that only exists in the current version of that file. A
 * missing marker means the file on disk is stale, whatever its timestamp says.
 *
 *   node src/seed/doctor.js
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.resolve(here, '..');
const FRONTEND = path.resolve(here, '../../../frontend/src');

const CHECKS = [
  /* ------------------------------- Backend -------------------------------- */
  ['config/salesPermissions.js', 'SALES_REQUIREMENTS', 'Permissions map onto the native <module>.<action> scheme.'],
  ['config/salesPermissions.js', "'punch'", 'Workflow verbs: accept, revise, convert, punch, handoff, export.'],
  ['models/salesUpgrade.js', 'attachTotalsHook', 'Totals hook. Without it taxableValue and the GST split stay at zero.'],
  ['models/salesUpgrade.js', 'revisionDiff', 'Quotations store what changed in each revision.'],
  ['models/salesUpgrade.js', 'dispatchStatus', 'Orders track dispatch.'],
  ['models/salesCrm.js', 'materialRequest', 'Handoff lines carry specs and material requests.'],
  ['modules/sales/v2/guards.js', 'probeTransactionSupport', 'Transaction probe. Without it EVERY write runs twice on standalone mongod.'],
  ['modules/sales/v2/index.js', 'OMIT_WHEN_EMPTY', 'Body sanitiser. Without it an empty select throws "Cast to ObjectId failed".'],
  ['modules/sales/v2/quotations.routes.js', 'annexures/order', 'Annexure ordering, preview and merge.'],
  ['modules/sales/v2/quotations.routes.js', 'punch-order', 'One-click order from an accepted quotation.'],
  ['modules/sales/v2/orders.routes.js', 'punch-production', 'One-click production and store handoffs.'],
  ['modules/sales/v2/leads.routes.js', 'ensureCustomerForLead', 'A customer record is created with every lead.'],
  ['services/revisionDiff.js', 'computeRevisionDiff', 'What changed between revisions.'],
  ['services/annexureService.js', 'buildQuotationPdf', 'Annexures merged into the quotation PDF in order.'],
  ['services/salesExport.js', 'toCsv', 'CSV export for every list.'],
  ['services/customerLink.js', 'ensureCustomerForLead', 'Lead to customer linking and de-duplication.'],
  ['services/quotationService.js', 'duplicateQuotation', 'A lead can hold several quotations.'],
  ['services/quotationService.js', 'syncLeadOutcome', 'Several accepted quotations per lead.'],
  ['services/orderService.js', 'linkShipment', 'Orders track through to dispatch.'],
  ['services/handoffService.js', 'carryAttachments', 'Drawings travel with the handoff.'],
  ['services/leadTimeline.js', 'quotationChains', 'Lead 360 groups quotations into negotiations.'],
  ['services/salesIdentity.js', 'grantedSalesPermissions', 'whoami returns the granular keys the user satisfies.'],
  ['services/salesAudit.js', 'AuditEvent', "Audit writes to this repo's AuditEvent model."],
  ['salesV2.install.js', 'resolveSalesIdentity', 'Identity resolver is mounted.'],

  /* ------------------------------- Frontend ------------------------------- */
  ['@api/salesApi.js', 'stripEmptyRefs', 'Empty references stripped before every write.'],
  ['@api/salesApi.js', 'orderAnnexures', 'Annexure ordering and preview endpoints.'],
  ['@api/salesApi.js', 'punchToProduction', 'One-click handoff endpoints.'],
  ['@components/sales/primitives.jsx', 'whoami', 'Permission checks come from the server.'],
  ['@components/sales/AnnexureManager.jsx', 'Preview merged PDF', 'Annexure upload, ordering and preview.'],
  ['@components/sales/RevisionTrail.jsx', 's-diff', 'Revision history shows what changed.'],
  ['@components/sales/DocumentForm.jsx', 'inFlight', 'Double-click cannot create two documents.'],
  ['@pages/sales/Lead360.jsx', 'awaitingOrder', 'Lead 360 surfaces accepted quotations with no order.'],
  ['@pages/sales/QuotationDetail.jsx', 'AnnexureManager', 'Quotation screen manages annexures.'],
  ['@pages/sales/SalesOrderDetail.jsx', 'punchToProduction', 'Order screen has the two handoff buttons.'],
  ['@styles/sales.css', 's-diff__label', 'Styles for chains, diffs and annexures.']
];

const resolve = (rel) => (rel.startsWith('@')
  ? path.join(FRONTEND, rel.slice(1))
  : path.join(BACKEND, rel));

export function doctor() {
  const stale = [];
  const missing = [];
  let ok = 0;

  console.log('\nSALES MODULE FILE CHECK\n' + '='.repeat(74));

  for (const [rel, marker, why, optional] of CHECKS) {
    const file = resolve(rel);

    if (!fs.existsSync(file)) {
      if (!optional) missing.push([rel, why]);
      console.log(`  ${optional ? '·' : '✗'} ${rel.padEnd(44)} ${optional ? 'not present (optional)' : 'FILE NOT FOUND'}`);
      continue;
    }

    if (fs.readFileSync(file, 'utf8').includes(marker)) {
      ok += 1;
      console.log(`  ✓ ${rel.padEnd(44)} current`);
    } else if (optional) {
      console.log(`  · ${rel.padEnd(44)} present, marker absent (optional)`);
    } else {
      stale.push([rel, why]);
      console.log(`  ✗ ${rel.padEnd(44)} STALE`);
    }
  }

  console.log('='.repeat(74));
  console.log(`${ok} current · ${stale.length} stale · ${missing.length} missing\n`);

  for (const [rel, why] of [...stale, ...missing]) {
    console.log(`  ${rel}`);
    console.log(`      ${why}\n`);
  }

  if (stale.length || missing.length) {
    console.log('Files above are not the version this module expects. Copy them again, and');
    console.log('check ~/Downloads for names like "guards(1).js" — a browser that refuses to');
    console.log('overwrite silently renames, and the move then creates a file nobody reads.\n');
  } else {
    console.log('Every file is current.\n');
  }

  return { ok, stale: stale.length, missing: missing.length };
}

export default doctor;

if (process.argv[1]?.endsWith('doctor.js')) {
  const result = doctor();
  process.exit(result.stale || result.missing ? 1 : 0);
}
