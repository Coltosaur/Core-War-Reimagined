#!/usr/bin/env bash
#
# Tests deploy/remote-deploy.sh (#187) against stub `docker` and
# `compose.sh` commands, in a throwaway HOME. No Docker needed:
#
#     bash deploy/test/remote-deploy.test.sh
#
# The stubs model just enough of the droplet: `compose.sh up` records which
# backend tag is "running" (the tag compose.sh resolves, as the real one
# does), and `docker inspect` reports that container healthy unless its tag
# is listed in $BROKEN_TAGS. $MIGRATE_FAILS makes `core-war-migrate` fail,
# $NO_ALIAS_TAGS makes a tag's deploy lose the postgres network alias for
# good (so restart_stack fails before the health wait), and
# $STALE_CONTAINER makes `ps -aq postgres` list a leftover container too.
#
# Config: each fake droplet starts with "old" compose file + Caddyfile, and
# every deploy stages "new" ones in .incoming/, as the workflow's rsync does.

set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/remote-deploy.sh"
WORK="$(mktemp -d)"
trap 'rm -rf -- "${WORK:?}"' EXIT

pass=0
fail=0

write_compose_stub() {
    cat >"$1" <<'STUB'
#!/usr/bin/env bash
# Stub of deploy/compose.sh + docker compose.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
tag="${BACKEND_IMAGE_TAG:-$(cat .backend-image-tag)}"
echo "compose $* [tag=$tag] [config=$(cat docker-compose.prod.yml)]" >>"$STATE/calls"
case "$1" in
    config) printf '%s\n' postgres redis backend caddy ;;
    ps)
        if [[ "${2:-}" == "-aq" ]]; then
            echo "$3"
            if [[ "$3" == postgres && -n "${STALE_CONTAINER:-}" ]]; then echo stale-postgres; fi
        fi
        ;;
    run)
        if [[ "$*" == *core-war-migrate* && -n "${MIGRATE_FAILS:-}" ]]; then
            echo "migration 0042 failed" >&2
            exit 1
        fi
        ;;
    up)
        # Anything that (re)starts the stack runs the resolved tag, with
        # the compose file currently in place.
        if [[ "$*" != *postgres* && "$*" != *caddy* ]]; then
            echo "$tag" >"$STATE/running"
            cp docker-compose.prod.yml "$STATE/running-config"
        fi
        ;;
esac
exit 0
STUB
    chmod +x "$1"
}

# A fresh fake droplet: ~/corewar with the env file and old config, stubs
# on PATH.
setup() {
    local home="$WORK/$1"
    mkdir -p "$home/corewar" "$home/bin"
    : >"$home/corewar/.env.production"
    : >"$home/calls"
    echo old-config >"$home/corewar/docker-compose.prod.yml"
    echo old-caddy >"$home/corewar/Caddyfile"
    write_compose_stub "$home/corewar/compose.sh"

    cat >"$home/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
echo "docker $*" >>"$STATE/calls"
if [[ "$1" == inspect && "$3" == *Health* ]]; then
    running="$(cat "$STATE/running" 2>/dev/null || true)"
    if [[ -z "$running" ]]; then echo starting
    elif [[ " ${BROKEN_TAGS:-} " == *" $running "* ]]; then echo unhealthy
    else echo healthy
    fi
elif [[ "$1" == inspect ]]; then
    # Network aliases, one line per container id; an id is its service
    # name. Like the real docker, an id with a newline in it is an error.
    running="$(cat "$STATE/running" 2>/dev/null || true)"
    for id in "${@:4}"; do
        if [[ "$id" == *$'\n'* ]]; then echo "no such object: $id" >&2; exit 1; fi
        if [[ "$id" == postgres && -n "$running" && " ${NO_ALIAS_TAGS:-} " == *" $running "* ]]; then
            echo ""
        elif [[ "$id" == stale-* ]]; then
            echo ""
        else
            echo "$id"
        fi
    done
fi
exit 0
STUB
    chmod +x "$home/bin/docker"
    echo "$home"
}

