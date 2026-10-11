import mongoose from 'mongoose';
import { describeSchema } from './schemaSafe.js';

/**
 * Prints what the sales module is actually working with.
 *
 * Every integration problem so far has come from a schema this module had to guess at. This
 * dumps the four that matter — Role, Permission, NumberSeries, ApprovalPolicy — plus a real
 * admin role document, so the mapping can be read rather than inferred.
 *
 *   node src/seed/inspectSchemas.js
 */

const INTERESTING = ['Role', 'Permission', 'User', 'NumberSeries', 'ApprovalPolicy', 'ApprovalRequest', 'AuditLog', 'CompanyProfile'];

function typeOf(value) {
  if (value === null || value === undefined) return 'empty';
  if (Array.isArray(value)) {
    if (!value.length) return 'empty array';
    return `array of ${typeOf(value[0])} (${value.length})`;
  }
  if (value instanceof mongoose.Types.ObjectId) return 'ObjectId';
  if (typeof value === 'object') return `object{${Object.keys(value).slice(0, 4).join(',')}}`;
  return typeof value;
}

export async function inspect() {
  console.log('\n' + '='.repeat(76));
  console.log('REGISTERED MODELS');
  console.log('='.repeat(76));
  console.log(Object.keys(mongoose.models).sort().join(', '));

  console.log('\n' + '='.repeat(76));
  console.log('SCHEMAS THE SALES MODULE DEPENDS ON');
  console.log('='.repeat(76));
  for (const name of INTERESTING) {
    const Model = mongoose.models[name];
    console.log(Model ? `\n${describeSchema(Model)}` : `\n${name}: NOT REGISTERED`);
  }

  const Role = mongoose.models.Role;
  if (Role) {
    console.log('\n' + '='.repeat(76));
    console.log('ROLE DOCUMENTS');
    console.log('='.repeat(76));
    const roles = await Role.find({}).lean();
    for (const role of roles) {
      const perms = role.permissions || role.perms || role.permissionKeys || role.grants || [];
      console.log(
        `\n  ${role.name || role.code || role._id}` +
        `\n    code           : ${role.code ?? '(none)'}` +
        `\n    scope          : ${role.scope ?? '(none)'}` +
        `\n    permissions    : ${typeOf(perms)}` +
        `\n    first 5 entries: ${JSON.stringify(perms.slice(0, 5))}` +
        `\n    sales.* count  : ${perms.filter((p) => String(p?.key || p).startsWith('sales.')).length}`
      );
    }
  }

  const User = mongoose.models.User;
  if (User) {
    console.log('\n' + '='.repeat(76));
    console.log('SAMPLE USER — what authenticate() has to work with');
    console.log('='.repeat(76));
    const user = await User.findOne({}).lean();
    if (user) {
      console.log(
        `\n  ${user.email || user.name || user._id}` +
        `\n    role field  : ${typeOf(user.role)}` +
        `\n    permissions : ${typeOf(user.permissions)}` +
        `\n    admin flags : ${JSON.stringify({
          isAdmin: user.isAdmin, isSuperAdmin: user.isSuperAdmin, roleCode: user.roleCode
        })}`
      );
    }
  }

  const Series = mongoose.models.NumberSeries;
  if (Series) {
    console.log('\n' + '='.repeat(76));
    console.log('NUMBER SERIES — sales rows should appear here');
    console.log('='.repeat(76));
    const rows = await Series.find({}).lean();
    for (const row of rows.slice(0, 20)) {
      console.log(`  ${JSON.stringify(row).slice(0, 160)}`);
    }
    console.log(`  (${rows.length} total)`);
  }

  console.log('\n' + '='.repeat(76));
  console.log('Paste this output back and the mapping can be written exactly.');
  console.log('='.repeat(76) + '\n');
}

export default inspect;

if (process.argv[1]?.endsWith('inspectSchemas.js')) {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/factory-erp';
  await mongoose.connect(uri);
  await import('../models/index.js').catch(() => console.warn('[inspect] models/index.js not found.'));
  await import('../models/salesCrm.js');
  (await import('../models/salesUpgrade.js')).default();
  await inspect();
  await mongoose.disconnect();
}
