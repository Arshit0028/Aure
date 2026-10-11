#!/bin/bash
# Aure database backup — one compressed archive per run, 14 days kept.
#   bash scripts/backup-db.sh
# Nightly at 21:00 (crontab -e):
#   0 21 * * * /bin/bash $HOME/Desktop/Aure/backend/scripts/backup-db.sh >> $HOME/aure-backups/backup.log 2>&1
# Restore ONE collection from an archive (e.g. the stock ledger):
#   mongorestore --gzip --archive=<file> --nsInclude=factory_erp.stockledgerentries
set -euo pipefail
DB="${DB_NAME:-factory_erp}"
DEST="${BACKUP_DIR:-$HOME/aure-backups}"
URI="${MONGO_URI:-mongodb://127.0.0.1:27017}"
mkdir -p "$DEST"
STAMP=$(date +%Y%m%d-%H%M)
FILE="$DEST/$DB-$STAMP.archive.gz"
mongodump --uri="$URI" --db="$DB" --gzip --archive="$FILE" --quiet
find "$DEST" -name "$DB-*.archive.gz" -mtime +14 -delete
echo "$(date '+%F %T') backup ok: $FILE ($(du -h "$FILE" | cut -f1))"
