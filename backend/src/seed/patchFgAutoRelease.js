import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Wires FG auto-release into services/workOrderHandoff.js.
 *
 * Your copy of that file has changed since I last saw it, so rather than send a
 * full replacement that would drop those changes, this edits exactly two places
 * and refuses to touch anything if either anchor is not found:
 *
 *   1. recordQcApproval — after the QC_PASSED save, release accepted output to FG.
 *   2. sendToAccounts   — release first; refuse only if still nothing in FG, and
 *                         say which number (accepted / in quarantine) is the problem.
 *
 * Safe to run twice (detects its own marker). Writes a timestamped backup and
 * restores it if the patched file fails `node --check`.
 *
 *   node src/seed/patchFgAutoRelease.js
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(here, '../services/workOrderHandoff.js');
const MARK = '/* fg-auto-release */';

if (!fs.existsSync(file)) {
  console.error(`✘ ${file} not found.`);
  process.exit(1);
}

let src = fs.readFileSync(file, 'utf8');
if (src.includes(MARK)) {
  console.log('✔ Already patched — nothing to do.');
  process.exit(0);
}

const fail = (msg) => {
  console.error(`✘ ${msg}\n  Nothing was changed. Paste services/workOrderHandoff.js and I will patch it by hand.`);
  process.exit(1);
};

/* --- import ------------------------------------------------------------- */
const importRe = /import\s+fgs\s+from\s+["']\.\/finishedGoods\.js["'];?/;
if (!importRe.test(src)) fail('Could not find `import fgs from "./finishedGoods.js"`.');
src = src.replace(importRe, (m) => `${m}\nimport { ensureReleased, explainFgBlock } from "./fgAutoRelease.js"; ${MARK}`);

/* --- 1. recordQcApproval ------------------------------------------------ */
const qcRe = /(wo\.qcApprovedBy\s*=\s*actor\?\._id;\s*\n\s*await wo\.save\(\{\s*session\s*\}\);)/g;
const qcHits = src.match(qcRe) || [];
if (qcHits.length !== 1) fail(`Expected one QC_PASSED save in recordQcApproval, found ${qcHits.length}.`);
src = src.replace(qcRe, `$1

  ${MARK}
  /* What quality accepted goes into the FG store now, so the next desk is not
     stopped by a quarantine gate nobody was shown. A failure here (no FG
     warehouse, output never posted to quarantine) must not undo the QC
     approval — it is reported again, with the reason, at "Send to accounts". */
  try {
    await ensureReleased(wo._id, { actor, reason: \`Released on QC approval of \${wo.number}\` });
  } catch (err) {
    console.warn(\`[fg-auto-release] \${wo.number}: \${err.message}\`);
  }`);

/* --- 2. sendToAccounts -------------------------------------------------- */
const gateRe = /const fgState = await fgs\.quarantineStatus\(wo\._id\);\s*\n\s*if \(fgState\.configured[\s\S]*?cannot be shipped[\s\S]*?\n\s*\);\s*\n\s*\}/;
const gateHit = src.match(gateRe);
if (!gateHit) fail('Could not find the quarantine gate in sendToAccounts.');
src = src.replace(gateRe, `${MARK}
  /* Release anything inspection accepted that is still in quarantine, then
     check. The gate is the same — accounts never invoices goods that are not
     in the FG store — but the release that satisfies it now happens here
     instead of on a screen nobody was pointed to. */
  await ensureReleased(wo._id, { actor, reason: \`Released on sending \${wo.number} to accounts\` });
  const fgState = await fgs.quarantineStatus(wo._id);
  if (fgState.configured && !(fgState.releasedQty > 0)) {
    throw conflict(explainFgBlock(wo.number, fgState));
  }`);

/* --- write, verify, roll back on failure ------------------------------- */
const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, src);

try {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (e) {
  fs.copyFileSync(backup, file);
  fail(`Patched file did not parse, original restored:\n${e.stderr?.toString() || e.message}`);
}

console.log('✔ workOrderHandoff.js patched');
console.log('  - recordQcApproval: releases accepted output to FG after QC approval');
console.log('  - sendToAccounts:   releases first, then checks; explains any remaining block');
console.log(`  backup: ${path.basename(backup)}`);
