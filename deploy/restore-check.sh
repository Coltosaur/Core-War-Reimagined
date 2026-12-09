#!/usr/bin/env bash
#
# Proves a backup restores (#75): loads a dump made by backup.sh into a
# throwaway postgres container, checks the core tables are there, prints
# row counts and the newest migration, then removes the container. Touches
# nothing else: safe to run on the droplet or a laptop.
#
#     ~/corewar/restore-check.sh ~/corewar/backups/corewar-<stamp>.dump
#
# A backup that has never been restored is a wish, not a backup: run this
# quarterly (deploy/README.md §13).

set -euo pipefail

if [[ $# -ne 1 || ! -f "$1" ]]; then
    echo "usage: $0 <dump file>" >&2
    exit 2
fi
dump="$1"
image="${RESTORE_CHECK_IMAGE:-postgres:16-alpine}"
name="corewar-restore-check-$$"
required_tables=(users warriors matches match_participants _sqlx_migrations)

docker run -d --rm --name "$name" \
    -e POSTGRES_USER=check -e POSTGRES_PASSWORD=check -e POSTGRES_DB=check \
    "$image" >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

psql_check() {
    docker exec -i "$name" psql -v ON_ERROR_STOP=1 -U check -d check -At "$@"
}

# The image restarts postgres once after init; wait for a real query.
for _ in $(seq 1 60); do
    if psql_check -c 'SELECT 1' >/dev/null 2>&1; then break; fi
    sleep 1
done
psql_check -c 'SELECT 1' >/dev/null

echo "==> restoring $dump into a scratch container"
docker exec -i "$name" pg_restore -U check -d check \
    --no-owner --no-acl --exit-on-error <"$dump"

status=0
for table in "${required_tables[@]}"; do
    if count="$(psql_check -c "SELECT count(*) FROM public.\"$table\"" 2>/dev/null)"; then
        printf '    %-20s %s rows\n' "$table" "$count"
    else
        echo "ERROR: table '$table' missing after restore" >&2
        status=1
    fi
done
if ((status == 0)); then
    echo "    newest migration: $(psql_check -c 'SELECT max(version) FROM _sqlx_migrations')"
    echo "==> restore OK"
fi
exit "$status"
