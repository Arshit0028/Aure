import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // before models compile, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/documentCentre.js';
import '../models/plantDocuments.js';

/**
 * Replaces plant details typed literally into terms templates with plant
 * placeholders, so each document prints ITS plant's details.
 *
 *   node src/seed/convertTermsToPlaceholders.js           dry run — shows every change
 *   node src/seed/convertTermsToPlaceholders.js --apply   writes them
 *
 * Looks, in every terms template (Setup › Terms & conditions and the sales
 * quotation library), for each plant's
 *   GSTIN → {{plant.gstin}}   PAN → {{plant.pan}}   CIN → {{plant.cin}}   TAN → {{plant.tan}}
 *   bank account no. → {{bank.accountNumber}}   IFSC → {{bank.ifsc}}
 *   legal name (2+ words) → {{plant.legalName}} / {{plant.legalName|upper}}
 *
 * Issued documents are NOT touched: a sent quotation or posted invoice keeps
 * the terms it was printed with. Run again after fixing a plant's legal name —
 * it only converts what it finds and is safe to repeat.
 */

const APPLY = process.argv.includes('--apply');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function literalsFor(profiles) {
  const pairs = [];
  for (const p of profiles) {
    const bank = (p.bankAccounts || []).find((b) => b.isDefault) || (p.bankAccounts || [])[0] || {};
    if (p.legalName && p.legalName.trim().split(/\s+/).length >= 2) {
      pairs.push([p.legalName.toUpperCase(), '{{plant.legalName|upper}}', true]);
      pairs.push([p.legalName, '{{plant.legalName}}', false]);
    }
    for (const [v, token] of [[p.gstin, '{{plant.gstin}}'], [p.pan, '{{plant.pan}}'], [p.cin, '{{plant.cin}}'], [p.tan, '{{plant.tan}}'], [bank.accountNumber, '{{bank.accountNumber}}'], [bank.ifsc, '{{bank.ifsc}}']]) {
      if (v && String(v).trim().length >= 6) pairs.push([String(v).trim(), token, true]);
    }
  }
  return pairs.sort((a, b) => b[0].length - a[0].length); // longest first
}

function convert(text, pairs) {
  let out = text;
  for (const [lit, token, caseSensitive] of pairs) {
    out = out.replace(new RegExp(`(?<![\\w])${esc(lit)}(?![\\w])`, caseSensitive ? 'g' : 'gi'), token);
  }
  return out;
}

/* Walks a template document's text fields (clauses, terms, sections …) and converts in place. */
function walk(node, pairs, changes, path = '') {
  if (typeof node === 'string') {
    const next = convert(node, pairs);
    if (next !== node) changes.push({ path, before: node, after: next });
    return next;
  }
  if (Array.isArray(node)) return node.map((v, i) => walk(v, pairs, changes, `${path}[${i}]`));
  if (node && typeof node === 'object' && !(node instanceof mongoose.Types.ObjectId) && !(node instanceof Date)) {
    for (const k of Object.keys(node)) {
      if (['_id', 'createdBy', 'updatedBy', 'createdAt', 'updatedAt', '__v', 'code', 'module'].includes(k)) continue;
      node[k] = walk(node[k], pairs, changes, path ? `${path}.${k}` : k);
    }
  }
  return node;
}

async function main() {
  await connectDb();
  const profiles = await mongoose.model('PlantDocumentProfile').find().lean();
  const company = await (mongoose.models.SalesCompanyProfile || mongoose.models.CompanyProfile)?.findOne({ key: 'DEFAULT' }).lean();
  const pairs = literalsFor([...profiles, ...(company ? [company] : [])]);
  if (!pairs.length) { console.log('\nNo plant details to look for — fill the plant profiles first.\n'); return; }

  const libraries = ['DocumentTermsTemplate', 'SalesTermsTemplate', 'TermsTemplate'].filter((n) => mongoose.models[n]);
  let total = 0;
  console.log(`\n${APPLY ? 'Converting' : 'Dry run'} — looking for: ${[...new Set(pairs.map(([, t]) => t))].join(', ')}\n`);

  for (const name of libraries) {
    const coll = mongoose.models[name].collection;
    const rows = await coll.find({}).toArray();
    for (const row of rows) {
      const changes = [];
      const { _id, ...rest } = row;
      const next = walk(structuredClone(rest), pairs, changes);
      if (!changes.length) continue;
      total += changes.length;
      console.log(`  ${name} · ${row.title || row.name || row.code || _id}`);
      for (const c of changes) {
        console.log(`     ${c.path}\n       − ${c.before.slice(0, 140)}\n       + ${c.after.slice(0, 140)}`);
      }
      if (APPLY) {
        const $set = Object.fromEntries(Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(rest[k])).map((k) => [k, next[k]]));
        await coll.updateOne({ _id }, { $set, ...(typeof row.version === 'number' ? { $inc: { version: 1 } } : {}) });
      }
    }
  }
  console.log(total ? `\n${total} text(s) ${APPLY ? 'converted' : 'would be converted'}.${APPLY ? '' : ' Re-run with --apply.'}\n` : '\n✔ No literal plant details found in any terms template.\n');
}

main()
  .catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
