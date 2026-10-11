import fs from 'node:fs';
import path from 'node:path';

/**
 * Puts image / datasheet / drawing upload on the product page, under the
 * product image in "What the customer sees".
 *
 * Three edits in src/pages/masters/ProductDetail.jsx:
 *   1. import ProductMedia
 *   2. Overview receives the page's refresh, so the hero image updates after an upload
 *   3. <ProductMedia /> rendered after the hero image block
 *
 * All-or-nothing, backs up first, restores if the result does not parse,
 * safe to run again.
 *
 *   cd frontend && node scripts/patchProductDetail.mjs
 */

const file = path.resolve('src/pages/masters/ProductDetail.jsx');
if (!fs.existsSync(file)) { console.error(`✘ ${file} not found — run from the frontend/ folder.`); process.exit(1); }
let src = fs.readFileSync(file, 'utf8');
if (src.includes('<ProductMedia')) { console.log('✔ Already patched.'); process.exit(0); }
const missing = [];

/* 1. import, after the last import line */
const imports = [...src.matchAll(/^import .+;$/gm)];
if (!imports.length) missing.push('import block');
else {
  const last = imports[imports.length - 1];
  const at = last.index + last[0].length;
  src = `${src.slice(0, at)}\nimport ProductMedia from "../../components/ProductMedia.jsx";${src.slice(at)}`;
}

/* 2. pass refresh into Overview */
const call = /<Overview\s+data=\{data\}\s*\/>/;
const def = /function Overview\(\{\s*data\s*\}\)/;
if (!call.test(src) || !def.test(src)) missing.push('<Overview data={data} /> and function Overview({ data })');
else {
  src = src.replace(call, '<Overview data={data} onChanged={refresh} />');
  src = src.replace(def, 'function Overview({ data, onChanged })');
}

/* 3. render after the hero block */
const marker = src.indexOf('No product image on the master');
const close = marker < 0 ? -1 : src.indexOf(')}', marker);
if (close < 0) missing.push('the product image block ("No product image on the master")');
else {
  const at = close + 2;
  src = `${src.slice(0, at)}

        {/* Upload and manage images, datasheets and drawings. */}
        <ProductMedia productId={product._id} onChanged={onChanged} />${src.slice(at)}`;
}

if (missing.length) {
  console.error(`✘ Not changed — could not find:\n  - ${missing.join('\n  - ')}\nPaste src/pages/masters/ProductDetail.jsx and I will return it complete.`);
  process.exit(1);
}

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
console.log(`✔ ProductDetail.jsx — upload panel added under the product image.\n  backup: ${path.basename(backup)}`);
