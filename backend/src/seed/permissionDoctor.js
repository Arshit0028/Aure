#!/usr/bin/env node
/**
 * The permission doctor.
 *
 * Everything this checks was found by hand once. The point of writing it down as
 * a script is that it will be found again — a route added without a guard, a key
 * typed slightly wrong, a frontend check against a permission the server has
 * never heard of. None of those produce an error at runtime. They produce a
 * button that does nothing, or a screen open to the wrong desk, and both get
 * reported months later as "the system is being strange".
 *
 * Static analysis, no database, no server. Safe to run in CI:
 *
 *   node src/seed/permissionDoctor.js
 *   node src/seed/permissionDoctor.js --strict     # exit 1 on any finding
 *   node src/seed/permissionDoctor.js --json
 *
 * Findings are graded. HIGH is something a user can do today that they should
 * not be able to, or cannot do that they should. MEDIUM is a latent hole — a
 * pattern that is not yet exploitable but will be after the next refactor. LOW
 * is housekeeping.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_SRC = path.resolve(HERE, '..');
const FRONTEND_SRC = path.resolve(BACKEND_SRC, '../../frontend/src');

const { ALL_PERMISSIONS, ROLE_TEMPLATES, expand, rolesWith } =
  await import(path.join(BACKEND_SRC, 'utils/permissions.js'));
const { SALES_PERMISSION_KEYS } =
  await import(path.join(BACKEND_SRC, 'config/salesPermissions.js'));
const { tierOf } = await import(path.join(BACKEND_SRC, 'middleware/authz.js'));

const args = process.argv.slice(2);
const STRICT = args.includes('--strict');
const JSON_OUT = args.includes('--json');

const findings = [];
const add = (severity, title, detail, where) =>
  findings.push({ severity, title, detail, where });

/* -------------------------------------------------------------------------- */

