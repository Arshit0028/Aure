import mongoose from 'mongoose';

/**
 * Dumps one saved quotation exactly as it sits in the database, recomputes its totals, and
 * lists any hook on the Quotation schema that runs on save.
 *
 * The reason for the last part: this module computes totals and then calls save(). If your
 * existing Quotation schema has its own pre-save hook that recalculates them, that hook runs
 * afterwards and wins — and it will only know about the fields it was written for, leaving
 * `taxableValue`, `cgstTotal`, `sgstTotal` and `igstTotal` at their defaults while
 * `subTotal` and `grandTotal` look correct. That combination is the signature.
 *
 *   node src/seed/inspectQuotation.js QT/2026/00010
 *   node src/seed/inspectQuotation.js            (the most recent one)
 */

const MONEY = ['subTotal', 'discountTotal', 'taxableValue', 'cgstTotal', 'sgstTotal',
  'igstTotal', 'taxTotal', 'roundOff', 'grandTotal'];

export async function inspectQuotation(number) {
  const Quotation = mongoose.model('Quotation');

  const doc = number
    ? await Quotation.findOne({ number }).lean()
    : await Quotation.findOne({}).sort({ createdAt: -1 }).lean();

  if (!doc) {
    console.error(number ? `No quotation numbered ${number}.` : 'No quotations exist yet.');
    return;
  }

  console.log('\n' + '='.repeat(72));
  console.log(`${doc.number}  ·  status ${doc.status}  ·  locked ${Boolean(doc.isLocked)}`);
  console.log('='.repeat(72));

  console.log('\nAPPROVAL');
  console.log(`  ${JSON.stringify(doc.approval || {}, null, 2).replace(/\n/g, '\n  ')}`);

  console.log('\nSTORED TOTALS');
  for (const f of MONEY) {
    const v = doc[f];
    console.log(`  ${f.padEnd(16)} ${v === undefined ? 'MISSING FROM DOCUMENT' : Number(v).toFixed(2)}`);
  }
  console.log(`  placeOfSupply    ${doc.placeOfSupply || '(empty — treated as inter-state)'}`);

  console.log('\nLINES');
  for (const l of doc.lines || []) {
    console.log(`  qty ${l.quantity} × ${l.rate} · taxRate ${l.taxRate}% · ` +
      `cgst ${l.cgst ?? '—'} sgst ${l.sgst ?? '—'} igst ${l.igst ?? '—'} ` +
      `tax ${l.taxAmount ?? '—'} total ${l.lineTotal ?? '—'}`);
  }

  /* -------------------- What the calculator would produce -------------------- */

  const { computeSalesTotals } = await import('../services/salesTotals.js');
  const { CompanyProfile } = await import('../models/salesCrm.js');
  const profile = await CompanyProfile.findOne({}).select('address gstin').lean();
  const stateCode = profile?.address?.stateCode || String(profile?.gstin || '').slice(0, 2);

  const recomputed = computeSalesTotals(JSON.parse(JSON.stringify(doc)), { companyStateCode: stateCode });

  console.log(`\nRECOMPUTED (company state ${stateCode || 'unknown'})`);
  let drift = false;
  for (const f of MONEY) {
    const stored = Number(doc[f] || 0);
    const fresh = Number(recomputed[f] || 0);
    const differs = Math.abs(stored - fresh) > 0.01;
    if (differs) drift = true;
    console.log(`  ${f.padEnd(16)} stored ${stored.toFixed(2).padStart(12)}   computed ${fresh.toFixed(2).padStart(12)}${differs ? '   ← DIFFERS' : ''}`);
  }

  /* ---------------------------- Hooks on the schema --------------------------- */

  const hooks = Quotation.schema.s?.hooks?._pres?.get('save') || [];
  console.log(`\nPRE-SAVE HOOKS ON Quotation (${hooks.length})`);
  for (const h of hooks) {
    const src = String(h.fn).slice(0, 220).replace(/\s+/g, ' ');
    console.log(`  ${h.fn.name || '(anonymous)'} — ${src}…`);
  }

  if (drift) {
    console.log('\n' + '-'.repeat(72));
    console.log('The stored figures differ from what the calculator produces.');
    console.log('If one of the hooks above recalculates totals, it runs after this module');
    console.log('sets them and overwrites the result. That hook needs to leave the GST');
    console.log('breakdown alone, or this module needs to stop computing it.');
    console.log('-'.repeat(72));
  }
  console.log('');
}

export default inspectQuotation;

if (process.argv[1]?.endsWith('inspectQuotation.js')) {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/factory-erp';
  await mongoose.connect(uri);
  await import('../models/index.js').catch(() => {});
  await import('../models/salesCrm.js');
  (await import('../models/salesUpgrade.js')).default();
  await inspectQuotation(process.argv[2]);
  await mongoose.disconnect();
}
