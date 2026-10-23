import { User, Role } from "../../models/index.js";

/**
 * Who gets told.
 *
 * The hard part of internal notification is not sending the mail, it is deciding
 * who should receive it. Get that wrong in the generous direction and within a
 * fortnight everyone has a filter rule sending the lot to a folder they never
 * open — at which point the notification system is worse than none, because it
 * looks like people were told.
 *
 * So recipients are resolved from the permission that makes someone able to act
 * on the document, not from a distribution list somebody has to maintain. If a
 * requisition needs approving, the people who can approve requisitions are told.
 * When the permission is regranted, the mail follows automatically, and there is
 * no second copy of the org chart to drift out of date.
 *
 * Three groups, deliberately distinguished:
 *
 *   to    people expected to do something
 *   cc    people who asked for it or raised it — they need to know, not act
 *   bcc   never used for humans; reserved for an archive address
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Everyone holding a permission key, via role or a direct grant, minus anyone
 * it has been explicitly denied to.
 *
 * Denials win over grants — the same precedence the request-time permission
 * check uses. A user denied `purchase.approve` should not be emailed approval
 * requests they will be refused when they click through.
 */
export async function usersWithPermission(permission) {
  if (!permission) return [];

  /* Implied keys count too: costing.update is also held through design.update (utils/permissions.js › IMPLIED). */
  const { grantingKeys } = await import("../../utils/permissions.js");
  const keys = grantingKeys(permission);
  const roles = await Role.find({
    /* "purchase.*" grants purchase.approve as much as the literal key does. */
    $or: [{ permissions: { $in: keys } }, { permissions: "*" }, ...keys.map((k) => ({ permissions: `${String(k).split(".")[0]}.*` }))],
  })
    .select("_id")
    .lean();

  const users = await User.find({
    isActive: { $ne: false },
    deletedAt: null,
    $or: [
      { roles: { $in: roles.map((r) => r._id) } },
      { extraPermissions: { $in: keys } },
    ],
  })
    .select("name email roles extraPermissions deniedPermissions department")
    .lean();

  return users.filter((u) => !(u.deniedPermissions || []).includes(permission));
}

/** A single user by id, when the event knows exactly who to tell. */
async function userById(id) {
  if (!id) return null;
  return User.findById(id).select("name email isActive").lean();
}

/* A login with no work e-mail carries a reserved *.invalid address (hrOnboarding.js): never mailed. */
const addressOf = (u) =>
  u?.email && EMAIL_RE.test(u.email) && !/\.invalid$/i.test(u.email) ? u.email.toLowerCase() : null;

/**
 * Resolves a recipient spec into deduplicated address lists.
 *
 * `spec.to` and `spec.cc` accept permission keys, user ids, and literal
 * addresses interchangeably, because the call sites genuinely need all three:
 * "whoever can approve this", "the person who raised it", and "the shared
 * purchasing inbox from the env file".
 *
 * An address appearing in both lists is kept only in `to` — being asked to act
 * outranks being kept informed, and a duplicate delivery reads as a bug.
 */
export async function resolveRecipients(spec = {}) {
  const collect = async (entries) => {
    const out = new Map();
    for (const entry of [].concat(entries || []).filter(Boolean)) {
      if (typeof entry === "string" && EMAIL_RE.test(entry)) {
        out.set(entry.toLowerCase(), {
          email: entry.toLowerCase(),
          name: entry,
        });
        continue;
      }
      if (typeof entry === "string" && entry.includes(".")) {
        for (const u of await usersWithPermission(entry)) {
          const email = addressOf(u);
          if (email) out.set(email, { email, name: u.name, _id: u._id });
        }
        continue;
      }
      const u =
        typeof entry === "object" && entry.email
          ? entry
          : await userById(entry);
      const email = addressOf(u);
      if (email) out.set(email, { email, name: u.name, _id: u._id });
    }
    return out;
  };

  const to = await collect(spec.to);
  const cc = await collect(spec.cc);

  // Never mail someone their own action back to them as a task.
  if (spec.exclude) {
    const excluded = await collect(spec.exclude);
    for (const key of excluded.keys()) to.delete(key);
  }
  for (const key of to.keys()) cc.delete(key);

  const archive = process.env.NOTIFY_ARCHIVE_EMAIL;

  return {
    to: [...to.values()],
    cc: [...cc.values()],
    bcc:
      archive && EMAIL_RE.test(archive)
        ? [{ email: archive.toLowerCase(), name: "Archive" }]
        : [],
  };
}

export default { resolveRecipients, usersWithPermission };
