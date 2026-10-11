import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Fixes quarantineStatus() in services/finishedGoods.js reading "released" as 0.
 *
 * It loads the work order with
 *     .select("number item quantity producedQty plant")
 * and then computes  released = wo.releasedToFgQty ?? 0  — but releasedToFgQty
 * is not in the select, so released is ALWAYS 0. Consequences:
 *   - "Send to accounts" refuses a work order that was released correctly
 *     (WO/2026/00008: in FG 1/1, yet "released 0" → refused)
 *   - "releasable" never goes down, so the same accepted quantity could be
 *     released again if more stock appeared in quarantine
 *
 * Adds releasedToFgQty to that select. Nothing else changes.
 * Backs up, refuses if the anchor is missing, restores if the result does not
 * parse, safe to run twice.
 *
 *   node src/seed/patchQuarantineStatus.js
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(here, '../services/finishedGoods.js');
if (!fs.existsSync(file)) { console.error(`✘ ${file} not found.`); process.exit(1); }
let src = fs.readFileSync(file, 'utf8');

const fn = src.indexOf('export async function quarantineStatus');
if (fn < 0) { console.error('✘ quarantineStatus() not found. Nothing changed — paste services/finishedGoods.js.'); process.exit(1); }

/* The first .select(...) inside quarantineStatus — the work order load. */
const re = /\.select\(\s*(["'`])([^"'`]*)\1\s*\)/g;
re.lastIndex = fn;
const m = re.exec(src);
if (!m || m.index > fn + 1500) { console.error('✘ The work order .select(...) in quarantineStatus() was not found. Nothing changed.'); process.exit(1); }

const fields = m[2].split(/\s+/).filter(Boolean);
if (fields.includes('releasedToFgQty')) { console.log('✔ Already patched — quarantineStatus() reads releasedToFgQty.'); process.exit(0); }

const replacement = `.select(${m[1]}${[...fields, 'releasedToFgQty'].join(' ')}${m[1]})`;
const patched = `${src.slice(0, m.index)}${replacement}${src.slice(m.index + m[0].length)}`;

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, patched);
try {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (e) {
  fs.copyFileSync(backup, file);
  console.error(`✘ Patched file did not parse; original restored.\n${e.stderr?.toString() || e.message}`);
  process.exit(1);
}
console.log(`✔ finishedGoods.js — quarantineStatus() now reads releasedToFgQty\n  ${m[0]}\n→ ${replacement}\n  backup: ${path.basename(backup)}`);
