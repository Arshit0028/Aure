import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { ROLE_TEMPLATES } from '../utils/permissions.js';

/**
 * Switches on Costing & pricing for existing roles — adds, never removes.
 *
 *   node src/seed/grantCosting.js
 *
 *   COSTING (new role)          the costing desk: read, create, update, approve, export
 *   SALES, SALES_MANAGER        raise and read costing requests
 *   PLANT_HEAD, MANAGEMENT      read, approve (send a costing to sales)
 *   ACCOUNTS_MANAGER            read; profit & margins
 *   ACCOUNTS                    profit & margins (admin and finance are the only ones who see profit)
 *   ADMIN                       already has everything
 *
 * Also gives costing requests their number series: CR/2026/00001.
 * Then assign the COSTING role to your costing team under Setup › Users.
 */

const GRANTS = {
  SALES: ['costing.read', 'costing.create'],
  SALES_MANAGER: ['costing.read', 'costing.create'],
  PLANT_HEAD: ['costing.read', 'costing.approve'],
  MANAGEMENT: ['costing.read', 'costing.approve'],
  ACCOUNTS_MANAGER: ['costing.read', 'profit.read', 'profit.export'],
  ACCOUNTS: ['profit.read', 'profit.export'],
};

async function main() {
  await connectDb();
  const { Role, NumberSeries } = mongoose.models;
  for (const code of ['COSTING_ADMIN','COSTING_USER']) {
    await Role.updateOne({code}, {
      $setOnInsert:{code,name:code==='COSTING_ADMIN'?'Price list administrator':'Panel estimator',isSystem:true},
      $addToSet:{permissions:{$each:ROLE_TEMPLATES[code]}},
    },{upsert:true});
  }
  const r = await Role.updateOne(
    { code: 'COSTING' },
    { $setOnInsert: { code: 'COSTING', name: 'Costing & pricing', description: 'Costing desk: cost sheets and prices for sales requests', isSystem: true }, $addToSet: { permissions: { $each: ROLE_TEMPLATES.COSTING } } },
    { upsert: true },
  );
  console.log(`  ✔ role COSTING ${r.upsertedCount ? 'created' : 'updated'}`);
  for (const [code, perms] of Object.entries(GRANTS)) {
    const u = await Role.updateOne({ code }, { $addToSet: { permissions: { $each: perms } } });
    console.log(`  ${u.matchedCount ? '✔' : '·'} ${code.padEnd(17)} ${u.matchedCount ? `+ ${perms.join(', ')}` : 'not on this install'}`);
  }
  if (NumberSeries) {
    const n = await NumberSeries.updateOne({ documentType: 'CostingRequest' }, { $setOnInsert: { documentType: 'CostingRequest', prefix: 'CR', padding: 5, nextNumber: 1, resetPolicy: 'YEARLY' } }, { upsert: true });
    console.log(`  ✔ number series CostingRequest ${n.upsertedCount ? 'created (CR/…)' : 'already set'}`);
  }
  console.log('\n  Next: Setup › Users — give your costing team the "Costing & pricing" role. Users must sign in again to pick it up.\n');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
