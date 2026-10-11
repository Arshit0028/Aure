import mongoose from 'mongoose';

/**
 * Undoes what earlier versions of this module wrote into your roles and approval policies.
 *
 * That version invented a three-part permission vocabulary (`sales.quotation.approve`) and
 * wrote it into Role.permissions, plus created four roles duplicating ones you already had.
 * Neither does anything now — the module resolves against the native `<module>.<action>`
 * keys instead — but the strings sit in the roles screen looking meaningful, and the
 * duplicate roles are assignable to real people.
 *
 *   node src/seed/cleanupSalesRoles.js --dry-run    show what would change
 *   node src/seed/cleanupSalesRoles.js              apply it
 *
 * Run the dry run first. Deleting an approval policy someone edited by hand is not
 * recoverable, and the heuristics below are good but not omniscient.
 */

const DUPLICATE_ROLE_CODES = ['SALESPERSON', 'SALES_MANAGER', 'FINANCE', 'PRODUCTION'];

/** Three-part sales keys, and the module-wide ones that only this module understood. */
const isOrphanKey = (p) => {
  const key = String(p);
  if (!key.startsWith('sales.')) return false;
  const parts = key.split('.');
  if (parts.length >= 3) return true;                       // sales.quotation.approve
  return ['sales.admin', 'sales.override', 'sales.viewall'].includes(key);
};

