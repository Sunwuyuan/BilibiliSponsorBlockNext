#!/bin/sh
set -eu
umask 077

# PGHOST/PGUSER/PGPASSFILE are supplied by the deployment, never embedded here.
: "${PGDATABASE:?Set PGDATABASE to the merged application database}"
DUMP_DIR=${DUMP_DIR:-./dump}
mkdir -p "$DUMP_DIR"
trap 'rm -f "$DUMP_DIR/database.dump.tmp"' EXIT HUP INT TERM
pg_dump --format=custom --no-publications --no-subscriptions \
    --file="$DUMP_DIR/database.dump.tmp" "$PGDATABASE"
mv "$DUMP_DIR/database.dump.tmp" "$DUMP_DIR/database.dump"
# Back up only the new archive; old two-database files may still be in this directory.
# Local pg_dump backups do not require restic. Existing restic deployments opt in via their repository setting.
if [ -n "${RESTIC_REPOSITORY:-}${RESTIC_REPOSITORY_FILE:-}" ]; then
    restic backup "$DUMP_DIR/database.dump"
fi