# deploy <home> <tag> [VAR=value ...]: stages new config in .incoming/
# (unless NO_INCOMING is among the vars), runs the script, and captures
# output and exit status in $out / $status.
deploy() {
    local home="$1" tag="$2"
    shift 2
    if [[ " $* " != *" NO_INCOMING=1 "* ]]; then
        mkdir -p "$home/corewar/.incoming"
        echo new-config >"$home/corewar/.incoming/docker-compose.prod.yml"
        echo new-caddy >"$home/corewar/.incoming/Caddyfile"
        write_compose_stub "$home/corewar/.incoming/compose.sh"
    fi
    set +e
    out="$(env HOME="$home" STATE="$home" PATH="$home/bin:$PATH" \
        DEPLOY_HEALTH_TIMEOUT=1 DEPLOY_POLL_SECONDS=0.2 \
        BACKEND_IMAGE_TAG="$tag" "$@" bash "$SCRIPT" 2>&1)"
    # Read by the conditions check() evals.
    # shellcheck disable=SC2034
    status=$?
    set -e
}

check() {
    local name="$1" cond="$2"
    if eval "$cond"; then
        pass=$((pass + 1))
    else
        fail=$((fail + 1))
        echo "FAIL: $name"
        echo "      expected: $cond"
        echo "----- output:"
        echo "$out" | sed 's/^/      /'
    fi
}

tag_of() { cat "$1/corewar/.backend-image-tag"; }
good_of() { cat "$1/corewar/.backend-image-tag.good" 2>/dev/null || true; }
running_of() { cat "$1/running"; }
config_of() { cat "$1/corewar/docker-compose.prod.yml"; }
caddy_of() { cat "$1/corewar/Caddyfile"; }
# Line number of the first call matching a pattern, or nothing.
first_call() { grep -n -- "$2" "$1/calls" | head -1 | cut -d: -f1; }

# A droplet whose last deploy was "old", healthy.
deployed_old() {
    local h
    h=$(setup "$1")
    echo old >"$h/corewar/.backend-image-tag"
    echo old >"$h/corewar/.backend-image-tag.good"
    echo old >"$h/running"
    echo "$h"
}

# 1. A healthy deploy.
h=$(deployed_old healthy)
deploy "$h" new
check "healthy: exits 0" '[[ $status -eq 0 ]]'
check "healthy: tag file names the new tag" '[[ $(tag_of "$h") == new ]]'
check "healthy: recorded as the last good tag" '[[ $(good_of "$h") == new ]]'
check "healthy: new tag running" '[[ $(running_of "$h") == new ]]'
check "healthy: migrated, then restarted" \
    'm=$(first_call "$h" core-war-migrate); r=$(first_call "$h" "up -d --remove-orphans"); [[ -n $m && -n $r && $m -lt $r ]]'
check "healthy: new config installed before pulling" \
    '[[ $(config_of "$h") == new-config && $(caddy_of "$h") == new-caddy ]] && grep -q "compose pull backend .*config=new-config" "$h/calls"'
check "healthy: old config kept in .previous/" '[[ $(cat "$h/corewar/.previous/docker-compose.prod.yml") == old-config ]]'
check "healthy: .incoming/ consumed" '[[ ! -e "$h/corewar/.incoming" ]]'

# 2. The new image never gets healthy: roll back image AND config.
h=$(deployed_old rollback)
deploy "$h" new BROKEN_TAGS=new
check "rollback: job still fails" '[[ $status -ne 0 ]]'
check "rollback: previous tag restored in the tag file" '[[ $(tag_of "$h") == old ]]'
check "rollback: previous tag running" '[[ $(running_of "$h") == old ]]'
check "rollback: ... with the previous config" '[[ $(cat "$h/running-config") == old-config && $(config_of "$h") == old-config && $(caddy_of "$h") == old-caddy ]]'
check "rollback: last good tag unchanged" '[[ $(good_of "$h") == old ]]'
check "rollback: says what is running" '[[ "$out" == *"Rolled back: old is running and healthy"* ]]'
check "rollback: restarted with the previous tag" 'grep -q "up -d --remove-orphans \[tag=old\]" "$h/calls"'

