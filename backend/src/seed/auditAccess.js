import fs from 'node:fs';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { scopedModels } from '../tenancy/plantScope.js';
import { OWNED } from '../tenancy/ownerScope.js';
import { PARENTS } from '../tenancy/divisionScope.js';

/**
 * Access-control audit — writes ACCESS-AUDIT-<date>.md. Read-only; needs no database.
 *   node src/seed/auditAccess.js
 *
 *   1. every API route: is it signed-in? does it check a permission? (open write routes are the risk)
 *   2. every model: isolated by plant? by owner? by division? (shared = everyone with the permission sees all)
 *   3. code that writes with the raw driver (bypasses all three layers) — to review
 */
const { createApp } = await import('../app.js');
const app = createApp();
const routes = [];
const fnText = (f) => `${f.name || ''} ${Function.prototype.toString.call(f).slice(0, 600)}`;
function walk(stack, prefix = '', inherited = { auth: false, perm: false }) {
  const flags = { ...inherited };
  for (const layer of stack || []) {
    if (layer.route) {
      const text = layer.route.stack.map((x) => fnText(x.handle)).join(' ');
      for (const m of Object.keys(layer.route.methods)) {
        routes.push({ method: m.toUpperCase(), path: `${prefix}${layer.route.path}`,
          auth: flags.auth || /authenticate|Sign in to continue/.test(text), perm: flags.perm || /permission|authorize|requireAnyRole|permissionSet|can\(/i.test(text) });
      }
    } else if (layer.handle?.stack) {
      const src = layer.regexp?.source || '';
      const mount = src.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\\\//g, '/').replace(/\/\?\$$/, '').replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, ':param');
      walk(layer.handle.stack, `${prefix}${mount && !mount.startsWith('/') ? '/' : ''}${mount}`, flags);
    } else if (layer.handle) {
      /* router- or app-level middleware: applies to every route registered after it */
      const t = fnText(layer.handle);
      if (/authenticate|Sign in to continue/.test(t) && !/optional/i.test(t)) flags.auth = true;
      if (/permissionSet|requirePermission|authorize/.test(t)) flags.perm = true;
    }
  }
}
walk(app._router?.stack || app.router?.stack);
const models = Object.keys(mongoose.models).sort().map((n) => {
  const s = mongoose.models[n].schema;
  return { name: n, plant: s.$plantScoped || 'shared', owner: OWNED[n] || '—', division: s.$divisionScoped ? 'yes' : (n in PARENTS ? 'NOT INSTALLED' : '—') };
});
const raw = [];
for (const dir of ['services', 'modules']) {
  const walkFs = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const p = `${d}/${e.name}`;
    if (e.isDirectory()) return walkFs(p);
    if (!p.endsWith('.js')) return;
    fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => { if (/\.collection\.(updateOne|updateMany|deleteOne|deleteMany|insertOne|insertMany|findOneAndUpdate|replaceOne)\(/.test(line)) raw.push(`${p}:${i + 1}`); });
  });
  walkFs(new URL(`../${dir}`, import.meta.url).pathname);
}
const open = routes.filter((r) => !r.auth && !/\/auth\/|\/health|\/public|\/portal|\/webhook/.test(r.path));
const noPerm = routes.filter((r) => r.auth && !r.perm && r.method !== 'GET');
const day = new Date().toISOString().slice(0, 10);
const md = [
  `# Access-control audit — ${day}`, '',
  `Routes: ${routes.length}. Without sign-in (outside auth / public / portal): ${open.length}. Writes without a permission check: ${noPerm.length}.`, '',
  '## Writes that check sign-in but no permission (review each)', '', ...(noPerm.length ? noPerm.map((r) => `- ${r.method} ${r.path}`) : ['- none']), '',
  '## Routes without sign-in (review each)', '', ...(open.length ? open.map((r) => `- ${r.method} ${r.path}`) : ['- none']), '',
  '## Data isolation by model', '', '| Model | Plant | Owner (module) | Division |', '|---|---|---|---|', ...models.map((m) => `| ${m.name} | ${m.plant} | ${m.owner} | ${m.division} |`), '',
  '## Raw-driver writes (bypass every isolation layer; must be preceded by a scoped read or be system work)', '', ...raw.map((r) => `- ${r}`), '',
];
const file = `ACCESS-AUDIT-${day}.md`;
fs.writeFileSync(file, md.join('\n'));
console.log(`\n  Routes ${routes.length} · open ${open.length} · writes without a permission check ${noPerm.length} · models ${models.length} (division-isolated ${models.filter((m) => m.division === 'yes').length}) · raw writes ${raw.length}`);
console.log(`  ✔ ${file}\n`);
process.exit(0);
