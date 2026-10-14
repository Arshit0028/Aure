/**
 * Adds the standard chart of accounts codes that are missing. Nothing existing
 * is renamed, retyped or deleted (services/chartSetup.js).
 *
 *   npm run setup:chart                       show what would happen
 *   npm run setup:chart -- --apply            create the missing accounts
 *   npm run setup:chart -- --apply --fix-banks  also retype bank accounts created as
 *                                               INCOME/EXPENSE that have nothing posted
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { planChart, applyChart } from '../services/chartSetup.js';

const APPLY = process.argv.includes('--apply');
const FIX = process.argv.includes('--fix-banks');
await connectDb();
const plan = APPLY ? (await applyChart({ fixBanks: FIX })) : { plan: await planChart() };
const p = plan.plan;
console.log(`\n${APPLY ? 'APPLIED' : 'DRY RUN (add --apply to make the changes)'}\n`);
for (const a of p.accounts) console.log(`  ${a.action === 'EXISTS' ? 'have  ' : 'create'} ${a.code.padEnd(5)} ${a.name}${a.required ? '  [needed by postings]' : ''}${a.existing?.name && a.existing.name !== a.name ? `  (yours: "${a.existing.name}")` : ''}${a.similar ? `  — similar existing: ${a.similar.code} ${a.similar.name}` : ''}`);
if (p.bankIssues.length) {
  console.log('\nBank / cash accounts:');
  for (const b of p.bankIssues) console.log(`  ${b.code} ${b.name}: ${b.problem} → ${b.fixText}`);
}
if (APPLY) console.log(`\nCreated ${plan.created.length}; retyped ${plan.retyped.length}${plan.retyped.length ? `: ${plan.retyped.join(', ')}` : ''}.`);
console.log(`Still missing codes postings need: ${p.summary.requiredMissing.join(', ') || 'none'}\n`);
await mongoose.disconnect();
