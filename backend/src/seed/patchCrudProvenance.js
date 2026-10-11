import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Lets edit forms save again: server-owned audit stamps are ignored, not refused.
 *
 * assertNoProtectedFields() in the CRUD factory refuses any write naming a
 * protected field. That is right for lifecycle and access fields — status,
 * approval, roles, permissions — which have their own endpoints and rules.
 * It is wrong for provenance — createdBy, updatedBy, createdAt, updatedAt —
 * plus _id and __v: an edit form loads the record and saves it back, so those
 * arrive unchanged on every save, and Product Master (and every other generic
 * edit form) failed with "cannot be set through the generic Item endpoint".
 *
 * The server sets provenance itself on every write, so dropping what the
 * client sent changes nothing it could have meant. Lifecycle and access fields
 * are still refused by name, exactly as before.
 *
 * Finds the CRUD factory by its function, backs it up, refuses if the anchor
 * is missing, restores if the result does not parse. Safe to run twice.
 *
 *   node src/seed/patchCrudProvenance.js
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const MARK = '/* provenance-ignored */';

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.name === 'node_modules' || e.name.startsWith('.') ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const file = walk(src).filter((f) => f.endsWith('.js') && !f.includes(`${path.sep}seed${path.sep}`))
  .find((f) => /function assertNoProtectedFields\s*\(/.test(fs.readFileSync(f, 'utf8')));
if (!file) { console.error('✘ assertNoProtectedFields() not found under src/. Nothing changed — paste the CRUD factory file.'); process.exit(1); }

let code = fs.readFileSync(file, 'utf8');
if (code.includes(MARK)) { console.log(`✔ Already patched (${path.relative(src, file)}).`); process.exit(0); }

const m = /function assertNoProtectedFields\s*\(\s*body\s*,[^)]*\)\s*\{/.exec(code);
if (!m) { console.error('✘ assertNoProtectedFields(body, …) signature not recognised. Nothing changed.'); process.exit(1); }
const at = m.index + m[0].length;
code = `${code.slice(0, at)}
  ${MARK}
  /* Provenance is set by the server on every write. A form that loads a record
     and saves it back sends these unchanged; drop them rather than refuse the
     save. Lifecycle and access fields below are still refused by name. */
  if (body && typeof body === 'object') {
    for (const f of ['createdBy', 'updatedBy', 'createdAt', 'updatedAt', '_id', '__v', 'id']) delete body[f];
  }
${code.slice(at)}`;

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, code);
try {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (e) {
  fs.copyFileSync(backup, file);
  console.error(`✘ Patched file did not parse; original restored.\n${e.stderr?.toString() || e.message}`);
  process.exit(1);
}
console.log(`✔ ${path.relative(src, file)}: audit stamps from edit forms are now ignored, not refused.\n  backup: ${path.basename(backup)}`);
