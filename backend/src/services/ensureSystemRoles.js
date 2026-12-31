import { Role } from '../models/index.js';
import { ROLE_META, ROLE_TEMPLATES } from '../utils/permissions.js';

const NATIONAL_PROJECT_ROLE_CODES = [
  'PROJECT_SUPERVISOR',
  'PROJECT_MANAGER',
  'PROJECT_POINT_MANAGER',
  'PROJECT_APPROVER',
  'PROJECT_STORE',
  'PROJECT_ACCOUNTS',
  'PROJECT_VIEWER',
];

let ensuredOnce = null;

/**
 * Safely ensures newly added National Project hierarchy roles (especially PROJECT_SUPERVISOR)
 * exist in MongoDB and upgrades uncustomized PROJECT_MANAGER roles with projects.approve so
 * deployments work immediately without running a manual seed script.
 *
 * Skips automatic writes during isolated unit/CI tests unless `force: true` is passed.
 */
export async function ensureSystemRoles({ force = false } = {}) {
  if (!force && process.env.NODE_ENV === 'test') {
    return { created: [], updated: [], skipped: true };
  }
  const existing = await Role.find({ code: { $in: NATIONAL_PROJECT_ROLE_CODES } })
    .select('_id code permissions isSystem')
    .lean();
  const byCode = new Map(existing.map((r) => [r.code, r]));

  const created = [];
  const updated = [];

  for (const code of NATIONAL_PROJECT_ROLE_CODES) {
    const template = ROLE_TEMPLATES[code];
    if (!template) continue;
    const meta = ROLE_META[code] || {};
    const current = byCode.get(code);
    if (!current) {
      await Role.updateOne(
        { code },
        {
          $setOnInsert: {
            code,
            name: meta.label || code,
            description: meta.summary || '',
            permissions: [...template],
            isSystem: true,
            isActive: true,
          },
        },
        { upsert: true },
      );
      created.push(code);
    } else if (code === 'PROJECT_MANAGER' && current.isSystem !== false) {
      const perms = new Set(current.permissions || []);
      const missing = ['projects.create', 'projects.update', 'projects.approve', 'projects.import', 'inventory.read', 'purchase.read']
        .filter((k) => !perms.has(k));
      if (missing.length) {
        await Role.updateOne(
          { _id: current._id },
          { $addToSet: { permissions: { $each: missing } } },
        );
        updated.push(code);
      }
    }
  }

  return { created, updated, skipped: false };
}

export function ensureSystemRolesOnce() {
  if (!ensuredOnce) {
    ensuredOnce = ensureSystemRoles().catch((err) => {
      ensuredOnce = null;
      throw err;
    });
  }
  return ensuredOnce;
}
