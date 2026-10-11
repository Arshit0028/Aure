/**
 * Schema-tolerant upsert helpers for the sales seed.
 *
 * The seed writes into four collections this module did not create — NumberSeries,
 * Permission, Role and ApprovalPolicy — and it cannot know what those schemas actually look
 * like in your repo. Mongoose in strict mode throws the moment a query names a path the
 * schema does not declare, which is what `StrictModeError: Path "key" is not in schema`
 * means: your NumberSeries identifies its series by some field other than `key`.
 *
 * Rather than guess, these helpers read the compiled schema and adapt to it. When they
 * cannot find a workable field they say so and skip, so one unfamiliar collection never
 * takes the whole seed down with it.
 */

/** Every top-level path the schema declares. */
export function schemaPaths(Model) {
  return new Set(Object.keys(Model?.schema?.paths || {}).map((p) => p.split('.')[0]));
}

/** The first candidate field the schema actually has, or null. */
export function pickField(Model, candidates) {
  const paths = schemaPaths(Model);
  return candidates.find((c) => paths.has(c)) || null;
}

/** Drops any property the schema will reject, so an upsert cannot throw on a stray field. */
export function sanitize(Model, obj) {
  const paths = schemaPaths(Model);
  return Object.fromEntries(Object.entries(obj).filter(([k]) => paths.has(k)));
}

/**
 * Upsert that never throws on schema mismatch.
 *
 * `match` and `payload` are both filtered against the schema first. Returns
 * 'created' | 'existed' | 'skipped'.
 */
export async function safeUpsert(Model, match, payload, label) {
  const cleanMatch = sanitize(Model, match);
  if (!Object.keys(cleanMatch).length) {
    console.warn(`[seed] ${label}: no usable match field on ${Model.modelName} — skipped.`);
    return 'skipped';
  }
  const cleanPayload = sanitize(Model, { ...payload, ...match });

  try {
    const result = await Model.updateOne(cleanMatch, { $setOnInsert: cleanPayload }, { upsert: true });
    return result.upsertedCount ? 'created' : 'existed';
  } catch (err) {
    console.warn(`[seed] ${label}: ${err.message}`);
    return 'skipped';
  }
}

/** Prints what a schema looks like — used when a mapping fails, so the fix is obvious. */
export function describeSchema(Model) {
  const paths = [...schemaPaths(Model)].filter((p) => p !== '__v');
  return `${Model.modelName}: ${paths.join(', ')}`;
}
