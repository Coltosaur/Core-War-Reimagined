#!/usr/bin/env bash
#
# Rolls the backend out on the droplet. The `Deploy backend` workflow
# copies this to ~/corewar/remote-deploy.sh and runs it over ssh:
#
#     BACKEND_IMAGE_TAG=master-<sha> bash ~/corewar/remote-deploy.sh
#
# Steps: install the new config (compose file, Caddyfile, compose.sh) that
# the workflow put in ~/corewar/.incoming/, keeping the old copies in
# .previous/; pull the image; run migrations (#77); record the tag; restart
# the stack; repair dropped network aliases (#186); wait for the backend to
# be healthy. If anything after the migration fails, it rolls back (#187)
# to the last image that deployed healthy AND the config it ran with, and
# still exits non-zero, so a failed deploy is never reported as a success.
# A failed migration restores the config and stops, old backend serving.
#
# It lives in a file rather than inline in the workflow so it can be tested:
# deploy/test/remote-deploy.test.sh runs it against stub `docker` and
# `compose.sh` commands.
#
# Knobs (defaults are production's; the tests shorten them):
#   DEPLOY_HEALTH_TIMEOUT  seconds to wait for a healthy backend (60)
#   DEPLOY_POLL_SECONDS    seconds between health checks (3)

set -euo pipefail

: "${BACKEND_IMAGE_TAG:?BACKEND_IMAGE_TAG must name the image tag to deploy}"
HEALTH_TIMEOUT="${DEPLOY_HEALTH_TIMEOUT:-60}"
POLL_SECONDS="${DEPLOY_POLL_SECONDS:-3}"
BACKEND_CONTAINER=corewar-prod-backend-1

cd ~/corewar

if [[ ! -f .env.production ]]; then
    echo "ERROR: ~/corewar/.env.production not found. Run the manual" >&2
    echo "       bootstrap first (deploy/README.md section 7)." >&2
    exit 1
fi

NEW_TAG="$BACKEND_IMAGE_TAG"
# The rollback target: the last tag that deployed healthy. Written only
# after the health check passes, so a deploy that was cancelled or timed
# out mid-way (leaving .backend-image-tag naming an image that never got
# healthy) can't become the next rollback target. Deploys from before
# .backend-image-tag.good existed fall back to .backend-image-tag. Empty
# on the very first deploy.
PREV_TAG="$(cat .backend-image-tag.good 2>/dev/null || cat .backend-image-tag 2>/dev/null || true)"

# Config files the workflow syncs into .incoming/ (the live copies stay
# untouched until install_config, so a rollback can put them back).
CONFIG_FILES=(docker-compose.prod.yml Caddyfile compose.sh)
CONFIG_SWAPPED=""

install_config() {
    local f
    if [[ ! -d .incoming ]]; then
        echo "==> No new config in .incoming/; keeping the current files"
        return 0
    fi
    rm -rf .previous
    mkdir .previous
    for f in "${CONFIG_FILES[@]}"; do
        if [[ -f "$f" ]]; then cp -p "$f" .previous/; fi
    done
    for f in "${CONFIG_FILES[@]}"; do
        if [[ -f ".incoming/$f" ]]; then mv ".incoming/$f" "$f"; fi
    done
    chmod 755 compose.sh
    rm -rf .incoming
    CONFIG_SWAPPED=1
    echo "==> Installed new config (old copies in .previous/)"
}

restore_config() {
    local f
    [[ -n "$CONFIG_SWAPPED" ]] || return 0
    for f in "${CONFIG_FILES[@]}"; do
        if [[ -f ".previous/$f" ]]; then cp -p ".previous/$f" "$f"; fi
    done
    echo "==> Restored the previous config (compose file, Caddyfile, compose.sh)"
}

echo "==> Deploying backend at tag ${NEW_TAG} (previous: ${PREV_TAG:-none})"
# compose.sh passes an explicit BACKEND_IMAGE_TAG through (shell env wins
# over --env-file), so every command below runs this tag.
export BACKEND_IMAGE_TAG

