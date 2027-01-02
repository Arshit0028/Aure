#!/usr/bin/env node
/**
 * Enterprise Finance Portal Backup, Integrity Verification & Controlled Restore Tool.
 *
 * Usage:
 *   node scripts/finance-backup-restore.mjs --backup --plant <PLANT_CODE_OR_ID> --out backup.json
 *   node scripts/finance-backup-restore.mjs --verify --in backup.json
 *   node scripts/finance-backup-restore.mjs --restore --in backup.json [--apply]
 */
import 'dotenv/config';
import fs from 'node:fs/promises';
import mongoose from 'mongoose';
import '../src/tenancy/plantScope.js';
import { connectDb } from '../src/config/db.js';
import '../src/models/index.js';
import { Plant } from '../src/models/admin.js';
import {
  FinanceFolder,
  FinanceDocument,
  FinancialObligation,
  FinanceReminderLog,
  FinanceAuditLog,
  FinanceSettings,
} from '../src/models/financePortal.js';
import { createFinanceSnapshot, verifyFinanceSnapshot } from '../src/modules/finance/reporting.js';
import { verifyFinanceAuditChain } from '../src/modules/finance/auditLedger.js';

function getArg(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
}

const has = (flag) => process.argv.includes(flag);

async function resolvePlant(ref) {
  if (!ref) return Plant.findOne({ isActive: { $ne: false } }).sort({ isDefault: -1 }).lean();
  if (mongoose.isValidObjectId(ref)) return Plant.findById(ref).lean();
  return Plant.findOne({ code: String(ref).toUpperCase() }).lean();
}

async function run() {
  if (has('--verify')) {
    const file = getArg('--in');
    if (!file) throw new Error('--in <snapshot.json> is required');
    const snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
    const res = verifyFinanceSnapshot(snapshot);
    console.log(JSON.stringify(res, null, 2));
    if (!res.valid) process.exit(2);
    return;
  }

  await connectDb();

  if (has('--backup')) {
    const plant = await resolvePlant(getArg('--plant'));
    if (!plant) throw new Error('Plant not found');
    const outPath = getArg('--out') || `finance-backup-${plant.code}-${new Date().toISOString().slice(0, 10)}.json`;
    const snapshot = await createFinanceSnapshot({ plantId: plant._id, actor: { name: 'finance-backup-cli' } });
    await fs.writeFile(outPath, JSON.stringify(snapshot, null, 2), 'utf8');
    console.log(`Backup written to ${outPath} (checksum=${snapshot.checksum}, counts=${JSON.stringify(snapshot.counts)})`);
    await mongoose.disconnect();
    return;
  }

  if (has('--restore')) {
    const file = getArg('--in');
    const apply = has('--apply');
    if (!file) throw new Error('--in <snapshot.json> is required');
    const snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
    const check = verifyFinanceSnapshot(snapshot);
    if (!check.valid) {
      console.error('Refusing restore — snapshot failed integrity verification:', check.issues);
      await mongoose.disconnect();
      process.exit(2);
    }
    console.log(`Snapshot verified (${snapshot.checksum}). Mode: ${apply ? 'APPLY (upsert missing records only — non-destructive)' : 'DRY-RUN'}`);
    const collections = [
      ['folders', FinanceFolder],
      ['documents', FinanceDocument],
      ['obligations', FinancialObligation],
      ['reminders', FinanceReminderLog],
      ['auditLogs', FinanceAuditLog],
    ];
    const restored = {};
    for (const [key, Model] of collections) {
      const rows = snapshot.data[key] || [];
      let inserted = 0;
      for (const row of rows) {
        const oid = new mongoose.Types.ObjectId(String(row._id));
        const exists = await Model.collection.findOne({ _id: oid }, { projection: { _id: 1 } });
        if (exists) continue;
        if (apply) {
          const doc = { ...row, _id: oid, plant: new mongoose.Types.ObjectId(String(row.plant)) };
          if (key === 'obligations' && doc.amountDecimal) {
            doc.amountDecimal = mongoose.Types.Decimal128.fromString(String(doc.amountDecimal));
          }
          await Model.collection.insertOne(doc);
        }
        inserted += 1;
      }
      restored[key] = { inSnapshot: rows.length, toRestore: inserted };
    }
    if (snapshot.data.settings && apply) {
      const s = snapshot.data.settings;
      await FinanceSettings.collection.updateOne(
        { plant: new mongoose.Types.ObjectId(String(s.plant)) },
        { $setOnInsert: { ...s, _id: new mongoose.Types.ObjectId(String(s._id)), plant: new mongoose.Types.ObjectId(String(s.plant)) } },
        { upsert: true },
      );
    }
    console.log('Restore summary:', JSON.stringify(restored, null, 2));
    if (apply) {
      const chain = await verifyFinanceAuditChain(snapshot.plant._id);
      console.log('Post-restore audit chain check:', JSON.stringify(chain));
    }
    await mongoose.disconnect();
    return;
  }

  console.log('Specify --backup, --verify, or --restore.');
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
