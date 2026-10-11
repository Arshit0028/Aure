import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Closes two holes in the legacy sales attachments router
 * (modules/sales/v2/attachments.routes.js, still used by quotation annexures).
 *
 * 0. Downloads never worked. GET /download/:fileId was registered AFTER
 *    GET /:entityType/:entityId, so "/download/<id>" was taken as
 *    entityType "download" and refused with 400. The route is moved above it.
 *
 * 1. Download by bare file id.
 *      GET /api/sales/attachments/download/:fileId
 *    checked only `sales.attachment.view`, then streamed ANY FileAsset whose id
 *    it was given — another plant's quotation annexure, a design drawing, a
 *    BOM sheet archived by an import. Now the file must belong to a sales
 *    record the user can see: attached to it, or stored for it. The record
 *    lookups go through the plant-scoped models, so another plant's file is
 *    "not found".
 *
 * 2. Registering someone else's file.
 *      POST /api/sales/attachments/:entityType/:entityId  { file: <id> }
 *    accepted any FileAsset id. Attaching a foreign file to your own quotation
 *    would have made fix 1 pass for it. Now the file must have been uploaded
 *    by the same user, or stored for that same record.
 *
 *   node src/seed/patchLegacySalesAttachments.js
 *
 * Backs up, changes nothing unless every anchor is found, restores if the
 * result does not parse, safe to run twice.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(here, '../modules/sales/v2/attachments.routes.js');
if (!fs.existsSync(file)) { console.error(`✘ ${file} not found.`); process.exit(1); }
let code = fs.readFileSync(file, 'utf8');

const DL_MARK = '/* download-owner-check */';
const REG_MARK = '/* registration-owner-check */';
if (code.includes(DL_MARK) && code.includes(REG_MARK) && code.includes('/* download-route-first */')) { console.log('✔ Already patched.'); process.exit(0); }

const problems = [];
if (!/import\s+mongoose\s+from\s+['"]mongoose['"]/.test(code)) problems.push('`import mongoose from "mongoose"`');
if (!/const\s+ATTACHABLE\s*=/.test(code)) problems.push('the ATTACHABLE map');
for (const name of ['notFound', 'forbidden', 'badRequest']) {
  if (!new RegExp(`\\b${name}\\b`).test(code.split('\nconst router')[0])) problems.push(`an import of ${name}`);
}

/* 1. download */
const dl = /router\.get\(\s*['"]\/download\/:fileId['"][^\n]*?async\s*\(\s*req\s*,\s*res\s*\)\s*=>\s*\{/.exec(code);
if (!code.includes(DL_MARK) && !dl) problems.push("the route router.get('/download/:fileId', … async (req, res) => {");

/* 2. registration */
const reg = /if\s*\(\s*!file\s*\)\s*throw\s+badRequest\([^\n]*\);/.exec(code);
if (!code.includes(REG_MARK) && !reg) problems.push("the line `if (!file) throw badRequest(…)` in the POST route");

if (problems.length) {
  console.error(`✘ Not changed — could not find:\n  - ${problems.join('\n  - ')}\nPaste modules/sales/v2/attachments.routes.js and I will return it complete.`);
  process.exit(1);
}

if (!code.includes(DL_MARK)) {
  const at = dl.index + dl[0].length;
  code = `${code.slice(0, at)}
    ${DL_MARK}
    {
      /* The file must belong to a sales record this user can see. Queries go
         through the plant-scoped models: another plant's file is not found. */
      const fid = String(req.params.fileId || '');
      if (!mongoose.isValidObjectId(fid)) throw notFound('That file is no longer available.');
      let owned = false;
      for (const cfg of Object.values(ATTACHABLE)) {
        const M = mongoose.models[cfg.model];
        if (M && await M.exists({ 'attachments.file': fid })) { owned = true; break; }
      }
      if (!owned) {
        const FA = mongoose.models.FileAsset;
        const meta = FA ? await FA.findById(fid).select('entityType entityId').lean() : null;
        const cfg = meta && Object.hasOwn(ATTACHABLE, meta.entityType) ? ATTACHABLE[meta.entityType] : null;
        const M = cfg && mongoose.models[cfg.model];
        owned = Boolean(M && meta.entityId && await M.exists({ _id: meta.entityId }));
      }
      if (!owned) throw notFound('That file is no longer available.');
    }
${code.slice(at)}`;
}

if (!code.includes(REG_MARK)) {
  const m = /if\s*\(\s*!file\s*\)\s*throw\s+badRequest\([^\n]*\);/.exec(code);
  const at = m.index + m[0].length;
  code = `${code.slice(0, at)}
  ${REG_MARK}
  {
    /* Only a file this user uploaded, or one stored for this very record. */
    if (!mongoose.isValidObjectId(String(file))) throw badRequest('That is not a valid file id.');
    const FA = mongoose.models.FileAsset;
    const asset = FA ? await FA.findById(file).select('uploadedBy entityType entityId').lean() : null;
    if (!asset) throw notFound('That file is no longer available.');
    const mine = String(asset.uploadedBy || '') === String(req.user?._id || '');
    const sameRecord = asset.entityType === req.params.entityType && String(asset.entityId || '') === String(req.params.entityId);
    if (!mine && !sameRecord) throw forbidden('Only files you uploaded yourself can be attached here.');
  }${code.slice(at)}`;
}

/* 0. Move the download route above the catch-all '/:entityType/:entityId'. */
{
  const ORDER_MARK = '/* download-route-first */';
  if (!code.includes(ORDER_MARK)) {
    const dlStart = /(\/\*\*[^\n]*\*\/\s*\n)?router\.get\(\s*['"]\/download\/:fileId['"]/.exec(code);
    const generic = /router\.get\(\s*['"]\/:entityType\/:entityId['"]/.exec(code);
    if (dlStart && generic && generic.index < dlStart.index) {
      const end = code.indexOf('\n}));', dlStart.index);
      if (end < 0) { console.error('✘ Could not find the end of the download route. Nothing changed.'); process.exit(1); }
      let block = code.slice(dlStart.index, end + 5);
      /* Safer headers while it moves: a quote in a file name can no longer break
         the header, and the browser may not guess a different type. */
      block = block.replace(
        /res\.setHeader\(\s*'Content-Disposition',\s*`attachment; filename="\$\{asset\.filename\}"`\s*\);/,
        "const safeName = String(asset.filename || 'download').replace(/[\"\\\\\\r\\n]/g, '_');\n" +
        "  res.setHeader('Content-Disposition', `attachment; filename=\"${safeName}\"; filename*=UTF-8''${encodeURIComponent(safeName)}`);\n" +
        "  res.setHeader('X-Content-Type-Options', 'nosniff');\n" +
        "  res.setHeader('Cache-Control', 'private, no-store');",
      );
      code = code.slice(0, dlStart.index) + code.slice(end + 5).replace(/^\n/, '');
      const at = /router\.get\(\s*['"]\/:entityType\/:entityId['"]/.exec(code).index;
      code = `${code.slice(0, at)}${ORDER_MARK}\n/* Before '/:entityType/:entityId', which would otherwise read "download" as an entity type. */\n${block}\n\n${code.slice(at)}`;
    }
  }
}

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
console.log(`✔ attachments.routes.js — downloads and registrations now check the file's owner.\n  backup: ${path.basename(backup)}\n  Restart the backend.`);
