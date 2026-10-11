import mongoose from 'mongoose';

/**
 * Rewrites every role from ROLE_TEMPLATES.
 *
 * Three roles in this database — ADMIN among them — hold nothing but permission keys an
 * earlier version of the sales module invented, and none of the native ones. An
 * administrator with no `*` cannot do anything anywhere in the application, so this has to
 * be repaired before the sales cleanup can safely strip those keys.
 *
 * This does the same thing to Role that the application's own seed does, and nothing else:
 * no users, no items, no stock, no approval policies. It is the smallest change that fixes
 * the problem, which is what you want when the thing being repaired is access control.
 *
 *   node src/seed/restoreRoles.js --dry-run
 *   node src/seed/restoreRoles.js
 */

const titleCase = (code) => code
  .replace(/_/g, ' ')
  .toLowerCase()
  .replace(/\b\w/g, (c) => c.toUpperCase());

export async function restoreRoles({ dryRun = false } = {}) {
  const { ROLE_TEMPLATES } = await import('../utils/permissions.js');
  const Role = mongoose.model('Role');

  console.log(dryRun ? '\nDRY RUN — nothing will be written\n' : '\nRestoring roles from ROLE_TEMPLATES\n');
  console.log('ROLE                    BEFORE  AFTER  CHANGE');

  for (const [code, permissions] of Object.entries(ROLE_TEMPLATES)) {
    const existing = await Role.findOne({ code }).lean();
    const before = existing?.permissions?.length ?? 0;
    const after = permissions.length;

    const note = !existing ? 'created'
      : before === after && (existing.permissions || []).every((p) => permissions.includes(p)) ? 'unchanged'
        : 'rewritten';

    console.log(
      `${code.padEnd(24)}${String(before).padStart(6)}${String(after).padStart(7)}  ${note}` +
      `${permissions.includes('*') ? '  (full access)' : ''}`
    );

    if (dryRun) continue;

    await Role.findOneAndUpdate(
      { code },
      {
        code,
        name: existing?.name || titleCase(code),
        permissions,
        isSystem: true
      },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }

  /* Anything not in the templates is left alone — it may be a role someone made by hand. */
  const templateCodes = new Set(Object.keys(ROLE_TEMPLATES));
  const others = await Role.find({ code: { $nin: [...templateCodes] } }).select('code permissions').lean();

  if (others.length) {
    console.log('\nNot in ROLE_TEMPLATES, left untouched:');
    for (const r of others) {
      const orphans = (r.permissions || []).filter((p) => p.split('.').length >= 3).length;
      console.log(`  ${String(r.code).padEnd(22)} ${r.permissions?.length || 0} permission(s)` +
        `${orphans ? `, ${orphans} of them dead sales keys` : ''}`);
    }
  }

  /* ----------------------- Do users still point at a role? ------------------- */

  /*
   * Recreating a deleted role gives it a new _id. Any user still holding the old reference
   * is left pointing at nothing, which reads as "no permissions" rather than as an error —
   * the account signs in and then silently cannot do anything. Worth knowing about before
   * someone reports it as a bug in the sales module.
   */
  const User = mongoose.models.User;
  if (User) {
    const users = await User.find({}).select('name email roles').lean();
    const liveIds = new Set((await Role.find({}).select('_id').lean()).map((r) => String(r._id)));

    const orphaned = users.filter((u) => {
      const refs = (u.roles || []).map(String);
      return refs.length === 0 || refs.every((id) => !liveIds.has(id));
    });

    if (orphaned.length) {
      console.log('\n' + '!'.repeat(72));
      console.log(`${orphaned.length} user(s) hold no role that still exists:`);
      for (const u of orphaned) console.log(`  ${u.email || u.name}`);
      console.log('');
      console.log('They will sign in and be able to do nothing at all. Relink them with');
      console.log('your own seed, which sets each user\'s roles by code:');
      console.log('');
      console.log('    npm run seed');
      console.log('');
      console.log('or reassign them in the users screen.');
      console.log('!'.repeat(72));
    } else {
      console.log('\nEvery user still points at a role that exists.');
    }
  }

  console.log('\nNext: node src/seed/cleanupSalesRoles.js --dry-run');
  console.log('It should no longer report any role dropping to zero.\n');
}

export default restoreRoles;

if (process.argv[1]?.endsWith('restoreRoles.js')) {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/factory-erp';
  await mongoose.connect(uri);
  await import('../models/index.js').catch(() => {});
  await restoreRoles({ dryRun: process.argv.includes('--dry-run') });
  await mongoose.disconnect();
}