function walk(dir, exts = ['.js', '.jsx']) {
  if (!fs.existsSync(dir)) return [];
  let out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out = out.concat(walk(full, exts));
    } else if (exts.includes(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

const rel = (f) => path.relative(path.resolve(BACKEND_SRC, '../..'), f);

/**
 * Comments out, before anything is matched.
 *
 * This file's first run reported three high findings inside middleware/authz.js
 * and one in the workflow router, all of them quotations of the bug being
 * described in a doc comment. A linter that flags its own documentation teaches
 * people to skim its output, which is the one thing it cannot afford.
 */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const read = (f) => stripComments(fs.readFileSync(f, 'utf8'));

/* -------------------------------------------------------------------------- *
 * 1. Route guard coverage
 *
 * Every route definition is matched, then the text between the path and the
 * handler's `(req` is inspected for a guard. Named helpers count — the routers
 * define `production()`, `store()`, `buyer()`, `keeper()` and `reader`, and a
 * check that did not understand them would report forty false positives and be
 * ignored, which is worse than not running.
 * -------------------------------------------------------------------------- */

const GUARD_PATTERN =
  /\b(guard|guardAll|withPolicy|requirePermission|requireAnyRole|can|production|store|buyer|keeper|reader|approver|planner|p)\b\s*[(,]|\breader\b/;

const ROUTE_PATTERN = /(?:router|app)\.(get|post|put|patch|delete)\(\s*(['"`])(.*?)\2\s*,/gs;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Unauthenticated by design. Keep in step with EXEMPT in middleware/authz.js. */
const EXEMPT_FILES = [/modules[/\\]auth[/\\]routes\.js$/, /portal\.routes\.js$/];

/**
 * Some routes need no permission because the row scope *is* the permission —
 * marking your own notifications read, for instance, where the filter is
 * `recipient: req.user._id` and there is nothing a permission could usefully
 * add. Those are marked at the route:
 *
 *   // authz:exempt — scoped to the caller's own rows
 *   router.post('/notifications/read', ...)
 *
 * A marker is a claim someone made deliberately and can be reviewed. Silence is
 * not. This reads the marker from the raw source, before comments are stripped.
 */
function exemptRoutes(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const marked = new Set();
  for (const m of raw.matchAll(/\/\/\s*authz:exempt[^\n]*\n\s*(?:router|app)\.(get|post|put|patch|delete)\(\s*(['"`])(.*?)\2/g)) {
    marked.add(`${m[1].toUpperCase()} ${m[3]}`);
  }
  return marked;
}

function auditRouteCoverage() {
  const routeFiles = walk(path.join(BACKEND_SRC, 'modules'), ['.js']);
  let total = 0;
  const unguarded = [];

  for (const file of routeFiles) {
    if (EXEMPT_FILES.some((re) => re.test(file))) continue;
    const src = read(file);
    const exempt = exemptRoutes(file);

    // A router-level guard covers everything mounted after it.
    const routerLevelGuard = /router\.use\((?!['"]).*?(requirePermission|guard\()/s.test(src);

    for (const m of src.matchAll(ROUTE_PATTERN)) {
      total += 1;
      const after = src.slice(m.index + m[0].length, m.index + m[0].length + 700);
      const handlerAt = after.indexOf('(req');
      const middlewareText = handlerAt > 0 ? after.slice(0, handlerAt) : after.slice(0, 250);

      const method = m[1].toUpperCase();
      if (routerLevelGuard || GUARD_PATTERN.test(middlewareText)) continue;
      if (exempt.has(`${method} ${m[3]}`)) continue;

      unguarded.push({ method, route: m[3], file });

      add(
        MUTATING.has(method) ? 'HIGH' : 'MEDIUM',
        `${method} ${m[3]} has no permission check`,
        MUTATING.has(method)
          ? 'This route mutates state and any authenticated user reaches it. Add a guard(...), or add it to EXEMPT in middleware/authz.js if it is open by design.'
          : 'This route reads data with no permission check. If the data is cross-module, every desk can see it.',
        rel(file)
      );
    }
  }

  return { total, unguarded: unguarded.length };
}

/* -------------------------------------------------------------------------- *
 * 2. Key validity and tier discipline, backend
 * -------------------------------------------------------------------------- */

function auditBackendKeys() {
  const files = walk(BACKEND_SRC, ['.js']);
  const demanded = new Set();

  for (const file of files) {
    const src = read(file);

    for (const m of src.matchAll(/\b(?:requirePermission|guard|guardAll)\(([^)]*)\)/g)) {
      const keys = [...m[1].matchAll(/['"]([a-z_]+\.[a-z_]+)['"]/g)].map((k) => k[1]);
      if (!keys.length) continue;
      keys.forEach((k) => demanded.add(k));

      const unknown = keys.filter((k) => !ALL_PERMISSIONS.includes(k));
      if (unknown.length) {
        add(
          'HIGH',
          `Permission key does not exist: ${unknown.join(', ')}`,
          'A key outside the catalogue never matches, so this route denies everyone including an administrator. Almost always a typo.',
          rel(file)
        );
      }

      const tiers = new Set(keys.filter((k) => ALL_PERMISSIONS.includes(k)).map(tierOf));
      if (tiers.has('read') && tiers.size > 1) {
        add(
          'HIGH',
          `Read key beside a write key: ${keys.join(', ')}`,
          'These guards are any-of, so the read key is the one that decides. Read is granted across desks on purpose, so this grants the action to every neighbouring desk.',
          rel(file)
        );
      }
    }
  }

  return demanded;
}

/* -------------------------------------------------------------------------- *
 * 3. Role coverage
 *
 * A permission a route demands but no role grants is invisible until somebody
 * hits a 403 they cannot explain — and the notification layer has the same
 * failure quietly, mailing an approval request to nobody.
 * -------------------------------------------------------------------------- */

function auditRoleCoverage(demanded) {
  for (const key of [...demanded].sort()) {
    if (!ALL_PERMISSIONS.includes(key)) continue;
    const holders = rolesWith(key).filter((r) => r !== 'ADMIN');
    if (holders.length) continue;

    add(
      'MEDIUM',
      `Only ADMIN can ${key}`,
      'A route demands this and no ordinary role grants it, so the work queues behind whoever holds the admin login — or everyone who needs it is made an admin, and the permission model stops describing reality.',
      'utils/permissions.js'
    );
  }

  // Separation of duties: raising and approving in the same desk.
  for (const [code, template] of Object.entries(ROLE_TEMPLATES)) {
    if (code === 'ADMIN') continue;
    const held = expand(template);
    for (const mod of new Set([...held].map((p) => p.split('.')[0]))) {
      if (held.has(`${mod}.create`) && held.has(`${mod}.approve`)) {
        add(
          'MEDIUM',
          `${code} can both raise and approve in ${mod}`,
          'The point of an approval gate is that someone other than the requester looks at it. Either split the role, or attach notRequester() from middleware/authz.js to that module\u2019s approve routes so the gate holds per document rather than per role.',
          'utils/permissions.js'
        );
      }
    }
  }
}

/* -------------------------------------------------------------------------- *
 * 4. Frontend agreement
 *
 * The failure this catches is silent in both directions: a key the server has
 * never heard of hides a button from everyone, and a nav entry whose `perm` is
 * misspelled removes a screen from the sidebar with no error anywhere.
 * -------------------------------------------------------------------------- */

function auditFrontend() {
  if (!fs.existsSync(FRONTEND_SRC)) {
    add('LOW', 'Frontend not found next to the backend', `Looked in ${FRONTEND_SRC}. The frontend half of this audit was skipped.`, '');
    return;
  }

  const valid = new Set([...ALL_PERMISSIONS, ...SALES_PERMISSION_KEYS]);
  const seen = new Set();

  for (const file of walk(FRONTEND_SRC)) {
    const src = read(file);
    const keys = [];

    for (const m of src.matchAll(/\bcan\(([^)]*)\)/g)) {
      keys.push(...[...m[1].matchAll(/['"]([a-z_]+\.[a-z_.]+)['"]/g)].map((k) => [k[1], 'can()']));
    }
    for (const m of src.matchAll(/\bperm:\s*(\[[^\]]*\]|['"][^'"]*['"])/g)) {
      keys.push(...[...m[1].matchAll(/['"]([a-z_]+\.[a-z_.]+)['"]/g)].map((k) => [k[1], 'nav perm']));
    }
    for (const m of src.matchAll(/\bvisibleWith:\s*\[([^\]]*)\]/g)) {
      keys.push(...[...m[1].matchAll(/['"]([a-z_]+\.[a-z_.]+)['"]/g)].map((k) => [k[1], 'module visibility']));
    }

    for (const [key, kind] of keys) {
      if (key.endsWith('.*') || valid.has(key)) continue;
      const id = `${key}|${file}`;
      if (seen.has(id)) continue;
      seen.add(id);

      add(
        'HIGH',
        `Frontend checks a permission that does not exist: ${key}`,
        `Used as a ${kind}. The server has no such key, so this check is false for every user and whatever it protects is invisible to everyone — while the API behind it happily honours a click nobody can make.`,
        rel(file)
      );
    }
  }
}

/* -------------------------------------------------------------------------- */

const coverage = auditRouteCoverage();
const demanded = auditBackendKeys();
auditRoleCoverage(demanded);
auditFrontend();

const rank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.title.localeCompare(b.title));

const counts = findings.reduce((acc, f) => ({ ...acc, [f.severity]: (acc[f.severity] || 0) + 1 }), {});

if (JSON_OUT) {
  console.log(JSON.stringify({ coverage, counts, findings }, null, 2));
} else {
  console.log('\nPermission doctor\n' + '='.repeat(72));
  console.log(`Routes inspected        ${coverage.total}`);
  console.log(`Unguarded               ${coverage.unguarded}`);
  console.log(`Permission keys in use  ${demanded.size} of ${ALL_PERMISSIONS.length} in the catalogue`);
  console.log(`Roles defined           ${Object.keys(ROLE_TEMPLATES).length}`);

  if (!findings.length) {
    console.log('\nNothing to report.\n');
  } else {
    console.log(
      `\nFindings: ${counts.HIGH || 0} high, ${counts.MEDIUM || 0} medium, ${counts.LOW || 0} low\n`
    );
    let current = null;
    for (const f of findings) {
      if (f.severity !== current) {
        current = f.severity;
        console.log('-'.repeat(72));
        console.log(current);
        console.log('-'.repeat(72));
      }
      console.log(`\n  ${f.title}`);
      if (f.where) console.log(`  ${f.where}`);
      console.log(`      ${f.detail}`);
    }
    console.log('');
  }
}

if (STRICT && findings.some((f) => f.severity === 'HIGH')) process.exit(1);
