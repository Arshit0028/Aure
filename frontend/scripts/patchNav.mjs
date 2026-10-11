import fs from 'node:fs';
import path from 'node:path';

/**
 * Adds the document-centre screens to the sidebar in src/config/modules.jsx.
 *
 * RequirePermission only lets a user onto paths listed in that file, so a page
 * with a route in App.jsx but no entry here is invisible AND unreachable.
 *
 * Finds each anchor entry by its own braces, so it works whether entries are
 * written on one line  { to: '/x', label: 'X', ... }  or across several
 *   {
 *     to: "/x",
 *     label: "X",
 *   },
 * and writes the new entry in the same layout, quote style and indentation as
 * the entry it follows. Adds only what is missing, backs up first, writes
 * nothing if any anchor is missing, and restores the backup if the result does
 * not parse. Safe to run again.
 *
 *   cd frontend && node scripts/patchNav.mjs
 */

const file = path.resolve('src/config/modules.jsx');
if (!fs.existsSync(file)) { console.error(`✘ ${file} not found — run this from the frontend/ folder.`); process.exit(1); }
let src = fs.readFileSync(file, 'utf8');
const original = src;

const PLAN = [
  { after: '/accounts/reports', to: '/accounts/wo-billing', label: 'WO billing', icon: 'FileText', perm: 'accounts.read' },
  { after: '/admin/masters', to: '/admin/plant-documents', label: 'Plant documents', icon: 'Factory', perm: 'admin.read' },
  { after: '/admin/plant-documents', to: '/admin/company-settings', label: 'Company defaults', icon: 'Settings', perm: 'admin.read' },
  { after: '/admin/company-settings', to: '/admin/terms-templates', label: 'Terms & conditions', icon: 'ScrollText', perm: 'admin.read' },
  { after: '/inventory/balances', to: '/inventory/finished-goods', label: 'Quarantine → FG', icon: 'PackageCheck', perm: 'inventory.read' },
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const toRe = (p) => new RegExp(`to:\\s*(['"])${esc(p)}\\1`);
const has = (p) => toRe(p).test(src);

/** The full { ... } object literal that contains `to: "<p>"`, with its bounds. */
function entryFor(p) {
  const m = toRe(p).exec(src);
  if (!m) return null;
  let depth = 0;
  let start = -1;
  for (let i = m.index; i >= 0; i -= 1) {           // walk back to the opening brace
    if (src[i] === '}') depth += 1;
    else if (src[i] === '{') { if (depth === 0) { start = i; break; } depth -= 1; }
  }
  if (start < 0) return null;
  depth = 0;
  let end = -1;
  for (let i = start; i < src.length; i += 1) {     // forward to its matching close
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  const lineStart = src.lastIndexOf('\n', start) + 1;
  const indent = src.slice(lineStart, start).match(/^[ \t]*/)[0];
  const text = src.slice(start, end + 1);
  const hasComma = /^\s*,/.test(src.slice(end + 1));
  return { start, end, indent, text, quote: m[1], multiline: text.includes('\n'), hasComma };
}

function render(item, a) {
  const q = a.quote;
  if (!a.multiline) {
    return `{ to: ${q}${item.to}${q}, label: ${q}${item.label}${q}, icon: ${item.icon}, perm: ${q}${item.perm}${q} }`;
  }
  /* Copy the anchor's inner indentation and trailing-comma habit. */
  const inner = (a.text.match(/\n([ \t]+)to:/) || [, `${a.indent}  `])[1];
  const trailing = /,\s*\n[ \t]*\}$/.test(a.text) ? ',' : '';
  return [
    '{',
    `${inner}to: ${q}${item.to}${q},`,
    `${inner}label: ${q}${item.label}${q},`,
    `${inner}icon: ${item.icon},`,
    `${inner}perm: ${q}${item.perm}${q}${trailing}`,
    `${a.indent}}`,
  ].join('\n');
}

const added = [];
const failures = [];

for (const item of PLAN) {
  if (has(item.to)) continue;
  const a = entryFor(item.after);
  if (!a) { failures.push(`anchor ${item.after} not found (for ${item.to})`); continue; }
  const block = render(item, a);
  if (a.hasComma) {
    /* anchor is followed by a comma: insert after that comma */
    const commaAt = src.indexOf(',', a.end + 1);
    src = `${src.slice(0, commaAt + 1)}\n${a.indent}${block},${src.slice(commaAt + 1)}`;
  } else {
    /* anchor was the last element: give it a comma, new entry has none */
    src = `${src.slice(0, a.end + 1)},\n${a.indent}${block}${src.slice(a.end + 1)}`;
  }
  added.push(item);
}

/* lucide-react import: add any icon the new entries use */
const icons = [...new Set(added.map((a) => a.icon))];
if (icons.length) {
  const imp = src.match(/import\s*\{([^}]*)\}\s*from\s*['"]lucide-react['"]/);
  if (!imp) failures.push('lucide-react import not found');
  else {
    const present = imp[1].split(',').map((x) => x.trim()).filter(Boolean);
    const missing = icons.filter((i) => !present.includes(i));
    if (missing.length) {
      const multi = imp[1].includes('\n');
      const body = multi
        ? `${imp[1].replace(/,?\s*$/, '')},\n  ${missing.join(',\n  ')},\n`
        : ` ${[...present, ...missing].join(', ')} `;
      src = src.replace(imp[0], imp[0].replace(imp[1], body));
    }
  }
}

if (failures.length) {
  console.error(`✘ Not changed:\n  - ${failures.join('\n  - ')}\nPaste src/config/modules.jsx and I will add them by hand.`);
  process.exit(1);
}
if (src === original) { console.log('✔ Sidebar already has every entry.'); process.exit(0); }

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, src);

/* Syntax check with the esbuild Vite already installed. */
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

console.log('✔ Sidebar updated:');
for (const a of added) console.log(`  + ${a.label.padEnd(20)} ${a.to}`);
console.log(`  backup: ${path.basename(backup)}`);
