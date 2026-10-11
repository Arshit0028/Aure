import fs from 'node:fs';
import path from 'node:path';

/**
 * Lists every relative import that points at a file that does not exist.
 * Read-only. Run from backend/:
 *   node src/seed/checkImports.js src ../frontend/src
 */
const roots = process.argv.slice(2).length ? process.argv.slice(2) : ['src', '../frontend/src'];
const TRY = ['', '.js', '.jsx', '.mjs', '/index.js', '/index.jsx'];
const RE = /(?:from\s*|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g;

const walk = (d) => fs.existsSync(d)
  ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.name === 'node_modules' || e.name.startsWith('.') ? [] :
      e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])
  : [];

const missing = new Map();
let scanned = 0;
for (const root of roots) {
  for (const file of walk(root).filter((f) => /\.(m?js|jsx)$/.test(f))) {
    scanned += 1;
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(RE)) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (TRY.some((ext) => fs.existsSync(target + ext) && fs.statSync(target + ext).isFile())) continue;
      const key = path.relative(process.cwd(), target);
      if (!missing.has(key)) missing.set(key, []);
      missing.get(key).push(path.relative(process.cwd(), file));
    }
  }
}

console.log(`Scanned ${scanned} files in ${roots.join(', ')}\n`);
if (!missing.size) { console.log('✔ Every relative import resolves.'); process.exit(0); }
console.log(`✘ ${missing.size} missing file(s):\n`);
for (const [target, from] of [...missing].sort()) {
  console.log(`  ${target}`);
  for (const f of from) console.log(`      ← ${f}`);
}
process.exit(1);
