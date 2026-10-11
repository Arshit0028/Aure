import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Two fixes in services/workOrderHandoff.js, applied by anchor.
 *
 * 1. Start production accepts READY_FOR_PRODUCTION.
 *    Issuing material moves a work order to READY_FOR_PRODUCTION, but
 *    startProduction() only accepted MATERIAL_READY / MATERIAL_CHECK /
 *    MATERIAL_SHORTAGE — so a fully issued job (WO/2026/00009, 92/92 lines)
 *    could never be started, and every step after it stalled.
 *
 * 2. dispatchReadiness() reports a phase.
 *    Before the job is built it returns phase "NOT_BUILT" (and one neutral
 *    blocker, so closing stays refused); the work order screen shows no
 *    dispatch banner in that phase. After it is built: phase "BUILT" and the
 *    real dispatch conditions, exactly as before.
 *
 * Backs up first, changes nothing if an anchor is missing, restores the backup
 * if the result does not parse, safe to run again.
 *
 *   node src/seed/patchWorkflowStages.js
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(here, '../services/workOrderHandoff.js');
let src = fs.readFileSync(file, 'utf8');
const original = src;
const done = [];

const fail = (msg) => {
  console.error(`✘ ${msg}\n  Nothing was changed. Paste services/workOrderHandoff.js and I will patch it by hand.`);
  process.exit(1);
};

/* ---- 1. startable stages --------------------------------------------------- */
if (/READY_FOR_PRODUCTION["']\s*,\s*["']MATERIAL_READY|["']MATERIAL_READY["'][^\]]*READY_FOR_PRODUCTION/.test(src.slice(src.indexOf('function startProduction')))) {
  done.push('start: already accepts READY_FOR_PRODUCTION');
} else {
  const fn = src.indexOf('export async function startProduction');
  if (fn < 0) fail('startProduction() not found.');
  const re = /\[\s*["']MATERIAL_READY["']\s*,\s*["']MATERIAL_CHECK["']\s*,\s*["']MATERIAL_SHORTAGE["']\s*\]/;
  const body = src.slice(fn, fn + 3000);
  const m = re.exec(body);
  if (!m) fail('The start stage list was not found in startProduction().');
  const at = fn + m.index;
  src = `${src.slice(0, at)}["MATERIAL_READY", "MATERIAL_CHECK", "MATERIAL_SHORTAGE", "READY_FOR_PRODUCTION"]${src.slice(at + m[0].length)}`;
  done.push('start: READY_FOR_PRODUCTION accepted');
}

/* ---- 2. dispatch phase ------------------------------------------------------- */
const MARK = '/* dispatch-phase */';
const fnD = src.indexOf('export async function dispatchReadiness');
if (fnD < 0) fail('dispatchReadiness() not found.');

if (!src.includes(MARK)) {
  const start = src.indexOf('const blockers = [', fnD);
  const end = start < 0 ? -1 : src.indexOf('].filter(Boolean);', start);
  if (start < 0 || end < 0) fail('The blockers list in dispatchReadiness() was not found.');
  const at = end + '].filter(Boolean);'.length;
  src = `${src.slice(0, at)}

  ${MARK}
  /* Dispatch conditions only mean something once the job is built. Before
     that: one neutral line (so closing stays refused) and phase NOT_BUILT,
     which the work order screen uses to show no dispatch banner at all. */
  const builtStages = ["INSPECTION", "QC_PASSED", "INVOICING", "CLOSED"];
  const isBuilt = builtStages.includes(wo.productionStage)
    || (Number(wo.producedQty || 0) >= Number(wo.quantity || 1) && wo.productionStage !== "IN_PRODUCTION");
  if (!isBuilt) {
    const stage = String(wo.productionStage || "not started").toLowerCase().replace(/_/g, " ");
    blockers.splice(0, blockers.length, \`Dispatch checks begin once \${wo.number} is built — it is \${stage}.\`);
  }${src.slice(at)}`;
  done.push('dispatch: phase gate added');
}

if (/phase:\s*isBuilt\s*\?/.test(src)) {
  done.push('dispatch: phase already returned');
} else {
  const fnD2 = src.indexOf('export async function dispatchReadiness');
  const ret = src.indexOf('return {', src.indexOf(MARK, fnD2));
  if (ret < 0) fail('The return of dispatchReadiness() was not found.');
  const at = ret + 'return {'.length;
  src = `${src.slice(0, at)}\n    phase: isBuilt ? "BUILT" : "NOT_BUILT",${src.slice(at)}`;
  done.push('dispatch: phase returned');
}

if (src === original) { console.log(`✔ Already up to date (${done.join('; ')}).`); process.exit(0); }

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, src);
try {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (e) {
  fs.copyFileSync(backup, file);
  fail(`Patched file did not parse; original restored.\n${e.stderr?.toString() || e.message}`);
}
console.log(`✔ workOrderHandoff.js — ${done.join('; ')}\n  backup: ${path.basename(backup)}`);
