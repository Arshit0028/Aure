import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * Adds the Annexures panel to the quotation page (end of the page).
 *
 * Uses the JavaScript parser Vite already has (@babel/parser, via
 * @vitejs/plugin-react) to find the page component's returned JSX, so the
 * insertion does not depend on how the file is formatted. Adds:
 *   import QuotationAnnexures from "../../components/QuotationAnnexures.jsx";
 *   <QuotationAnnexures />   as the last child of the page's returned markup
 * The panel reads the quotation id from the URL itself.
 *
 * Backs up first, restores if the result does not parse, safe to run again.
 *
 *   cd frontend && node scripts/patchQuotationDetail.mjs
 */

const file = path.resolve('src/pages/sales/QuotationDetail.jsx');
if (!fs.existsSync(file)) { console.error(`✘ ${file} not found — run from the frontend/ folder.`); process.exit(1); }
let src = fs.readFileSync(file, 'utf8');
if (src.includes('<QuotationAnnexures')) { console.log('✔ Already patched.'); process.exit(0); }

const require = createRequire(path.resolve('package.json'));
let parse;
try { ({ parse } = require('@babel/parser')); } catch {
  console.error('✘ @babel/parser is not available in frontend/node_modules. Paste src/pages/sales/QuotationDetail.jsx and I will return it complete.');
  process.exit(1);
}

const ast = parse(src, { sourceType: 'module', plugins: ['jsx'] });

/* The default-exported component. */
const decl = ast.program.body.find((n) => n.type === 'ExportDefaultDeclaration');
let fn = decl?.declaration;
if (fn?.type === 'Identifier') {
  const name = fn.name;
  fn = ast.program.body.map((n) => (n.type === 'ExportNamedDeclaration' ? n.declaration : n))
    .find((n) => (n?.type === 'FunctionDeclaration' && n.id?.name === name)
      || (n?.type === 'VariableDeclaration' && n.declarations.some((d) => d.id?.name === name)));
  if (fn?.type === 'VariableDeclaration') fn = fn.declarations.find((d) => d.id?.name === name)?.init;
}
if (!fn?.body) { console.error('✘ The default-exported page component was not found.'); process.exit(1); }

/* Its LAST top-level return of JSX — the fully loaded page, after the loading/empty early returns. */
const returns = [];
(function walk(node, depth) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'ReturnStatement' && depth === 0 && node.argument && /JSX/.test(node.argument.type)) returns.push(node.argument);
  if (/Function/.test(node.type) && node !== fn) return; // nested components and callbacks do not count
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (k === 'loc' || k === 'start' || k === 'end') continue;
    if (Array.isArray(v)) v.forEach((c) => walk(c, depth)); else if (v && typeof v.type === 'string') walk(v, depth);
  }
})(fn.body, 0);
let root = returns[returns.length - 1];
while (root?.type === 'JSXExpressionContainer') root = root.expression;
if (!root || !(root.closingElement || root.closingFragment)) { console.error('✘ The page markup could not be located.'); process.exit(1); }

const at = (root.closingElement || root.closingFragment).start;
const lineStart = src.lastIndexOf('\n', at) + 1;
const indent = (src.slice(lineStart, at).match(/^\s*/) || [''])[0];
src = `${src.slice(0, at)}  <QuotationAnnexures />\n${indent}${src.slice(at)}`;

/* Import after the last import line. */
const imports = [...src.matchAll(/^import .+;$/gm)];
const last = imports[imports.length - 1];
src = `${src.slice(0, last.index + last[0].length)}\nimport QuotationAnnexures from "../../components/QuotationAnnexures.jsx";${src.slice(last.index + last[0].length)}`;

try { parse(src, { sourceType: 'module', plugins: ['jsx'] }); } catch (e) {
  console.error(`✘ The result would not parse — nothing written.\n${e.message}`);
  process.exit(1);
}
const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, src);
console.log(`✔ QuotationDetail.jsx — Annexures panel added at the end of the page.\n  backup: ${path.basename(backup)}`);
