#!/bin/sh
# Replace the legacy dual-database cron job after cutover. Uses libpq PG* credentials.
set -eu
umask 077
: "${BACKUP_ROOT:?Set the private backup directory}"
: "${CONFIG_FILE:?Set the application config.json path}"
: "${PGDATABASE:?Set the merged database name}"

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$BACKUP_ROOT"
backup_dir=$(mktemp -d "$BACKUP_ROOT/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
# Leave incomplete backups clearly marked if any step fails.
printf '%s\n' 'Backup is incomplete until COMPLETE exists.' > "$backup_dir/INCOMPLETE"
cp "$CONFIG_FILE" "$backup_dir/config.json"
DUMP_DIR="$backup_dir" sh "$script_dir/../../docker/images/backup-db/backup.sh"
(
    cd "$backup_dir"
    sha256sum database.dump config.json > SHA256SUMS
)
printf '%s\n' 'Backup and checksums complete.' > "$backup_dir/INCOMPLETE"
mv "$backup_dir/INCOMPLETE" "$backup_dir/COMPLETE"
printf '%s\n' "$backup_dir"
