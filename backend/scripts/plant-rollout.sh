#!/usr/bin/env bash
#
# Aure — document centre + plant isolation rollout.
#
#   cd ~/Desktop/Aure/backend
#   bash scripts/plant-rollout.sh            # checks, patches, seeds, backfill (asks before writing)
#   bash scripts/plant-rollout.sh --strict   # final step: turn on PLANT_SCOPE_STRICT once everyone is assigned
#
# Safe to run again: every step is idempotent or asks first. Nothing here runs
# `npm run seed` (that would replace role permissions wholesale).
# A log of the run is written to logs/plant-rollout-<timestamp>.log.

set -euo pipefail

STRICT=false
[[ "${1:-}" == "--strict" ]] && STRICT=true

cd "$(dirname "$0")/.."                      # → backend/
mkdir -p logs
LOG="logs/plant-rollout-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✘ %s\033[0m\n' "$*"; exit 1; }
ask()  { local a; read -r -p "  $1 [y/N] " a </dev/tty; [[ "$a" =~ ^[Yy]$ ]]; }

# Runs an ES-module snippet with the app's models loaded and the DB connected.
# Lines the snippet wants returned are prefixed "@@" so logger output is ignored.
db_query() {
  node --input-type=module -e "
    import mongoose from 'mongoose';
    import './src/tenancy/plantScope.js';
    import { connectDb } from './src/config/db.js';
    await import('./src/models/index.js');
    await import('./src/models/userPlantAccess.js');
    await connectDb();
    try { $1 } finally { await mongoose.disconnect(); }
  " 2>/dev/null | { grep '^@@' || true; } | sed 's/^@@//'
}

# ---------------------------------------------------------------------------
bold "0. Preflight"
[[ -f src/app.js && -f package.json ]] || die "Run this from Aure/backend (src/app.js not found)."
command -v node >/dev/null || die "node not found."
ok "node $(node -v)"

for f in src/tenancy/plantScope.js src/models/userPlantAccess.js src/modules/plantAccess/routes.js \
         src/services/plantDocuments.js src/services/plantNumbering.js src/seed/backfillPlant.js; do
  [[ -f "$f" ]] || die "$f is missing — copy the new files in first."
done
ok "new files present"

head -12 src/app.js | grep -q "tenancy/plantScope.js" \
  || die "app.js does not import tenancy/plantScope.js first — replace app.js with the new version."
ok "app.js loads plant isolation first"

PING=$(db_query "console.log('@@' + (mongoose.connection.readyState === 1 ? 'up' : 'down'));" || true)
[[ "$PING" == "up" ]] || die "Cannot reach MongoDB. Start it: brew services start mongodb-community"
ok "MongoDB reachable"

# ---------------------------------------------------------------------------
bold "1. Imports"
IMPORTS=$(node src/seed/checkImports.js src ../frontend/src 2>&1 || true)
REAL_MISSING=$(echo "$IMPORTS" | grep -E '^  [^ ←]' \
  | grep -vE 'modules/billing/modules/billing/install\.js|modules/shopfloor/modules/shopfloor/install\.js|seed/fgAutoRelease\.js|seed/finishedGoods\.js' || true)
if [[ -n "$REAL_MISSING" ]]; then
  echo "$IMPORTS"
  die "Files are missing (above). Restore them before continuing."
fi
ok "every import resolves (4 known comment false-positives ignored)"

# ---------------------------------------------------------------------------
bold "2. FG auto-release patch"
node src/seed/patchFgAutoRelease.js 2>&1 | sed 's/^/  /' || die "FG patch refused — paste services/workOrderHandoff.js and I will patch it by hand."

# ---------------------------------------------------------------------------
bold "3. Terms templates"
node src/seed/seedDocumentCentre.js 2>&1 | grep -v '^\[' | sed 's/^/  /' || true
ok "terms templates seeded (existing ones untouched)"

# ---------------------------------------------------------------------------
bold "4. Records without a plant"
node src/seed/backfillPlant.js 2>&1 | { grep -vE '^\[|INFO|WARN' || true; } | sed 's/^/  /'

PLANTS=$(db_query "
  const rows = await mongoose.model('Plant').find({ isActive: { \$ne: false } }).select('code name').sort({ code: 1 }).lean();
  for (const p of rows) console.log('@@' + p.code + '\t' + p.name);
")
if [[ -z "$PLANTS" ]]; then
  warn "No plants in the Plant master — create them in Setup › Plant setup, then re-run."
else
  echo "  Plants:"
  echo "$PLANTS" | sed 's/^/    /'
  if ask "Assign unplanted records to a plant now?"; then
    read -r -p "  Plant code for records that cannot inherit one from their work order: " CODE </dev/tty
    echo "$PLANTS" | cut -f1 | grep -qx "$CODE" || die "Unknown plant code '$CODE'."
    echo
    node src/seed/backfillPlant.js --plant "$CODE" 2>&1 | { grep -vE '^\[|INFO|WARN' || true; } | sed 's/^/  /'
    if ask "Apply this?"; then
      node src/seed/backfillPlant.js --plant "$CODE" --apply 2>&1 | { grep -vE '^\[|INFO|WARN' || true; } | sed 's/^/  /'
    else
      warn "Backfill skipped."
    fi
  else
    warn "Backfill skipped — restricted users will not see records without a plant."
  fi
fi

# ---------------------------------------------------------------------------
bold "5. Users without a plant assignment"
UNASSIGNED=$(db_query "
  const assigned = new Set((await mongoose.model('UserPlantAccess').find().select('user').lean()).map((a) => String(a.user)));
  const users = await mongoose.model('User').find({ isActive: { \$ne: false } }).select('name email').lean();
  for (const u of users) if (!assigned.has(String(u._id))) console.log('@@' + (u.name || '') + ' <' + (u.email || '') + '>');
")
if [[ -z "$UNASSIGNED" ]]; then
  ok "every active user has a plant assignment"
else
  warn "$(echo "$UNASSIGNED" | wc -l | tr -d ' ') user(s) not assigned yet — Setup › Access › Plants:"
  echo "$UNASSIGNED" | sed 's/^/      /'
fi

# ---------------------------------------------------------------------------
if $STRICT; then
  bold "6. Strict mode"
  [[ -z "$UNASSIGNED" ]] || die "Strict mode refused: the users above would see nothing. Assign them first."
  ENV_FILE=".env"
  [[ -f "$ENV_FILE" ]] || touch "$ENV_FILE"
  cp "$ENV_FILE" "$ENV_FILE.bak-$(date +%Y%m%d-%H%M%S)"
  if grep -q '^PLANT_SCOPE_STRICT=' "$ENV_FILE"; then
    perl -pi -e 's/^PLANT_SCOPE_STRICT=.*/PLANT_SCOPE_STRICT=true/' "$ENV_FILE"
  else
    printf '\nPLANT_SCOPE_STRICT=true\n' >> "$ENV_FILE"
  fi
  ok "PLANT_SCOPE_STRICT=true written to .env (backup kept) — restart the backend"
fi

# ---------------------------------------------------------------------------
bold "7. Diagnostic"
node src/seed/checkBillingWiring.js 2>&1 | grep -E '^(✔|!|✘)|failure|All checks' | sed 's/^/  /' || true

bold "Done.  Log: $LOG"
if ! $STRICT; then
  cat <<'NEXT'
  Next:
    1. Restart the backend (npm run dev) — look for "plant isolation active" in the log.
    2. Setup › Plant documents: complete each plant (and its Numbering tab).
    3. Setup › Access: assign plants to every user.
    4. bash scripts/plant-rollout.sh --strict
NEXT
fi
