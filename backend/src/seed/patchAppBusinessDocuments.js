import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Mounts the business-document register and the PO gate in app.js.
 *
 *   node src/seed/patchAppBusinessDocuments.js
 *
 * Two lines, placed next to installSalesLifecycle — which app.js already mounts
 * early (after plantContext, before sales v2 / workflow / apiRouter). The gate
 * must sit before the confirm routes, and this is that spot.
 *
 *   import { installBusinessDocuments } from "./modules/businessDocuments/install.js";
 *   installBusinessDocuments(app);
 *
 * Backs up app.js, changes nothing unless both anchors are found, restores the
 * backup if the result does not parse, and is safe to run twice.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const file = path.join(src, 'app.js');
const backendRoot = path.resolve(src, '..');

if (!fs.existsSync(file)) { console.error(`✘ ${file} not found. Run from backend/.`); process.exit(1); }
let code = fs.readFileSync(file, 'utf8');

/* ---- dependency check: multer (not fatal) ---- */
try {
  const v = JSON.parse(fs.readFileSync(path.join(backendRoot, 'node_modules/multer/package.json'), 'utf8')).version;
  const [maj, min] = v.split('.').map(Number);
  if (maj < 2 || (maj === 2 && min < 4)) {
    console.warn(`! multer ${v} is installed. Versions below 2.4.0 have published denial-of-service advisories.\n  Upgrade:  cd backend && npm install multer@^2.4.0`);
  } else console.log(`✔ multer ${v}`);
} catch { console.warn('! multer is not installed in backend/node_modules — run npm install.'); }

if (code.includes('installBusinessDocuments')) {
  console.log('✔ app.js already mounts business documents. Nothing to do.');
  process.exit(0);
}
if (code.includes('/api/business-documents')) {
  console.error('✘ app.js already uses /api/business-documents for something else. Nothing changed — paste app.js.');
  process.exit(1);
}

const importLine = /^import\s*\{[^}]*\binstallSalesLifecycle\b[^}]*\}\s*from\s*(["'])([^"']+)\1;?[^\n]*$/m.exec(code);
const callLine = /^([ \t]*)installSalesLifecycle\(\s*app\s*\);?[^\n]*$/m.exec(code);
const missing = [];
if (!importLine) missing.push('the line importing installSalesLifecycle');
if (!callLine) missing.push('the line calling installSalesLifecycle(app)');
if (missing.length) {
  console.error(`✘ Not changed — app.js has no ${missing.join(' and no ')}.\n  Add these two lines by hand (import with the others; the call right after plantContext,\n  before the sales/workflow/api routers), or paste app.js:\n\n    import { installBusinessDocuments } from "./modules/businessDocuments/install.js";\n    installBusinessDocuments(app);\n`);
  process.exit(1);
}

const q = importLine[1];
const indent = callLine[1];
/* Call first (later in the file), so the import's offset stays valid. */
const callEnd = callLine.index + callLine[0].length;
code = `${code.slice(0, callEnd)}

${indent}/*
${indent}  Business documents — customer POs and client files on leads and orders
${indent}  (/api/business-documents), and the rule that an order cannot be confirmed
${indent}  without a PO or LOI on file. Before the sales and workflow routers.
${indent}*/
${indent}installBusinessDocuments(app);${code.slice(callEnd)}`;
const importEnd = importLine.index + importLine[0].length;
code = `${code.slice(0, importEnd)}\nimport { installBusinessDocuments } from ${q}./modules/businessDocuments/install.js${q};${code.slice(importEnd)}`;

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, code);
try {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (e) {
  fs.copyFileSync(backup, file);
  console.error(`✘ Patched app.js did not parse; original restored.\n${e.stderr?.toString() || e.message}`);
  process.exit(1);
}
console.log(`✔ app.js — business documents mounted after installSalesLifecycle(app).\n  backup: ${path.basename(backup)}\n  Restart the backend; the boot log prints "[business-documents] mounted …".`);
