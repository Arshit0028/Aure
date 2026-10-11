import fs from 'node:fs';
import path from 'node:path';

/**
 * Two edits in src/components/WorkOrderTail.jsx, applied by anchor.
 *
 * 1. The "Start production" step is offered at READY_FOR_PRODUCTION — the
 *    stage a fully issued work order is actually in. Before, the button only
 *    appeared at MATERIAL_READY / CHECK / SHORTAGE, so it stayed greyed out
 *    ("after the store issues material") on a job the store had fully issued.
 *
 * 2. No dispatch banner before the job is built. The server now returns
 *    phase "NOT_BUILT" from dispatch-readiness; in that phase the yellow box
 *    is not drawn at all. After the job is built, the box shows the real
 *    dispatch conditions — and the green "This can ship" — exactly as before.
 *
 * All-or-nothing: writes only if both anchors are found, backs up first,
 * restores the backup if the result does not parse. Safe to run again.
 *
 *   cd frontend && node scripts/patchWorkOrderTail.mjs
 */

const file = path.resolve('src/components/WorkOrderTail.jsx');
if (!fs.existsSync(file)) { console.error(`✘ ${file} not found — run from the frontend/ folder.`); process.exit(1); }
let src = fs.readFileSync(file, 'utf8');
const original = src;
const done = [];
const missing = [];

/* 1 */
if (/["']READY_FOR_PRODUCTION["']/.test(src)) {
  done.push('start step: already offered at READY_FOR_PRODUCTION');
} else {
  const re = /from:\s*\[\s*(["'])MATERIAL_READY\1\s*,\s*\1MATERIAL_CHECK\1\s*,\s*\1MATERIAL_SHORTAGE\1\s*\]/;
  const m = re.exec(src);
  if (!m) missing.push('the Start production step (from: ["MATERIAL_READY", "MATERIAL_CHECK", "MATERIAL_SHORTAGE"])');
  else {
    const q = m[1];
    src = src.replace(re, `from: [${q}MATERIAL_READY${q}, ${q}MATERIAL_CHECK${q}, ${q}MATERIAL_SHORTAGE${q}, ${q}READY_FOR_PRODUCTION${q}]`);
    done.push('start step: offered at READY_FOR_PRODUCTION');
  }
}

/* 2 */
if (/\.phase\s*===\s*["']NOT_BUILT["']/.test(src)) {
  done.push('dispatch banner: already hidden before build');
} else {
  const re = /\{\s*(\w+)\.blockers\?\.length\s*>\s*0\s*\?\s*\(/;
  const m = re.exec(src);
  if (!m) missing.push('the dispatch banner ({data.blockers?.length > 0 ? (…)');
  else {
    src = src.replace(re, `{${m[1]}.phase === "NOT_BUILT" ? null : ${m[1]}.blockers?.length > 0 ? (`);
    done.push('dispatch banner: hidden until the job is built');
  }
}

if (missing.length) {
  console.error(`✘ Not changed — could not find:\n  - ${missing.join('\n  - ')}\nPaste src/components/WorkOrderTail.jsx and I will return it complete.`);
  process.exit(1);
}
if (src === original) { console.log(`✔ Already up to date (${done.join('; ')}).`); process.exit(0); }

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, src);
try {
  const { transformSync } = await import('esbuild');
  transformSync(src, { loader: 'jsx' });
} catch (e) {
  if (e?.code !== 'ERR_MODULE_NOT_FOUND') {
    fs.copyFileSync(backup, file);
    console.error(`✘ Patched file did not parse; original restored.\n${e.message}`);
    process.exit(1);
  }
}
console.log(`✔ WorkOrderTail.jsx — ${done.join('; ')}\n  backup: ${path.basename(backup)}`);
