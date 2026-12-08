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
# and $NO_ALIAS_TAGS makes a tag's deploy lose the postgres network alias
# for good (so restart_stack fails before the health wait).

set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/remote-deploy.sh"
WORK="$(mktemp -d)"
trap 'rm -rf -- "${WORK:?}"' EXIT

pass=0
fail=0

# A fresh fake droplet: ~/corewar with the env file, stubs on PATH.
setup() {
    local home="$WORK/$1"
    mkdir -p "$home/corewar" "$home/bin"
    : >"$home/corewar/.env.production"
    : >"$home/calls"

    cat >"$home/corewar/compose.sh" <<'STUB'
#!/usr/bin/env bash
# Stub of deploy/compose.sh + docker compose.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
tag="${BACKEND_IMAGE_TAG:-$(cat .backend-image-tag)}"
echo "compose $* [tag=$tag]" >>"$STATE/calls"
case "$1" in
    config) printf '%s\n' postgres redis backend caddy ;;
    ps) [[ "${2:-}" == "-aq" ]] && echo "$3" ;;
    run)
        if [[ "$*" == *core-war-migrate* && -n "${MIGRATE_FAILS:-}" ]]; then
            echo "migration 0042 failed" >&2
            exit 1
        fi
        ;;
    up)
        # Anything that (re)starts the stack runs the resolved tag.
        if [[ "$*" != *postgres* && "$*" != *caddy* ]]; then
            echo "$tag" >"$STATE/running"
        fi
        ;;
esac
exit 0
STUB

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
    # Network aliases: the container id is the service name.
    running="$(cat "$STATE/running" 2>/dev/null || true)"
    if [[ "$4" == postgres && -n "$running" && " ${NO_ALIAS_TAGS:-} " == *" $running "* ]]; then
        echo ""
    else
        echo "$4"
    fi
fi
exit 0
STUB
    chmod +x "$home/corewar/compose.sh" "$home/bin/docker"
    echo "$home"
}

# deploy <home> <tag> [VAR=value ...]: runs the script, captures output
# and exit status in $out / $status.
deploy() {
    local home="$1" tag="$2"
    shift 2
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
running_of() { cat "$1/running"; }

# 1. A healthy deploy.
h=$(setup healthy)
echo old >"$h/corewar/.backend-image-tag"
echo old >"$h/running"
deploy "$h" new
check "healthy: exits 0" '[[ $status -eq 0 ]]'
check "healthy: tag file names the new tag" '[[ $(tag_of "$h") == new ]]'
check "healthy: new tag running" '[[ $(running_of "$h") == new ]]'
check "healthy: migrated before restarting" \
    '[[ $(grep -n core-war-migrate "$h/calls" | cut -d: -f1) -lt $(grep -n "up -d --remove-orphans" "$h/calls" | head -1 | cut -d: -f1) ]]'

# 2. The new image never gets healthy: roll back to the previous one.
h=$(setup rollback)
echo old >"$h/corewar/.backend-image-tag"
echo old >"$h/running"
deploy "$h" new BROKEN_TAGS=new
check "rollback: job still fails" '[[ $status -ne 0 ]]'
check "rollback: previous tag restored in the tag file" '[[ $(tag_of "$h") == old ]]'
check "rollback: previous tag running" '[[ $(running_of "$h") == old ]]'
check "rollback: says what is running" '[[ "$out" == *"Rolled back: old is running and healthy"* ]]'
check "rollback: restarted with the previous tag" 'grep -q "up -d --remove-orphans \[tag=old\]" "$h/calls"'

# 3. The stack can't be repaired (no alias), before any health wait: still
#    rolls back. Proves failures inside restart_stack aren't ignored.
h=$(setup alias)
echo old >"$h/corewar/.backend-image-tag"
echo old >"$h/running"
deploy "$h" new NO_ALIAS_TAGS=new
check "alias failure: job fails" '[[ $status -ne 0 ]]'
check "alias failure: tried the full repair first" 'grep -q "compose down \[tag=new\]" "$h/calls"'
check "alias failure: rolled back" '[[ $(running_of "$h") == old && $(tag_of "$h") == old ]]'

# 4. The previous image is broken too: fail loudly.
h=$(setup both-broken)
echo old >"$h/corewar/.backend-image-tag"
echo old >"$h/running"
deploy "$h" new BROKEN_TAGS="new old"
check "rollback fails: job fails" '[[ $status -ne 0 ]]'
check "rollback fails: says production is down" '[[ "$out" == *"the rollback to old failed"* && "$out" == *"Production is down"* ]]'

# 5. First deploy: nothing to roll back to.
h=$(setup first)
deploy "$h" new BROKEN_TAGS=new
check "first deploy: job fails" '[[ $status -ne 0 ]]'
check "first deploy: says there is no previous tag" '[[ "$out" == *"no previous tag"* ]]'
check "first deploy: no rollback attempted" '! grep -q "Rolling back" <<<"$out"'

# 6. Redeploying the tag that's already deployed: nothing older to go to.
h=$(setup same)
echo new >"$h/corewar/.backend-image-tag"
echo new >"$h/running"
deploy "$h" new BROKEN_TAGS=new
check "same tag: job fails" '[[ $status -ne 0 ]]'
check "same tag: no rollback attempted" '! grep -q "Rolling back" <<<"$out"'

# 7. A failed migration stops before anything changes.
h=$(setup migrate)
echo old >"$h/corewar/.backend-image-tag"
echo old >"$h/running"
deploy "$h" new MIGRATE_FAILS=1
check "migration fails: job fails" '[[ $status -ne 0 ]]'
check "migration fails: tag file untouched" '[[ $(tag_of "$h") == old ]]'
check "migration fails: old backend never restarted" '! grep -q "remove-orphans" "$h/calls" && [[ $(running_of "$h") == old ]]'

# 8. No tag given: refuses to run.
h=$(setup notag)
deploy "$h" ""
check "no tag: refuses" '[[ $status -ne 0 && "$out" == *"BACKEND_IMAGE_TAG must name"* ]]'

echo "remote-deploy: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