export async function cleanup({ dryRun = false } = {}) {
  const Role = mongoose.model('Role');
  const User = mongoose.model('User');

  console.log(dryRun ? '\nDRY RUN — nothing will be written\n' : '\nApplying cleanup\n');

  /* ------------------------- Strip the orphan keys ------------------------- */

  const roles = await Role.find({});
  let cleaned = 0;

  let stranded = 0;

  for (const role of roles) {
    const orphans = (role.permissions || []).filter(isOrphanKey);
    if (!orphans.length) continue;

    const kept = (role.permissions || []).filter((p) => !isOrphanKey(p));

    /*
     * Refuse to empty a role.
     *
     * A role left holding nothing is not a tidied role — it is a group of people who can no
     * longer sign in to anything. This happens when an earlier version of this module
     * created a role that the application also defines: the copy in the database has only
     * the keys that version wrote, and none of the native ones from ROLE_TEMPLATES. The
     * repair is to let the application's own seed rewrite the role, not to strip it here.
     */
    if (!kept.length) {
      console.log(
        `  ${String(role.code).padEnd(22)} SKIPPED — removing them would leave it with no ` +
        'permissions at all.'
      );
      stranded += 1;
      continue;
    }

    console.log(`  ${String(role.code).padEnd(22)} remove ${String(orphans.length).padStart(3)} orphan key(s), ${kept.length} remain`);

    if (!dryRun) {
      role.permissions = kept;
      await role.save();
    }
    cleaned += 1;
  }
  if (!cleaned && !stranded) console.log('  No orphan permission keys found.');

  if (stranded) {
    console.log('\n' + '!'.repeat(72));
    console.log(`${stranded} role(s) hold nothing but the dead keys, which means this module`);
    console.log('created them before your own seed had run. Restore them first:');
    console.log('');
    console.log('    npm run seed          (rewrites roles from utils/permissions.js)');
    console.log('    node src/seed/cleanupSalesRoles.js');
    console.log('');
    console.log('Your seed uses findOneAndUpdate on Role, so it replaces the permissions');
    console.log('array wholesale — running it puts ADMIN back to ["*"] and the rest back to');
    console.log('their templates, and clears these keys as a side effect. It is safe to run');
    console.log('repeatedly: everything else in it upserts.');
    console.log('!'.repeat(72));
  }

  /* --------------------- Remove the duplicate roles ------------------------ */

  console.log('');
  let removed = 0;

  for (const code of DUPLICATE_ROLE_CODES) {
    const role = await Role.findOne({ code });
    if (!role) continue;

    const holders = await User.countDocuments({ roles: role._id });
    if (holders > 0) {
      console.log(`  ${code.padEnd(22)} KEPT — ${holders} user(s) are attached to it`);
      continue;
    }

    console.log(`  ${code.padEnd(22)} remove (nobody attached)`);
    if (!dryRun) await Role.deleteOne({ _id: role._id });
    removed += 1;
  }
  if (!removed) console.log('  No duplicate roles to remove.');

  /* --------------------- Approval policies: code-named ---------------------- */

  /*
   * An earlier seed matched policies on the wrong field and ended up naming them after
   * their internal codes — "QT-STD", "SO-HIGH" — instead of their descriptive names. Those
   * sit alongside the properly named ones this application already had, and because the
   * engine picks by priority then recency, a stray duplicate can quietly take over the
   * chain for a whole document type.
   */
  const Policy = mongoose.models.ApprovalPolicy;
  console.log('');

  if (!Policy) {
    console.log('  ApprovalPolicy model not registered — skipping policy cleanup.');
  } else {
    const codeNamed = await Policy.find({
      module: 'sales',
      name: { $regex: /^(QT|PI|SO)-[A-Z-]+$/ }
    }).lean();

    for (const p of codeNamed) {
      console.log(`  policy "${p.name}" (${p.documentType}, ${p.steps?.length || 0} step(s)) — remove, it was named after an internal code`);
      if (!dryRun) await Policy.deleteOne({ _id: p._id });
    }
    if (!codeNamed.length) console.log('  No code-named policies found.');

    /* ------------------- Approval policies: same name twice ------------------- */

    const all = await Policy.find({ module: 'sales' }).sort({ createdAt: 1 }).lean();
    const seen = new Map();
    let dupes = 0;

    for (const p of all) {
      const key = `${p.documentType}::${p.name}`;
      if (!seen.has(key)) { seen.set(key, p); continue; }

      /*
       * Two policies with the same name and document type. Keep the one that actually has
       * steps — a stepless policy auto-approves, so keeping it by accident would disable
       * sign-off entirely. If both have steps, keep the older; it is the one that has been
       * in use.
       */
      const kept = seen.get(key);
      const keepExisting = (kept.steps?.length || 0) >= (p.steps?.length || 0);
      const drop = keepExisting ? p : kept;
      if (!keepExisting) seen.set(key, p);

      console.log(`  policy "${p.name}" (${p.documentType}) — duplicate, removing the copy with ${drop.steps?.length || 0} step(s)`);
      if (!dryRun) await Policy.deleteOne({ _id: drop._id });
      dupes += 1;
    }
    if (!dupes) console.log('  No duplicate policy names found.');

    /* ------------------------- Overlapping value bands ------------------------ */

    const remaining = dryRun ? all : await Policy.find({ module: 'sales' }).lean();
    const byType = {};
    for (const p of remaining) (byType[p.documentType] ||= []).push(p);

    for (const [type, list] of Object.entries(byType)) {
      const sorted = [...list].sort((a, b) => (a.minAmount || 0) - (b.minAmount || 0));
      for (let i = 0; i < sorted.length - 1; i += 1) {
        const a = sorted[i];
        const b = sorted[i + 1];
        const aMax = a.maxAmount ?? Number.MAX_SAFE_INTEGER;
        if (aMax >= (b.minAmount || 0) && (a.priority || 0) === (b.priority || 0)) {
          console.log(
            `  ⚠ ${type}: "${a.name}" and "${b.name}" overlap between ` +
            `${(b.minAmount || 0).toLocaleString('en-IN')} and ${aMax.toLocaleString('en-IN')} ` +
            'at the same priority — which one wins is arbitrary. Adjust the bands or the priority.'
          );
        }
      }
    }
  }

  /* ------------------------------ What now --------------------------------- */

  console.log('\n' + '-'.repeat(72));
  console.log('Sales access now comes from the roles you already had:');
  console.log('  SALES               sales.read/create/update/cancel  → raises quotations and orders');
  console.log('  MANAGEMENT          sales.approve                    → approves them');
  console.log('  ACCOUNTS            accounts.* + sales.read          → proformas and advances');
  console.log('  PRODUCTION_PLANNER  production.update                → works the handoff board');
  console.log('  STORE               inventory.update                 → stock-covered handoff lines');
  console.log('  ADMIN               *                                → everything');
  console.log('\nNothing to re-run after `npm run seed` any more.');
  console.log('If policies were removed, run: node src/seed/salesV2Seed.js');
  console.log('Then confirm with:            node src/seed/inspectPolicies.js 250000');
  console.log('-'.repeat(72) + '\n');
}

export default cleanup;

if (process.argv[1]?.endsWith('cleanupSalesRoles.js')) {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/factory-erp';
  await mongoose.connect(uri);
  await import('../models/index.js').catch(() => {});
  await cleanup({ dryRun: process.argv.includes('--dry-run') });
  await mongoose.disconnect();
}