# 3. The stack can't be repaired (no alias), before any health wait: still
#    rolls back. Proves failures inside restart_stack aren't ignored.
h=$(deployed_old alias)
deploy "$h" new NO_ALIAS_TAGS=new
check "alias failure: job fails" '[[ $status -ne 0 ]]'
check "alias failure: tried the full repair first" 'grep -q "compose down \[tag=new\]" "$h/calls"'
check "alias failure: rolled back" '[[ $(running_of "$h") == old && $(tag_of "$h") == old ]]'

# 4. The previous image is broken too: fail loudly.
h=$(deployed_old both-broken)
deploy "$h" new BROKEN_TAGS="new old"
check "rollback fails: job fails" '[[ $status -ne 0 ]]'
check "rollback fails: says production is down" '[[ "$out" == *"the rollback to old failed"* && "$out" == *"Production is down"* ]]'

# 5. First deploy: nothing to roll back to.
h=$(setup first)
deploy "$h" new BROKEN_TAGS=new
check "first deploy: job fails" '[[ $status -ne 0 ]]'
check "first deploy: says there is no previous tag" '[[ "$out" == *"no previous tag"* ]]'
check "first deploy: no rollback attempted" '! grep -q "Rolling back" <<<"$out"'
check "first deploy: not recorded as good" '[[ -z $(good_of "$h") ]]'

# 6. Redeploying the tag that's already deployed: nothing older to go to.
h=$(setup same)
echo new >"$h/corewar/.backend-image-tag"
echo new >"$h/corewar/.backend-image-tag.good"
echo new >"$h/running"
deploy "$h" new BROKEN_TAGS=new
check "same tag: job fails" '[[ $status -ne 0 ]]'
check "same tag: says it was already deployed" '[[ "$out" == *"already the deployed tag"* ]]'
check "same tag: no rollback attempted" '! grep -q "Rolling back" <<<"$out"'

# 7. A failed migration stops before anything changes, and puts the old
#    config back.
h=$(deployed_old migrate)
deploy "$h" new MIGRATE_FAILS=1
check "migration fails: job fails" '[[ $status -ne 0 ]]'
check "migration fails: tag file untouched" '[[ $(tag_of "$h") == old ]]'
check "migration fails: old backend never restarted" '! grep -q "remove-orphans" "$h/calls" && [[ $(running_of "$h") == old ]]'
check "migration fails: old config restored" '[[ $(config_of "$h") == old-config && $(caddy_of "$h") == old-caddy ]]'

# 8. No tag given: refuses to run.
h=$(setup notag)
deploy "$h" ""
check "no tag: refuses" '[[ $status -ne 0 && "$out" == *"BACKEND_IMAGE_TAG must name"* ]]'

# 9. A deploy that was cancelled mid-way left the tag file naming an image
#    that never got healthy ("bad"). The next failing deploy must roll back
#    to the last GOOD one, not to "bad".
h=$(deployed_old cancelled)
echo bad >"$h/corewar/.backend-image-tag"
echo bad >"$h/running"
deploy "$h" fix BROKEN_TAGS="fix bad"
check "after a cancelled deploy: rolls back to the last good tag" \
    '[[ "$out" == *"Rolling back to old"* && $(running_of "$h") == old && $(tag_of "$h") == old ]]'

# 10. Before .backend-image-tag.good existed: falls back to the tag file.
h=$(setup legacy)
echo old >"$h/corewar/.backend-image-tag"
echo old >"$h/running"
deploy "$h" new BROKEN_TAGS=new
check "no .good file yet: rolls back to the tag file's tag" '[[ $(running_of "$h") == old ]]'

# 11. A leftover container for postgres: each id is inspected on its own,
#     so the healthy one's alias is found and no repair runs.
h=$(deployed_old stale)
deploy "$h" new STALE_CONTAINER=1
check "stale container: healthy deploy" '[[ $status -eq 0 ]]'
check "stale container: no needless repair" '! grep -q -- "--force-recreate\$\|compose down" "$h/calls"'

# 12. A run without new config (manual re-run): keeps the current files,
#     and a rollback has no config to restore.
h=$(deployed_old noincoming)
deploy "$h" new NO_INCOMING=1 BROKEN_TAGS=new
check "no .incoming/: config untouched" '[[ $(config_of "$h") == old-config && "$out" == *"keeping the current files"* ]]'
check "no .incoming/: still rolls the image back" '[[ $(running_of "$h") == old ]]'

echo "remote-deploy: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
