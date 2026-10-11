import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Logos, signatures and stamps that landed on the wrong plant.
 *
 * Until the fix, uploading an image for one plant while your home plant was
 * another created it under your HOME plant when that plant had none of that
 * kind (and failed with "plant … already exists" when it had one). This lists
 * every plant's images next to what the audit log says was uploaded for which
 * plant, and moves a misplaced image back.
 *
 *   node src/seed/checkPlantAssets.js            report
 *   node src/seed/checkPlantAssets.js --apply    move misplaced images to the plant they were uploaded for
 */
const APPLY = process.argv.includes('--apply');
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—');

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const plants = await db.collection('plants').find({}).project({ code: 1, name: 1 }).toArray();
  const byId = new Map(plants.map((p) => [String(p._id), p]));
  const byLabel = new Map(plants.map((p) => [[p.code, p.name].filter(Boolean).join(' — '), p]));
  const assets = await db.collection('plant_brand_assets').find({}).project({ data: 0 }).toArray();
  console.log('\nPlant images\n');
  for (const p of plants) {
    const mine = assets.filter((a) => String(a.plant) === String(p._id));
    console.log(`  ${p.code.padEnd(10)} ${['LOGO', 'SIGNATURE', 'STAMP'].map((k) => { const a = mine.find((x) => x.kind === k); return `${k.toLowerCase()}: ${a ? `${a.fileName || 'image'} (${when(a.updatedAt)})` : '—'}`; }).join(' · ')}`);
  }
  /* What the audit log says each upload was for. */
  const events = await db.collection('auditevents').find({ entityType: 'PlantBrandAsset', message: /uploaded/ }).sort({ createdAt: 1 }).toArray();
  const misplaced = [];
  for (const e of events) {
    const [label, kind] = String(e.entityNumber || '').split(' / ');
    const meant = byLabel.get(label);
    if (!meant || !kind) continue;
    const hasOwn = assets.some((a) => String(a.plant) === String(meant._id) && a.kind === kind);
    if (hasOwn) continue;
    /* The meant plant has none of that kind: an asset of that kind updated within a minute of the upload, on another plant, is it. */
    const elsewhere = assets.find((a) => a.kind === kind && String(a.plant) !== String(meant._id) && Math.abs(new Date(a.updatedAt) - new Date(e.createdAt)) < 60_000);
    if (elsewhere && !misplaced.some((m) => String(m.asset._id) === String(elsewhere._id))) misplaced.push({ asset: elsewhere, meant, at: e.createdAt });
  }
  if (!misplaced.length) { console.log('\n  ✔ Every image is on the plant it was uploaded for.\n'); return; }
  console.log(`\n  ✘ ${misplaced.length} image(s) uploaded for one plant but stored on another:`);
  for (const m of misplaced) console.log(`      ${m.asset.kind.toLowerCase()} "${m.asset.fileName || 'image'}" (${when(m.at)}) — meant for ${m.meant.code}, stored on ${byId.get(String(m.asset.plant))?.code}`);
  if (!APPLY) { console.log('\n  Nothing changed. Add --apply to move them.\n'); return; }
  for (const m of misplaced) {
    await db.collection('plant_brand_assets').updateOne({ _id: m.asset._id }, { $set: { plant: m.meant._id } });
    await db.collection('auditevents').insertOne({ action: 'UPDATE', module: 'admin', entityType: 'PlantBrandAsset', entityNumber: `${m.meant.code} / ${m.asset.kind}`,
      message: `Moved from ${byId.get(String(m.asset.plant))?.code} to ${m.meant.code}: it was uploaded for ${m.meant.code} but stored on the uploader's home plant`, createdAt: new Date(), updatedAt: new Date() });
  }
  console.log('  ✔ Moved. Reload Setup › Plant documents.\n');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