# Lists the services whose container lacks its service-name alias on the
# app network (all services, or the ones named). See restart_stack for why
# this happens. Returns non-zero if compose itself fails, so a broken
# config can't read as "nothing missing".
missing_aliases() {
    local svc out aliases svcs=("$@") ids missing=()
    if [[ ${#svcs[@]} -eq 0 ]]; then
        out=$(./compose.sh config --services) || return 1
        mapfile -t svcs <<<"$out"
        [[ -n "${svcs[*]}" ]] || return 1
    fi
    for svc in "${svcs[@]}"; do
        out=$(./compose.sh ps -aq "$svc") || return 1
        # ps -a can list a leftover container (e.g. from an interrupted
        # recreate) as well; inspect each id, not one id-with-a-newline.
        mapfile -t ids <<<"$out"
        aliases=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{join .Aliases " "}} {{end}}' "${ids[@]}" 2>/dev/null || true)
        [[ " ${aliases//$'\n'/ } " == *" $svc "* ]] || missing+=("$svc")
    done
    echo "${missing[*]}"
}

# Waits for the backend's health check. Returns non-zero on timeout.
# Always checks at least once (and once more at the deadline).
wait_healthy() {
    local state end=$((SECONDS + HEALTH_TIMEOUT))
    echo "==> Waiting up to ${HEALTH_TIMEOUT}s for backend to be healthy"
    while true; do
        state=$(docker inspect -f '{{.State.Health.Status}}' "$BACKEND_CONTAINER" 2>/dev/null || echo "starting")
        if [[ "$state" == "healthy" ]]; then
            echo "==> Backend healthy"
            return 0
        fi
        echo "    backend state: $state"
        [[ $SECONDS -lt $end ]] || break
        sleep "$POLL_SECONDS"
    done
    echo "ERROR: backend did not become healthy within ${HEALTH_TIMEOUT}s" >&2
    return 1
}

# Starts the stack at $BACKEND_IMAGE_TAG and waits for it to be healthy.
#
# Every step ends in `|| return 1`: this runs as an `if` condition, and
# bash turns `set -e` off inside a function called from one, so a failing
# step would otherwise be ignored and the next one run.
restart_stack() {
    local missing
    echo "==> Restarting stack"
    ./compose.sh up -d --remove-orphans || return 1

    # Caddyfile is a single-file bind mount. rsync replaces the host file
    # via write-new + rename, which leaves the running container pointed at
    # the original inode and blind to config changes. Force caddy to be
    # recreated so its bind mount re-resolves to the new file. ~1s bounce,
    # no data loss (caddy_data + caddy_config are named volumes).
    echo "==> Recreating caddy to refresh single-file bind mount"
    ./compose.sh up -d --force-recreate caddy || return 1

    # When the `app` network's settings change, `up -d` recreates the
    # network but reattaches the containers it didn't recreate (postgres,
    # redis) without their service-name aliases. The backend then can't
    # resolve `postgres` and crash-loops, as on #178's deploy. Recreating
    # every container restores the aliases. Checking the symptom rather
    # than predicting the network change also catches anything else that
    # leaves a service unresolvable. If recreating isn't enough, `down` +
    # `up -d` rebuilds the network too (what fixed #178's outage by hand).
    # No retries of the same step: both are deterministic.
    missing=$(missing_aliases) || return 1
    if [[ -n "$missing" ]]; then
        echo "==> No network alias for: $missing. Recreating all containers"
        ./compose.sh up -d --force-recreate || return 1
        missing=$(missing_aliases) || return 1
    fi
    if [[ -n "$missing" ]]; then
        echo "==> Still no network alias for: $missing. Taking the stack down and up"
        ./compose.sh down || return 1
        ./compose.sh up -d || return 1
        missing=$(missing_aliases) || return 1
    fi
    if [[ -n "$missing" ]]; then
        echo "ERROR: still no network alias for: $missing" >&2
        ./compose.sh ps -a >&2 || true
        return 1
    fi

    wait_healthy
}

install_config

echo "==> Pulling backend image"
./compose.sh pull backend

# Migrations are their own step (#77), run from the image being deployed,
# before its server starts. The server refuses to start against a schema
# that is behind, so a skipped or failed migration can't serve traffic
# half-working. A failed migration rolls back (each one runs in a
# transaction) and stops the deploy here, with the previous backend still
# serving: that works because migrations are additive (expand first,
# contract in a later release; see deploy/README.md).
echo "==> Running migrations"
./compose.sh up -d --wait --wait-timeout 120 postgres
# The migrator reaches postgres by its alias; restore it first if a network
# change dropped it (the #178 failure mode).
if [[ -n "$(missing_aliases postgres)" ]]; then
    echo "==> postgres has no network alias. Recreating it"
    ./compose.sh up -d --wait --wait-timeout 120 --force-recreate postgres
fi
# </dev/null: the workflow feeds nothing on stdin today, but `compose run`
# attaches stdin by default, and when this script arrived on bash's stdin
# the migrator swallowed the rest of it.
if ! ./compose.sh run --rm --no-deps -T backend core-war-migrate </dev/null; then
    echo "ERROR: migrations failed; the previous backend is still running" >&2
    restore_config
    exit 1
fi

# Recorded only once the schema can serve this image: from here on, a
# manual ./compose.sh on the droplet runs what is deployed (and, after a
# rollback below, what was restored). Written before the migration, a
# failure would leave it naming an image the database refuses.
printf '%s\n' "$NEW_TAG" > .backend-image-tag

if restart_stack; then
    printf '%s\n' "$NEW_TAG" > .backend-image-tag.good
    ./compose.sh ps
    docker image prune -f
    exit 0
fi

echo "==> Deploy of ${NEW_TAG} failed. Backend logs:" >&2
./compose.sh logs --tail 80 backend >&2 || true

# Roll back (#187): the last healthy tag, with the config files it ran
# with (a release may change both together). The previous image starts
# against the schema this
# deploy may have migrated forward: since #77 the server accepts a newer
# schema, and migrations are additive, so that's safe. Images from before
# #77 can't do that, so the first rollback across that line can fail; it
# then fails loudly like any other failed rollback.
if [[ -z "$PREV_TAG" ]]; then
    echo "ERROR: no previous tag to roll back to (first deploy?). ${NEW_TAG} is left in place." >&2
    exit 1
fi
if [[ "$PREV_TAG" == "$NEW_TAG" ]]; then
    echo "ERROR: ${NEW_TAG} was already the deployed tag, so there is nothing older to roll back to." >&2
    exit 1
fi

echo "==> Rolling back to ${PREV_TAG}"
restore_config
printf '%s\n' "$PREV_TAG" > .backend-image-tag
BACKEND_IMAGE_TAG="$PREV_TAG"
export BACKEND_IMAGE_TAG
if restart_stack; then
    ./compose.sh ps
    echo "ERROR: deploy of ${NEW_TAG} failed. Rolled back: ${PREV_TAG} is running and healthy." >&2
    exit 1
fi

echo "ERROR: deploy of ${NEW_TAG} failed AND the rollback to ${PREV_TAG} failed." >&2
echo "       Production is down. See deploy/README.md section 9a." >&2
./compose.sh ps -a >&2 || true
./compose.sh logs --tail 80 backend >&2 || true
exit 1
