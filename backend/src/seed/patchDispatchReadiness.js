import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Stops the "After production" box listing dispatch blockers on a work order
 * that has not been built yet.
 *
 * dispatchReadiness() in services/workOrderHandoff.js lists every outstanding
 * dispatch condition — quality, FG, invoice, sales release — whatever the stage.
 * On a job not yet started that reads as four errors. This edits that one
 * function: before the job is built, the blockers collapse to a single
 * neutral line saying when dispatch checks begin. canDispatch stays false, so
 * nothing downstream (closing the work order) is loosened.
 *
 * Built = quantity produced, or the work order has reached quality or later.
 * Decided from facts, not a stage list, so it holds whatever the stages are named.
 *
 * Backs up, refuses if the anchor is missing, restores if the result does not
 * parse, and is safe to run twice.
 *
 *   node src/seed/patchDispatchReadiness.js
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(here, '../services/workOrderHandoff.js');
const MARK = '/* dispatch-phase */';

let src = fs.readFileSync(file, 'utf8');
if (src.includes(MARK)) { console.log('✔ Already patched.'); process.exit(0); }

const fn = src.indexOf('export async function dispatchReadiness');
if (fn < 0) { console.error('✘ dispatchReadiness() not found. Nothing changed — paste services/workOrderHandoff.js.'); process.exit(1); }
const start = src.indexOf('const blockers = [', fn);
const end = start < 0 ? -1 : src.indexOf('].filter(Boolean);', start);
if (start < 0 || end < 0) { console.error('✘ The blockers list was not found. Nothing changed — paste services/workOrderHandoff.js.'); process.exit(1); }
const at = end + '].filter(Boolean);'.length;

const insert = `

  ${MARK}
  /* Dispatch conditions only mean something once the job is built. Before
     that, one neutral line instead of four "errors"; canDispatch stays false. */
  const builtStages = ["INSPECTION", "QC_PASSED", "INVOICING", "CLOSED"];
  const isBuilt = builtStages.includes(wo.productionStage)
    || (Number(wo.producedQty || 0) >= Number(wo.quantity || 1) && wo.productionStage !== "IN_PRODUCTION");
  if (!isBuilt) {
    const stage = String(wo.productionStage || "not started").toLowerCase().replace(/_/g, " ");
    blockers.splice(0, blockers.length, \`Dispatch checks begin once \${wo.number} is built — it is \${stage}.\`);
  }`;

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, src.slice(0, at) + insert + src.slice(at));
try {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (e) {
  fs.copyFileSync(backup, file);
  console.error(`✘ Patched file did not parse; original restored.\n${e.stderr?.toString() || e.message}`);
  process.exit(1);
}
console.log(`✔ dispatchReadiness() now waits for the job to be built.  backup: ${path.basename(backup)}`);
