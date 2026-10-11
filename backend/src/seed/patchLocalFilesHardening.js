import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Stops the local upload folder from serving active content.
 *
 * The files router serves .local-uploads with express.static, AHEAD of
 * authentication (so <img> tags work), and fileService accepts
 * application/octet-stream and keeps the uploaded file's own extension. An
 * uploaded "x.html" or "x.svg" would therefore be served as a web page from
 * the API's own origin — stored cross-site scripting.
 *
 * After this patch every file from that folder is sent with
 *   X-Content-Type-Options: nosniff
 *   images and PDFs   → a CSP that forbids scripts
 *   everything else   → Content-Type application/octet-stream,
 *                       Content-Disposition: attachment, CSP sandbox
 * so the browser downloads it and never runs it.
 *
 * It does NOT add authentication to that folder — that would break <img>
 * tags that cannot send a token. Moving confidential files off it is covered
 * in REVIEW.md (the new business-document register already never uses it).
 *
 *   node src/seed/patchLocalFilesHardening.js
 *
 * Finds every express.static(LOCAL_UPLOAD_DIR, {...}) under src/, backs up,
 * restores if the result does not parse, safe to run twice.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const MARK = '/* local-files-hardened */';

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (
  e.name === 'node_modules' || e.name.startsWith('.') ? []
    : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const STATIC = /express\.static\(\s*LOCAL_UPLOAD_DIR\s*,\s*\{([^}]*)\}\s*\)/g;
const targets = walk(src).filter((f) => f.endsWith('.js') && !f.includes(`${path.sep}seed${path.sep}`))
  .filter((f) => { STATIC.lastIndex = 0; return STATIC.test(fs.readFileSync(f, 'utf8')); });

if (!targets.length) {
  console.error('✘ No express.static(LOCAL_UPLOAD_DIR, { … }) found under src/. Nothing changed — paste the files router (modules/files/routes.js).');
  process.exit(1);
}

const HELPER = `
${MARK}
/*
 * Files from the local upload folder are served before authentication, so
 * nothing in it may run in the browser: images and PDFs are shown with a
 * no-script policy, everything else is forced to download.
 */
const INLINE_SAFE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf']);
function hardenStoredFile(res, filePath) {
  const dot = String(filePath).lastIndexOf('.');
  const ext = dot >= 0 ? String(filePath).slice(dot).toLowerCase() : '';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (INLINE_SAFE_EXT.has(ext)) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'");
    return;
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
}
`;

let changed = 0;
for (const file of targets) {
  let code = fs.readFileSync(file, 'utf8');
  if (code.includes(MARK)) { console.log(`✔ ${path.relative(src, file)} already hardened.`); continue; }

  code = code.replace(STATIC, (whole, opts) => {
    if (/setHeaders\s*:/.test(opts)) return whole; // someone already customised it; leave it
    const trimmed = opts.trim().replace(/,\s*$/, '');
    return `express.static(LOCAL_UPLOAD_DIR, { ${trimmed ? `${trimmed}, ` : ''}setHeaders: hardenStoredFile })`;
  });
  if (!code.includes('setHeaders: hardenStoredFile')) {
    console.error(`✘ ${path.relative(src, file)}: express.static already has its own setHeaders. Not changed — paste the file.`);
    continue;
  }
  /* Helper goes after the last import statement. */
  const imports = [...code.matchAll(/^import[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm)];
  const at = imports.length ? imports[imports.length - 1].index + imports[imports.length - 1][0].length : 0;
  code = `${code.slice(0, at)}\n${HELPER}${code.slice(at)}`;

  const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(file, backup);
  fs.writeFileSync(file, code);
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (e) {
    fs.copyFileSync(backup, file);
    console.error(`✘ ${path.relative(src, file)} did not parse after patching; original restored.\n${e.stderr?.toString() || e.message}`);
    process.exitCode = 1;
    continue;
  }
  changed += 1;
  console.log(`✔ ${path.relative(src, file)} — local uploads can no longer run in the browser.\n  backup: ${path.basename(backup)}`);
}
if (changed) console.log('  Restart the backend.');
