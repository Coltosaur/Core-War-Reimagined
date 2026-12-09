#!/usr/bin/env bash
#
# Nightly Postgres backup (#75). Runs on the droplet from cron:
#
#     17 3 * * * ~/corewar/backup.sh >>~/corewar/backups/backup.log 2>&1
#
# Dumps the database through the running postgres container (pg_dump
# custom format, so a restore can pick tables), checks the dump lists
# every core table, and only then gives it its final name. Optional
# off-site copy with rclone, then deletes local dumps older than
# BACKUP_KEEP_DAYS. Exits non-zero on any failure, leaving no partial
# file under a .dump name.
#
# Environment (all optional):
#   BACKUP_DIR            where dumps go (default ~/corewar/backups)
#   BACKUP_KEEP_DAYS      local retention in days (default 14)
#   BACKUP_RCLONE_REMOTE  e.g. b2:corewar-backups; copy each dump there
#   COMPOSE               compose command (default ./compose.sh, which
#                         loads the stack's own config; tests override it)
#
# The database credentials come from the postgres container's own
# environment, so this script never reads a secrets file.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

read -r -a compose <<<"${COMPOSE:-./compose.sh}"
backup_dir="${BACKUP_DIR:-$PWD/backups}"
keep_days="${BACKUP_KEEP_DAYS:-14}"
# Tables a usable dump must contain. Keep in step with backend/migrations.
required_tables=(users warriors matches match_participants _sqlx_migrations)

if ! [[ "$keep_days" =~ ^[0-9]+$ ]] || ((keep_days < 1)); then
    echo "ERROR: BACKUP_KEEP_DAYS must be a whole number of days >= 1" >&2
    exit 2
fi

umask 077
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"

# One run at a time: a slow dump must not overlap the next night's.
exec 9>"$backup_dir/.lock"
if ! flock -n 9; then
    echo "ERROR: another backup is running" >&2
    exit 1
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$backup_dir/corewar-$stamp.dump"
tmp="$out.partial"
trap 'rm -f -- "$tmp"' EXIT

echo "==> $(date -u +%FT%TZ) dumping to $out"
# shellcheck disable=SC2016 # expanded inside the container, on purpose
"${compose[@]}" exec -T postgres \
    sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' \
    >"$tmp" </dev/null

if [[ ! -s "$tmp" ]]; then
    echo "ERROR: pg_dump wrote nothing" >&2
    exit 1
fi

# The archive's table of contents must list every core table's data.
toc="$("${compose[@]}" exec -T postgres pg_restore --list <"$tmp")"
for table in "${required_tables[@]}"; do
    if ! grep -q " TABLE DATA public $table " <<<"$toc"; then
        echo "ERROR: dump has no data section for table '$table'" >&2
        exit 1
    fi
done

mv -- "$tmp" "$out"
echo "==> ok: $(du -h -- "$out" | cut -f1) ($out)"

if [[ -n "${BACKUP_RCLONE_REMOTE:-}" ]]; then
    echo "==> copying to $BACKUP_RCLONE_REMOTE"
    rclone copy --no-traverse -- "$out" "$BACKUP_RCLONE_REMOTE"
fi

# Local retention. Only our own file names; never anything else there.
find "$backup_dir" -maxdepth 1 -type f -name 'corewar-*.dump' -mtime +"$keep_days" -print -delete
find "$backup_dir" -maxdepth 1 -type f -name 'corewar-*.dump.partial' -mmin +60 -print -delete
echo "==> done"
