import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Why the text saved under Setup › Plant documents › Quotation pages does not
 * show on a quotation. Follows the text from the database to the renderer and
 * stops at the first place it is lost.
 *
 *   node src/seed/checkQuotationContent.js QT/2026/00012
 *
 * Changes nothing.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const U = { skipPlantScope: true };
const num = process.argv[2];
const ok = (m) => console.log(`  ✔ ${m}`);
const bad = (m) => console.log(`  ✘ ${m}`);
const info = (m) => console.log(`    ${m}`);
const filled = (qc = {}) => Object.entries(qc || {}).filter(([, v]) => (Array.isArray(v) ? v.some((x) => String(x || '').trim()) : String(v ?? '').trim())).map(([k]) => k);
const verdicts = [];

async function main() {
  await connectDb();
  const PDP = mongoose.models.PlantDocumentProfile;
  if (!PDP) { bad('PlantDocumentProfile model is not loaded.'); return; }

  console.log('\n1. Does the running model know the field?');
  if (PDP.schema.path('quotationContent.greeting') || PDP.schema.path('quotationContent')) ok('PlantDocumentProfile has quotationContent');
  else { bad('PlantDocumentProfile has NO quotationContent path — saving silently drops the text (Mongoose strict mode).'); verdicts.push('The model file without quotationContent is the one loaded. Install models/plantDocuments.js from the quotation drop and restart.'); }

  console.log('\n2. What is stored, per plant?');
  const profiles = await PDP.find().populate('plant', 'code name').setOptions(U).lean();
  for (const p of profiles) info(`${p.plant?.code || p.plant} v${p.version || '?'}: ${filled(p.quotationContent).join(', ') || 'no quotation text saved'}`);
  if (!profiles.some((p) => filled(p.quotationContent).length)) verdicts.push('No plant has quotation text stored. The screen showed it before saving, but the save did not keep it — see step 1, or send services/plantDocuments.js (its list of editable fields must include quotationContent).');

  let q = null;
  if (num) {
    console.log(`\n3. Quotation ${num}`);
    const Q = mongoose.models.Quotation;
    q = Q ? await Q.findOne({ number: num }).setOptions(U).lean() : null;
    if (!q) { bad('not found (give the exact number, e.g. QT/2026/00012)'); }
    else {
      const prof = profiles.find((p) => String(p.plant?._id || p.plant) === String(q.plant));
      info(`plant: ${q.plant ? (prof?.plant?.code || q.plant) : 'NONE recorded'} · status ${q.status}${q.isLocked ? ' · locked' : ''}${q.sentAt ? ` · sent ${new Date(q.sentAt).toISOString().slice(0, 10)}` : ''}`);
      const stored = Object.keys(q).filter((k) => /pdf/i.test(k) && q[k]);
      if (stored.length) {
        info(`stored PDF fields: ${stored.join(', ')}`);
        if (q.isLocked || q.sentAt) verdicts.push(`${num} was sent, so it reprints the copy the customer received — new wording does not change it. Check with a new quotation or a revision.`);
      }
      if (!q.plant) verdicts.push(`${num} has no plant, so its header comes from the fallback (company defaults / the only plant), not necessarily the plant you edited.`);
      else if (prof && !filled(prof.quotationContent).length) verdicts.push(`${num} belongs to ${prof.plant?.code}, which has no quotation text saved — the text was saved on another plant.`);
    }
  }

  console.log('\n4. What the letterhead gives the renderer');
  try {
    const { loadLetterhead } = await import('../services/companySettings.js');
    const lh = await loadLetterhead({ plant: q?.plant, documentLabel: num || 'check' });
    info(`resolved: ${lh?.plant?.label || 'company defaults (no plant)'} · ${lh?.company?.legalName || '?'}`);
    const where = lh?.quotationContent ? 'lh.quotationContent' : lh?.company?.quotationContent ? 'lh.company.quotationContent' : null;
    if (!where) { bad('the letterhead carries no quotationContent'); verdicts.push('The letterhead built for printing drops the quotation text. Send services/plantDocuments.js (its shape() / loadPlantLetterhead).'); }
    else if (!filled(where === 'lh.quotationContent' ? lh.quotationContent : lh.company.quotationContent).length) { bad(`${where} is present but empty for this plant`); }
    else ok(`${where}: ${filled(where === 'lh.quotationContent' ? lh.quotationContent : lh.company.quotationContent).join(', ')}`);
    if (!lh?.plant) verdicts.push('Printing resolved to company defaults, not a plant — that is the "company defaults conflict": the quotation or install has no plant to choose.');
  } catch (err) {
    bad(`loadLetterhead failed: ${err.message}`);
  }

  console.log('\n5. What the quotation renderer reads');
  for (const rel of ['services/pdf/documentPdf.js', 'services/pdf/quotationPdf.js']) {
    const f = path.join(src, rel);
    if (!fs.existsSync(f)) continue;
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((l, i) => { if (/quotationContent\s*\(/.test(l)) info(`${rel}:${i + 1}  ${l.trim().slice(0, 140)}`); });
    if (!lines.some((l) => /quotationContent\s*\(\s*\w/.test(l))) verdicts.push(`${rel} calls quotationContent() without the plant's text — it always prints the standard wording.`);
  }

  console.log('\nVerdict');
  if (!verdicts.length) ok('Text is stored, the letterhead carries it and the renderer reads it. Open a NEW quotation (or a revision) of the same plant and preview its PDF.');
  for (const v of verdicts) bad(v);
  console.log('');
}

main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
