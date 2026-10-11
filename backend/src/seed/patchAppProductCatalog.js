import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Mounts /api/product-catalog in app.js (one import, one call). Backs up; safe to run twice. */
const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app.js');
let code = fs.readFileSync(file, 'utf8');
if (code.includes('installProductCatalog')) { console.log('✔ app.js already mounts the product catalog.'); process.exit(0); }
const names = ['installProcurementControl', 'installBusinessDocuments', 'installSalesLifecycle'];
const call = names.map((n) => new RegExp(`^([ \\t]*)${n}\\(\\s*app\\s*\\);?[^\\n]*$`, 'm').exec(code)).find(Boolean);
const imp = /^import\s*\{[^}]*\binstall(SalesLifecycle|BusinessDocuments|ProcurementControl)\b[^}]*\}\s*from\s*(["'])[^"']+\2;?[^\n]*$/m.exec(code);
if (!call || !imp) {
  console.error('✘ Not changed — add by hand, before the /api routers:\n    import { installProductCatalog } from "./modules/productCatalog/install.js";\n    installProductCatalog(app);');
  process.exit(1);
}
const end = call.index + call[0].length;
code = `${code.slice(0, end)}\n\n${call[1]}/* Product picker for quotations: cascading filters over the Product Master. */\n${call[1]}installProductCatalog(app);${code.slice(end)}`;
const iend = imp.index + imp[0].length;
code = `${code.slice(0, iend)}\nimport { installProductCatalog } from ${imp[2]}./modules/productCatalog/install.js${imp[2]};${code.slice(iend)}`;
const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup); fs.writeFileSync(file, code);
try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); } catch (e) { fs.copyFileSync(backup, file); console.error(`✘ Did not parse; restored.\n${e.stderr}`); process.exit(1); }
console.log(`✔ app.js — product catalog mounted. backup: ${path.basename(backup)}`);
