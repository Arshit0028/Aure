#!/usr/bin/env bash
#
# Copy the factory database to MongoDB Atlas — once, at cutover (see DEPLOYMENT.md).
#
#   cd backend
#   export SOURCE_URI='mongodb://127.0.0.1:27017'
#   export TARGET_URI='mongodb+srv://erp_app:<password>@<cluster>.mongodb.net'
#   bash scripts/migrate-to-atlas.sh
#
# Rehearsal (the plant keeps working on the old server; the copy is for trying the hosted app):
#   TARGET_DB=factory_erp_rehearsal bash scripts/migrate-to-atlas.sh
#
# Needs mongodump / mongorestore (macOS: brew install mongodb-database-tools).
#
# Safe by construction:
#   - the source is only read;
#   - the target database must be empty, or nothing is copied (no --drop: nothing
#     is overwritten, nothing is duplicated);
#   - the archive it restores from is kept in backups/ as the cutover snapshot;
#   - every collection's count is compared afterwards; any difference is an error.

set -euo pipefail

DB="${DB_NAME:-factory_erp}"
TDB="${TARGET_DB:-$DB}"
SRC="${SOURCE_URI:-mongodb://127.0.0.1:27017}"
DST="${TARGET_URI:?Set TARGET_URI to the Atlas connection string (mongodb+srv://…), without a database name}"

cd "$(dirname "$0")/.."                       # → backend/
command -v mongodump >/dev/null && command -v mongorestore >/dev/null \
  || { echo "✘ mongodump / mongorestore not found (brew install mongodb-database-tools)"; exit 1; }

echo "1/4  Target must be empty"
node scripts/compare-db-counts.mjs --check-empty "$DST" "$TDB"

mkdir -p backups
FILE="backups/$DB-snapshot-$(date +%Y%m%d-%H%M%S).archive.gz"
echo "2/4  Snapshot of $DB → $FILE"
# The database goes in the URI path (older tools refuse --db together with --uri); a URI with
# credentials keeps authenticating against admin.
SRC_DB=$(node -e '
  const [u, db] = process.argv.slice(1);
  const m = u.match(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?(?:\?(.*))?$/);
  if (!m) { console.error("SOURCE_URI is not a mongodb:// URI"); process.exit(1); }
  const q = new URLSearchParams(m[2] || "");
  if (m[1].includes("@") && !q.has("authSource")) q.set("authSource", "admin");
  console.log(`${m[1]}/${db}${[...q].length ? `?${q}` : ""}`);
' "$SRC" "$DB")
mongodump --uri="$SRC_DB" --gzip --archive="$FILE"

echo "3/4  Restore into Atlas as $TDB (indexes included)"
mongorestore --uri="$DST" --gzip --archive="$FILE" --nsInclude="$DB.*" --nsFrom="$DB.*" --nsTo="$TDB.*" --stopOnError

echo "4/4  Count check, collection by collection"
node scripts/compare-db-counts.mjs "$SRC" "$DST" "$DB" "$TDB"

echo
echo "Done. Keep $FILE until the plant has run a full week on Atlas."
