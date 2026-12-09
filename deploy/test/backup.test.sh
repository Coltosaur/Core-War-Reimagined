#!/usr/bin/env bash
#
# Tests deploy/backup.sh and deploy/restore-check.sh (#75) against a real,
# throwaway postgres container. Needs Docker:
#
#     bash deploy/test/backup.test.sh
#
# A stub stands in for compose.sh: `exec -T postgres <cmd>` becomes
# `docker exec -i <scratch container> <cmd>`, so backup.sh runs exactly as
# it does on the droplet, credentials from the container's environment.

set -euo pipefail

DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
PG="corewar-backup-test-$$"
cleanup() {
    docker rm -f "$PG" >/dev/null 2>&1 || true
    rm -rf -- "${WORK:?}"
}
trap cleanup EXIT

pass=0
fail=0
ok() {
    echo "  ok: $1"
    pass=$((pass + 1))
}
bad() {
    echo "  FAIL: $1" >&2
    fail=$((fail + 1))
}

docker run -d --rm --name "$PG" \
    -e POSTGRES_USER=corewar -e POSTGRES_PASSWORD=corewar -e POSTGRES_DB=corewar \
    postgres:16-alpine >/dev/null

sql() { docker exec -i "$PG" psql -v ON_ERROR_STOP=1 -q -U corewar -d corewar "$@"; }
for _ in $(seq 1 60); do
    if sql -c 'SELECT 1' >/dev/null 2>&1; then break; fi
    sleep 1
done

sql <<'SQL'
CREATE TABLE _sqlx_migrations (version BIGINT PRIMARY KEY);
INSERT INTO _sqlx_migrations VALUES (20261209000001);
CREATE TABLE users (id INT PRIMARY KEY, username TEXT);
INSERT INTO users VALUES (1, 'alice'), (2, 'bob');
CREATE TABLE warriors (id INT PRIMARY KEY);
CREATE TABLE matches (id INT PRIMARY KEY);
CREATE TABLE match_participants (match_id INT, seat INT);
SQL

stub="$WORK/compose-stub"
cat >"$stub" <<STUB
#!/usr/bin/env bash
set -euo pipefail
[[ "\${STUB_FAIL:-}" == 1 ]] && { echo "stub: compose down" >&2; exit 1; }
[[ "\$1 \$2 \$3" == "exec -T postgres" ]] || { echo "stub: unexpected \$*" >&2; exit 1; }
shift 3
exec docker exec -i "$PG" "\$@"
STUB
chmod +x "$stub"

dir="$WORK/backups"
run_backup() { COMPOSE="$stub" BACKUP_DIR="$dir" "$DEPLOY/backup.sh"; }
dumps() { find "$dir" -maxdepth 1 -name 'corewar-*.dump' | wc -l; }
partials() { find "$dir" -maxdepth 1 -name '*.partial' | wc -l; }

echo "backup + restore"
if run_backup >"$WORK/log" 2>&1; then ok "backup succeeds"; else bad "backup failed: $(cat "$WORK/log")"; fi
if [[ "$(dumps)" == 1 && "$(partials)" == 0 ]]; then ok "one dump, no partial"; else bad "dumps=$(dumps) partials=$(partials)"; fi
if [[ "$(stat -c %a "$dir")" == 700 ]]; then ok "backup dir is private"; else bad "dir mode $(stat -c %a "$dir")"; fi
dump="$(find "$dir" -maxdepth 1 -name 'corewar-*.dump')"
if "$DEPLOY/restore-check.sh" "$dump" >"$WORK/restore" 2>&1 &&
    grep -Eq 'users +2 rows' "$WORK/restore" &&
    grep -q 'newest migration: 20261209000001' "$WORK/restore"; then
    ok "restore-check restores it"
else
    bad "restore-check: $(cat "$WORK/restore")"
fi

echo "retention"
touch -d '20 days ago' "$dir/corewar-20000101T000000Z.dump" "$dir/notes.txt"
touch -d '3 days ago' "$dir/corewar-20000102T000000Z.dump"
sleep 1 # distinct timestamp for the new dump
if BACKUP_KEEP_DAYS=14 run_backup >"$WORK/log" 2>&1 &&
    [[ ! -e "$dir/corewar-20000101T000000Z.dump" ]] &&
    [[ -e "$dir/corewar-20000102T000000Z.dump" && -e "$dir/notes.txt" ]] &&
    [[ "$(dumps)" == 3 ]]; then
    ok "old dumps go, recent dumps and other files stay"
else
    bad "retention: $(ls -la "$dir")"
fi

echo "failures leave no dump"
before="$(dumps)"
sql -c 'DROP TABLE match_participants'
if run_backup >"$WORK/log" 2>&1; then bad "backup passed without match_participants"; else ok "missing table fails"; fi
grep -q "match_participants" "$WORK/log" && ok "error names the table" || bad "log: $(cat "$WORK/log")"
if STUB_FAIL=1 run_backup >"$WORK/log" 2>&1; then bad "backup passed with compose down"; else ok "compose failure fails"; fi
if [[ "$(dumps)" == "$before" && "$(partials)" == 0 ]]; then ok "no dump or partial left"; else bad "dumps=$(dumps) partials=$(partials)"; fi
if BACKUP_KEEP_DAYS=0 run_backup >/dev/null 2>&1; then bad "keep 0 accepted"; else ok "bad retention rejected"; fi

echo "garbage" >"$WORK/garbage.dump"
if "$DEPLOY/restore-check.sh" "$WORK/garbage.dump" >/dev/null 2>&1; then bad "garbage restored"; else ok "restore-check rejects garbage"; fi

echo
echo "$pass passed, $fail failed"
((fail == 0))
