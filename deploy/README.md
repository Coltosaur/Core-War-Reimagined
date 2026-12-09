# VPS bootstrap & manual deploy runbook

This runbook stands the backend stack up on a fresh DigitalOcean droplet,
hardens it, configures DNS for `api.corewar.example.com`, and walks
through the first deploy and the steady-state redeploy.

The deploy is fully manual at this stage. `deploy/deploy.sh` rsyncs the
project to the droplet and rebuilds the prod compose stack over SSH —
GitHub Actions automation comes in PR 4.

For the **frontend** (Cloudflare Pages) see the sibling runbook
[`deploy/cloudflare-pages.md`](cloudflare-pages.md). Frontend and backend
deploys are independent — Pages can ship before this VPS exists; the app
will just see a non-resolving API host until the droplet is up.

> All `<placeholder>` values are things you fill in. Wherever the runbook
> references `example.com`, replace with your domain if you forked.

## Prerequisites

Before starting:

- DigitalOcean account with a payment method on file.
- Domain `example.com` registered (Porkbun) with DNS management access.
- A dedicated SSH key pair for the droplet — **separate from any key you already use** (e.g. your GitHub key at `~/.ssh/id_ed25519`). Generate one with an explicit filename so the default location isn't clobbered:
  ```bash
  ssh-keygen -t ed25519 -f ~/.ssh/droplet -C "you@example.com"
  ```
  Subsequent commands assume this key. To skip typing `-i ~/.ssh/droplet` every time, add a `~/.ssh/config` alias once the droplet's hostname resolves:
  ```
  Host droplet api.corewar.example.com
      HostName api.corewar.example.com
      User colt
      IdentityFile ~/.ssh/droplet
      IdentitiesOnly yes
  ```
  Until then (and for the initial `root@` login below), pass `-i ~/.ssh/droplet -o IdentitiesOnly=yes` explicitly.
- Docker installed locally (PR 1's prod-mirror stack already requires this).

## 1. Provision the droplet

DigitalOcean control panel → **Create → Droplets**:

| Setting | Value |
|---|---|
| Region | NYC3 (or SFO3 — pick whichever is closest to your users) |
| OS image | Ubuntu 24.04 (LTS) x64 |
| Plan | Basic → Regular CPU → **$6/mo (1 GB / 1 CPU / 25 GB SSD / 1 TB transfer)** |
| Authentication | SSH key — paste the contents of `~/.ssh/droplet.pub`. Do **not** use a password. |
| IPv6 | Enable (free; you'll add an AAAA record alongside the A in section 6) |
| Hostname | `corewar-prod` |
| Backups | Skip for now ($1.20/mo, add later if you want) |
| Monitoring | Enable (free) |

After creation, copy the droplet's IPv4 (and IPv6 if you want to support it).
The rest of the runbook calls it `<DROPLET_IP>`.

## 2. First SSH + create a non-root user

DigitalOcean drops the SSH key onto `root@<DROPLET_IP>` for the initial
connection. The first thing we do is leave that login behind.

```bash
ssh -i ~/.ssh/droplet -o IdentitiesOnly=yes root@<DROPLET_IP>
```

(The `-i` + `IdentitiesOnly=yes` belt-and-suspenders tells SSH not to try other
keys in your agent first — handy if your default key isn't authorized on the
droplet.)

On the droplet:

```bash
# Patch the base image. If apt prompts about /etc/ssh/sshd_config during the
# openssh-server upgrade, press D to view the diff, then prefer the package
# maintainer's version — section 2 below sets the lockdown lines explicitly.
apt update && apt upgrade -y
apt install -y sudo

# Create a non-root user (replace 'colt' with whatever you prefer)
adduser --disabled-password --gecos "" colt
usermod -aG sudo colt

# Allow colt to sudo without typing a password. The user was created
# --disabled-password so sudo would otherwise refuse. Cloud-init does this
# same trick for default cloud-image users; safe here because SSH is
# key-only and the blast radius if colt is compromised is "the whole
# droplet" with or without a sudo password.
echo 'colt ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/colt
chmod 0440 /etc/sudoers.d/colt
visudo -c    # syntax-check; should print "/etc/sudoers.d/colt: parsed OK"

# Reuse your existing SSH key for the new user
rsync --archive --chown=colt:colt ~/.ssh /home/colt
```

Log out, then SSH back in as the new user from your laptop to confirm it works:

```bash
ssh -i ~/.ssh/droplet -o IdentitiesOnly=yes colt@<DROPLET_IP>
```

If that succeeds, lock down SSH on the droplet:

```bash
sudo sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl restart ssh
```

Validate from a **separate** terminal that you can still log in as `colt`
before closing the original session.

## 3. Firewall (ufw)

Only SSH, HTTP, and HTTPS should be reachable from the public internet.

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status verbose
```

## 4. fail2ban (SSH brute-force guard)

```bash
sudo apt install -y fail2ban
sudo systemctl enable --now fail2ban
sudo fail2ban-client status sshd
```

Default config is fine — it watches `sshd` and bans IPs that fail auth too
often. With password auth already disabled this is belt-and-suspenders, but
cheap insurance.

## 5. Install Docker Engine

Use Docker's official apt repository — the version in Ubuntu's default repos
lags. The Snap version is broken for our use case (volume permission issues).

```bash
# Repo prereqs
sudo apt install -y ca-certificates curl gnupg
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | \
    sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" | \
    sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Run docker without sudo
sudo usermod -aG docker $USER
```

Log out and back in to pick up the group change, then verify:

```bash
docker run --rm hello-world
docker compose version
```

### 5a. Allocate swap (2 GB)

The $6 droplet has 1 GB RAM. Steady-state operations fit, but the
`deploy/deploy.sh` escape hatch runs `cargo build --release` on-box, which
can OOM during linking. A swap file gives the kernel a pressure-release
valve without changing the plan:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h    # verify "Swap:" row shows 2.0Gi
```

### 5b. Log into GitHub Container Registry

The CI workflow publishes the backend image to `ghcr.io/coltosaur/core-war-backend`.
By default, ghcr.io creates packages as **private**, which means the droplet
needs to authenticate before it can pull. (If you'd rather make the package
public, you can skip this whole step — but private is the more defensible
default for portfolio infrastructure.)

Create a Personal Access Token first, on your laptop:

1. GitHub → **Settings → Developer settings → Personal access tokens (classic) → Generate new token**.
2. Note: `corewar-droplet-pull`.
3. Expiration: 1 year (set a calendar reminder to rotate).
4. Scopes: tick **`read:packages`** only.
5. Generate, copy the token (you can't see it again).

Then on the droplet, log in as `colt` (no sudo — Docker reads credentials
from `~/.docker/config.json` under the current user's home):

```bash
echo "<paste-PAT-here>" | docker login ghcr.io -u Coltosaur --password-stdin
```

You should see `Login Succeeded`. Verify the pull path works:

```bash
docker pull ghcr.io/coltosaur/core-war-backend:latest
# Don't keep it: nothing ever pulls :latest again, so it only goes stale.
docker image rm ghcr.io/coltosaur/core-war-backend:latest
```

## 6. DNS records at Porkbun

In the Porkbun control panel for `example.com` → **DNS**:

| Type | Host | Answer | TTL |
|---|---|---|---|
| `A` | `api.corewar` | `<DROPLET_IPV4>` | 600 |
| `AAAA` | `api.corewar` | `<DROPLET_IPV6>` (optional) | 600 |

Verify propagation from your laptop (give it 1–5 minutes):

```bash
dig +short api.corewar.example.com
dig +short AAAA api.corewar.example.com
```

Both should return the droplet's addresses before you proceed — Caddy can't
issue a Let's Encrypt cert until the hostname resolves to this box.

### 6a. CAA records (edge hardening, issue #69)

CAA pins which CAs are allowed to issue certs for the apex and any
subdomain. Without it, any compromised CA in the global trust store can
mint a cert for `example.com` — CAA is a cheap belt-and-braces.

Two CAs are in play here:

- **Let's Encrypt** — issues for `api.corewar.example.com` via Caddy.
- **Google Trust Services** (`pki.goog`) — issues for
  `corewar.example.com` because Cloudflare Pages uses GTS.

At the Porkbun apex (`example.com`):

| Type | Host | Answer | TTL |
|---|---|---|---|
| `CAA` | (apex) | `0 issue "letsencrypt.org"` | 3600 |
| `CAA` | (apex) | `0 issue "pki.goog"` | 3600 |
| `CAA` | (apex) | `0 iodef "mailto:you@example.com"` | 3600 |

The `iodef` record is optional — it tells a CA where to mail
misissuance reports. Verify with:

```bash
dig CAA example.com +short
```

You should see all three records back. CAA is checked **at cert issuance
time**, not on every TLS handshake, so the records only matter when
Caddy or Cloudflare next requests/renews a cert.

## 7. First deploy from your laptop

From the repo root on your laptop:

```bash
./deploy/deploy.sh colt@<DROPLET_IP>
```

That rsyncs the project tree to `~/corewar/` on the droplet. The first run
will fail loudly because `.env.production` doesn't exist on the droplet
yet — that's expected. SSH in and create it:

```bash
ssh colt@<DROPLET_IP>
cd ~/corewar
cp .env.production.example .env.production
nano .env.production    # or vim, whatever
```

Fill in real values. **Use `openssl rand -hex` (not `-base64`) for anything
that lands inside `DATABASE_URL`** — base64 output includes `/`, `+`, and `=`,
all of which break URL parsing (sqlx will reject the URL with
`Configuration(InvalidPort)`).

```ini
BACKEND_DOMAIN=api.corewar.example.com
ACME_EMAIL=you@example.com
FRONTEND_URL=https://corewar.example.com
JWT_SECRET=<openssl rand -hex 48>
POSTGRES_USER=corewar
POSTGRES_PASSWORD=<openssl rand -hex 24>
POSTGRES_DB=corewar
DATABASE_URL=postgresql://corewar:<same hex password>@postgres:5432/corewar
REDIS_URL=redis://redis:6379
```

`TRUSTED_PROXIES` isn't set here: `docker-compose.prod.yml` sets it to
Docker's address pools so the rate limiters can see each visitor's address
through Caddy (#116).

`POSTGRES_PASSWORD` and the password portion of `DATABASE_URL` MUST match
byte-for-byte. If you change one, change both — and `down -v` the postgres
volume so the new credentials take effect (the volume bakes credentials in
on first init and ignores env-var changes afterward).

Then re-run the deploy from your laptop:

```bash
./deploy/deploy.sh colt@<DROPLET_IP>
```

This time it'll build the backend image on the droplet (~2–3 min on a $6
droplet — the build is CPU-bound on cargo) and bring the stack up.

## 8. Verify TLS

```bash
# Cheap liveness probe — public, no DB work.
curl -i https://api.corewar.example.com/health

# Deep readiness probe — probes Postgres and Redis, used by the container HEALTHCHECK.
curl -i https://api.corewar.example.com/health/deep
```

The first request can take **30+ seconds** while Caddy negotiates the
Let's Encrypt cert. Expected responses:

```
HTTP/2 200
content-type: application/json
{"status":"ok"}
```

```
HTTP/2 200
content-type: application/json
{"status":"ok","database":"ok","redis":"ok"}
```

`/health` always returns 200 if the process is listening; it does no DB
work, so it can't be used to amplify load against Postgres. `/health/deep`
runs a `SELECT 1` and a Redis `PING` concurrently, each with a 2s timeout,
and returns HTTP 503 with `"status":"degraded"` if either is unreachable
(the failing one reads `"fail"`). Docker's HEALTHCHECK uses it so a
downstream outage marks the container unhealthy, and the CI deploy waits
for healthy, so a deploy fails while Redis is down. Unhealthy doesn't
restart the container (no autoheal), so a Redis blip can't cause a
restart loop.

If the cert handshake fails:

- `dig +short api.corewar.example.com` must return the droplet IP.
- Port 80 must be reachable from the public internet (Let's Encrypt's
  HTTP-01 challenge uses it). `sudo ufw status` should show 80/tcp ALLOW.
- Inspect Caddy's logs: `~/corewar/compose.sh logs caddy`.

If `/health/deep` returns 503 with `"database":"fail"`, the backend booted but
can't talk to Postgres. With `"redis":"fail"`, it can't reach Redis:
matchmaking stops, and the auth rate limiters fall back to per-process
counters. Tail the backend logs to see the exact error:

```bash
~/corewar/compose.sh logs --tail 80 backend
```

Common causes:
- **`Configuration(InvalidPort)`** — `DATABASE_URL` password contains URL-special
  characters (`/`, `+`, `:`, `@`, `=`). Regenerate with `openssl rand -hex`.
- **`password authentication failed for user "corewar"`** — `POSTGRES_PASSWORD`
  and the password in `DATABASE_URL` disagree, OR a previous `up` initialized
  the postgres volume with different credentials. Fix: nuke the volume with
  `./compose.sh down -v` and re-up.

## 9. Operations cheat sheet

All commands run from `~/corewar/` on the droplet, through `./compose.sh`
rather than `docker compose` directly. CI keeps `compose.sh` (a copy of
`deploy/compose.sh`) up to date, and each deploy writes the tag it rolled
out to `.backend-image-tag`. `compose.sh` reads that tag, so manual
commands run the deployed backend. `docker-compose.prod.yml` has no
fallback tag: a bare `docker compose` refuses to start rather than run
the droplet's stale local `:latest`, which is what happened after #178's
deploy (a July backend against an October schema: sqlx
`Migrate(VersionMissing(...))`).

```bash
# Tail logs
./compose.sh logs -f backend

# Apply a .env.production change to the backend. `restart` would keep the
# old environment; only a new container re-reads the env file.
./compose.sh up -d --force-recreate backend

# Stop everything (volumes survive)
./compose.sh down

# Bring everything back with fresh containers. Use this if a service
# can't resolve another by name (e.g. the backend logs "Temporary failure
# in name resolution"). After a change to the `app` network's settings, a
# plain `up -d` recreates the network but leaves the containers it didn't
# recreate without their service-name aliases. The CI deploy checks for
# that and does this itself.
./compose.sh up -d --force-recreate

# Nuke the database (only if you mean it — volumes go too)
./compose.sh down -v

# Check the auth rate limiters see real visitor addresses: expect keys like
# rate_limit:refresh:<ip> and, after a failed login,
# rate_limit:login_failures:ip:<ip> (plus ...:account:<user> keys), one per
# public IP. A 172.x / 192.168.x address means the visitor's real address
# was lost before the backend and everyone behind it shares that bucket:
# either Caddy isn't trusted (the backend also logs a TRUSTED_PROXIES
# warning once) or the visitor came in over IPv6 and the `app` network
# doesn't have IPv6 enabled (#130). To check IPv6, do one failed login from
# a phone on cellular: its key should match https://api64.ipify.org there.
./compose.sh exec redis redis-cli --scan --pattern 'rate_limit:*'
```

Steady-state redeploy from your laptop after pushing code (escape hatch
when CI is unavailable — normal redeploys happen automatically via
GitHub Actions, see section 10):

```bash
./deploy/deploy.sh colt@<DROPLET_IP>
```

The script rsyncs (skipping `.env.production` and other excluded paths),
then, over SSH, builds the backend image (only changed layers rebuild),
runs the migrations (`core-war-migrate`, see 9b) and restarts with
`./compose.sh up -d --force-recreate`. The image is tagged `manual-<sha>` (plus `-dirty`
for uncommitted changes) and recorded in `.backend-image-tag`, so
`./compose.sh ps` shows it. The next CI deploy replaces it.

### 9a. Rollback to an earlier backend image

**Automatic rollback (#187).** A CI deploy whose backend doesn't come up
healthy (crash at startup, bad config, network aliases that can't be
repaired, health check timing out after 60s) rolls back to the **last tag
that deployed healthy** (`~/corewar/.backend-image-tag.good`, written only
after a passing health check, so a cancelled or timed-out deploy is never
the target) **and the config it ran with**: the workflow syncs the compose
file, Caddyfile and `compose.sh` into `~/corewar/.incoming/`, and the
script keeps the replaced copies in `~/corewar/.previous/` and puts them
back. It restarts on that tag and waits for it to be healthy. The job is
still marked **failed**, and its log ends with one of:

- `Rolled back: <prev> is running and healthy.` Production is fine on the
  old image. Fix the new one and deploy again.
- `... AND the rollback to <prev> failed. Production is down.` Neither image
  is healthy. Follow the manual steps below, picking a tag known to work.
- `no previous tag to roll back to` / `already the deployed tag`: first
  deploy, or a redeploy of the same tag. Nothing older to go to: manual
  steps below.

A failed **migration** never gets this far: it stops the deploy before
anything is restarted, with the old backend still serving (§9b), and puts
the old config files back. `./deploy/deploy.sh` (manual deploy) doesn't
touch `.backend-image-tag.good`, so after a manual deploy the rollback
target is still the last CI deploy that passed its health check. The logic
is `deploy/remote-deploy.sh`; `deploy/test/remote-deploy.test.sh` tests it
(CI job "Deploy scripts"). Images from before #77 run migrations
themselves and refuse a newer schema, so a rollback onto one of those
after a migrating deploy fails loudly (the second case above).

**Manual rollback.** Every push to master publishes an immutable `master-<sha>` tag alongside
`:latest` (see the `Compute image tags` step in
`.github/workflows/deploy-backend.yml`). `compose.sh` runs whatever tag
`.backend-image-tag` names, so pinning to an older SHA is one file
write — no code change, no CI run.

1. Pick a target SHA from **GitHub → your profile → Packages →
   `core-war-backend` → Tags**. Anything of the form `master-abcdef1`
   is a candidate. The list is bounded by the retention policy in
   `.github/workflows/prune-ghcr.yml` (currently: last 20 versions,
   ~2 months at present cadence).

   **Rolling back past a migration.** Since #77 the backend only checks
   that every migration *it* knows is applied; a newer schema is allowed.
   So an older image starts fine against a schema migrated past it, and
   works correctly as long as those newer migrations were additive (new
   tables, nullable or defaulted columns). A migration that drops or
   renames something the old image uses breaks it. Keep migrations
   additive (see "Writing migrations" below) and rollback stays one file
   write. Never "roll back" the schema itself by deleting rows from
   `_sqlx_migrations`.

2. SSH into the droplet and pin the tag:

   ```bash
   ssh colt@<DROPLET_IP>
   cd ~/corewar
   echo master-abcdef1 > .backend-image-tag
   ```

3. Pull the pinned image and restart just the backend:

   ```bash
   ./compose.sh pull backend
   ./compose.sh up -d backend
   ```

4. Verify the container came up healthy. The backend publishes no host
   port, so check through Caddy:

   ```bash
   ./compose.sh ps
   curl -f https://<BACKEND_DOMAIN>/health/deep
   ```

To return to normal (deploy-managed) operation, do nothing: the next
`Deploy backend` workflow run deploys `master-<tip-sha>` and overwrites
`.backend-image-tag`. Until then, every manual `./compose.sh` command
keeps running the pinned image.

## 10. Enable CI deploys (deploy-on-merge)

Once the droplet is up and the manual deploy from section 7 worked, wire
up `.github/workflows/deploy-backend.yml` to take over steady-state
deploys. The workflow builds the backend image on every push to master,
pushes it to GitHub Container Registry (ghcr.io), then SSHes into the
droplet and rolls out the new image.

### Package visibility — already handled

Section 5b walked through logging the droplet into GHCR with a
`read:packages` PAT, so a private package is the assumed default. If
you'd rather make the package public (no droplet auth needed, anyone can
pull the compiled image), GitHub → your profile → **Packages** →
`core-war-backend` → **Package settings → Change visibility → Public**.
Source is already public; the binary doesn't expose anything new.

### `production` environment + secrets

The deploy job runs in a GitHub **environment** named `production`, and
its secrets live there rather than at repo level. Repo → **Settings →
Environments → production**:

- **Deployment branches and tags → Selected branches and tags →** add
  `master`. A deploy started from any other branch (e.g. a
  `workflow_dispatch` on a feature branch) is rejected before the job
  starts, and can't read the secrets.
- **Environment secrets:**

| Secret | Value |
|---|---|
| `DROPLET_HOST` | Droplet IPv4 (or `api.corewar.example.com` once DNS is in) |
| `DROPLET_USER` | The non-root user from section 2 (e.g. `colt`) |
| `DROPLET_SSH_KEY` | **Private** half of an SSH key whose public half is in the droplet's `~/.ssh/authorized_keys`. Generate a fresh one for CI — don't reuse your personal key: `ssh-keygen -t ed25519 -f ~/.ssh/corewar_deploy -C corewar-deploy`. Copy `~/.ssh/corewar_deploy.pub` to the droplet's `~/.ssh/authorized_keys`, paste the contents of `~/.ssh/corewar_deploy` (the private file) here. |
| `DROPLET_KNOWN_HOSTS` | The droplet's SSH **host** key line(s), so CI verifies it's talking to the real droplet instead of trusting whatever answers. See below. |

**Getting `DROPLET_KNOWN_HOSTS`.** Your laptop already trusts the droplet
from section 2, so reuse that entry. Look it up by the *exact* string
stored in `DROPLET_HOST` (IP or hostname — they're separate entries):

```bash
ssh-keygen -F <DROPLET_HOST value> | grep -v '^#'
```

Paste the output (one or more lines) as the secret. It's a public key —
the droplet hands it to anyone who connects — so it isn't sensitive; it
lives in a secret only to keep the address out of the repo. If the lookup
prints nothing, fetch it with `ssh-keyscan -H <DROPLET_HOST value>` and
check its fingerprint (`ssh-keygen -lf <file>`) against the one the
droplet reports for itself (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`)
before trusting it.

If the droplet is rebuilt, its host key changes: deploys will fail with
`Host key verification failed` until the secret is updated. That's the
check doing its job.

### Required GitHub Actions variable

Repo → **Settings → Secrets and variables → Actions → Variables → New
repository variable** (repo-level, not on the environment):

| Variable | Value |
|---|---|
| `DEPLOY_ENABLED` | `true` |

The workflow's `deploy` job is gated by `vars.DEPLOY_ENABLED == 'true'`,
so until you set this it'll only build + push the image without
attempting to ssh anywhere. Useful for the gap between provisioning the
droplet and being ready to roll out.

### Trigger the first CI deploy

After the secrets and variable are in place:

```
GitHub repo → Actions → "Deploy backend" → Run workflow → master → Run
```

The job log will show the image push, the rsync, and the docker compose
restart. Health check waits up to 60s for the container to report
`healthy` before declaring success.

From then on, every push to master that touches `backend/`, `engine/`,
`Caddyfile`, or `docker-compose.prod.yml` triggers a deploy. PRs build
the image without pushing (so Dockerfile breakage gets caught before
merge).

## 11. Uptime monitoring

External monitor pinging the backend so you find out about an outage from
a notification, not from a friend trying to use the site. **UptimeRobot**
has the longest-running free tier and is what we'll wire up. Use
`/health/deep` so the monitor catches DB outages, not just process
liveness:

1. Sign up at [uptimerobot.com](https://uptimerobot.com) — free, no card.
2. **+ New Monitor**:
   - Type: HTTPS
   - Friendly name: `Core War backend`
   - URL: `https://api.corewar.example.com/health/deep`
   - Monitoring interval: 5 minutes (free-tier minimum)
3. **Alert contacts**: at least email. Optional: Slack, Telegram, webhooks.
4. **Advanced** (optional but recommended):
   - **Keyword monitoring**: also check the response body for the string
     `"database":"ok"`. Catches the case where `/health/deep` returns 503
     with `"status":"degraded"` (DB unreachable) but the TLS/proxy layer
     is fine.

The same pattern will work for the frontend once Cloudflare Pages is up
— add a second monitor for `https://corewar.example.com`.

## 12. Cloudflare Pages security headers (edge hardening, issue #69)

The Pages frontend ships a `_headers` file at `frontend/public/_headers`
that Cloudflare picks up automatically. The file is the source of truth
— this section just documents the expected shape and why each
allowance exists, so a future audit can diff against intent rather than
guess.

The global block on `/*`:

| Header | Value (abridged) | Why |
|---|---|---|
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` | Same as backend, plus `preload` because this is the navigated origin |
| `Content-Security-Policy` | see below | Locks down what scripts/styles/connections the page can make |
| `X-Frame-Options` | `DENY` | Clickjacking — paired with CSP `frame-ancestors 'none'` |
| `X-Content-Type-Options` | `nosniff` | Blocks MIME-sniffing |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Strips full URL on cross-origin nav |
| `Permissions-Policy` | `geolocation=(), microphone=(), camera=()` | Disables APIs we don't use |

The CSP is the load-bearing one. Each non-obvious allowance:

- `script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net` —
  `'wasm-unsafe-eval'` is required for the engine's wasm. `jsdelivr` is
  where `@monaco-editor/react`'s default loader fetches Monaco from at
  runtime. If you ever call `loader.config({ paths: { vs: '/...' } })`
  to self-host Monaco, drop the jsdelivr allowance.
- `style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net` — Monaco
  injects inline styles and pulls CSS from the same CDN.
- `connect-src 'self' https://api.corewar.example.com wss://api.corewar.example.com https://cdn.jsdelivr.net https://api.anthropic.com`
  — REST + Socket.IO to the backend (both schemes needed); jsdelivr is
  for Monaco's source maps, which devtools `fetch()`es when the
  inspector is open. Without the jsdelivr allowance on `connect-src`,
  the editor still works but the devtools console logs a CSP
  violation on every page load with devtools open. `api.anthropic.com`
  is for the AI generator (#201): the browser calls Anthropic directly
  with the player's own API key, so the key never reaches our backend.
  No `script-src` allowance comes with it.
- `worker-src 'self' blob:` — Monaco creates language-service workers
  via `URL.createObjectURL(blob)`. Without this, the editor logs CSP
  errors and falls back to the main thread.
- `frame-ancestors 'none'` — modern equivalent of `X-Frame-Options:
  DENY`, kept for browsers that prefer one over the other.

After any deploy that touches `_headers`, verify:

```bash
curl -sI https://corewar.example.com | grep -iE 'strict-transport|content-security|x-frame|x-content|referrer|permissions'
```

All six headers should be present. Then load the site in a browser and
walk through the builder — CSP violations log to the devtools console
and are the most likely regression source.

## 13. Audit cadence (ops + CI hardening, issue #70)

CI runs `cargo audit` + `npm audit --audit-level=high` on every push
(see the `audit` job in `.github/workflows/ci.yml`), so newly-disclosed
advisories against the *current* lockfile surface automatically. What CI
doesn't catch: drift between the lockfile and what's actually current
upstream, OS packages on the droplet, and credentials. This section is
the human cadence for those.

| Cadence | Action | How |
|---|---|---|
| **Monthly** | Refresh Rust dep lockfiles | `cd engine && cargo update && cargo audit` and same in `backend/`. Bump versions, commit, push — CI's audit job catches anything new. |
| **Monthly** | Refresh frontend deps | `cd frontend && npm update && npm audit --audit-level=high && npm run lint && npm run test && npm run build`. Bump, run full FE checks, push. |
| **Quarterly** | OS patches on droplet | `unattended-upgrades` handles security automatically (verified via PR #71). For non-security packages: `ssh colt@<droplet> 'sudo apt update && apt list --upgradable && sudo apt upgrade'`. Reboot if a new kernel landed (`sudo reboot`). |
| **Quarterly** | `fail2ban` jail health | `ssh colt@<droplet> 'sudo fail2ban-client status sshd'` — confirm the `sshd` jail is active and ban counts look sane. |
| **Yearly** | Rotate GHCR pull PAT | The `corewar-droplet-pull` PAT (Section 5b) is set to 1-year expiry. Calendar reminder when issued; rotate by generating a new PAT, `docker login` on the droplet, then revoke the old. |
| **Yearly** | Rotate JWT secret | `JWT_SECRET` in droplet `.env.production`. Rotation invalidates all live sessions — schedule a low-traffic window. |
| **Quarterly** | Verify a backup restores | `~/corewar/restore-check.sh` on a recent dump, pulled back from B2 rather than the local copy (§9c). Also check `backups/backup.log` for failed nights. A backup that's never been restored is a wish, not a backup. |

If `cargo audit` flags a new advisory:

1. Read it. RustSec advisories are hand-curated — false positives are
   rare but not zero (e.g. the `rsa` 0.9.x Marvin Attack advisory is
   already ignored in `ci.yml` because sqlx-mysql is unreachable in our
   build).
2. If reachable: bump the offending crate or its parent. Use
   `cargo update -p <crate>` for minor bumps; edit `Cargo.toml` for
   major bumps.
3. If unreachable and unfixable upstream: add it to the `cargo audit
   --ignore RUSTSEC-XXXX-XXXX` list in `ci.yml` with an inline comment
   explaining why it's safe to ignore. Don't loosen the gate globally.

If `npm audit` flags a new high/critical advisory:

1. `npm audit fix` for non-breaking transitive fixes.
2. For major-version bumps (`--force`): run the full FE check suite
   (`npm run lint && npm run format:check && npm run test && npm run
   build`) and a browser smoke test on the dev server before committing.

### 9b. Schema migrations

Migrations are an explicit deploy step (#77), not something the server
does at startup. The image ships two binaries: `core-war-backend` (the
server) and `core-war-migrate` (applies the migrations embedded in that
same build). Each deploy runs, in order:

1. `./compose.sh pull backend`
2. `./compose.sh up -d --wait postgres` (and recreate it if its network
   alias is missing, the #178 failure mode)
3. `./compose.sh run --rm --no-deps -T backend core-war-migrate </dev/null`
4. Record the tag in `.backend-image-tag`
5. `./compose.sh up -d --remove-orphans` (the new server)

If step 3 fails, the deploy stops there, the workflow fails at
**Running migrations**, and the previous backend keeps serving.
`.backend-image-tag` still names the previous image, so a manual
`./compose.sh up` won't start an image the schema can't serve.

Scripted runs need the `</dev/null`: the deploy script arrives on bash's
stdin, and `compose run` reads stdin by default, so without it the
migrator swallows the rest of the script and the deploy ends "green"
without starting the new backend. From an interactive shell it doesn't
matter.

`core-war-migrate` tolerates a schema newer than itself (it applies what
it lacks and ignores the rest), so it is safe to run after a 9a rollback. Each
migration runs in a transaction, so a failed one leaves no partial
schema behind.

At startup the server checks the schema and **refuses to start** if a
migration it embeds is missing, was edited after being applied, or
failed partway (`database schema is behind this binary: ...` in
`./compose.sh logs backend`). It never migrates by itself.

To run migrations by hand (e.g. after pinning a tag in 9a):

```bash
cd ~/corewar
./compose.sh run --rm --no-deps backend core-war-migrate
# prints "applied N migration(s): [...]" or "schema up to date (N migrations)"
```

#### Writing migrations

Because the old backend keeps running while the new schema is applied,
and may be rolled back to (9a), every migration must work with **both**
the backend before it and the one after it:

- **Expand, then contract.** Add new tables/columns (nullable or with a
  default) in one release; switch code over; drop the old ones in a
  *later* release, once nothing deployed reads them.
- No renames in place: add the new column, backfill, move code, drop the
  old one later.
- Never edit an applied migration: the startup check refuses edited
  migrations. Write a new one.

### 9c. Backups and restore (#75)

The postgres volume survives `down` and reboots, but not the droplet
itself. Two layers cover that, and they're independent:

- **Nightly `pg_dump`** (`~/corewar/backup.sh`, shipped by every deploy).
  It dumps through the running postgres container, checks that the dump
  lists every core table, keeps 14 days locally in `~/corewar/backups/`
  (mode 700), and can copy each dump off the droplet with rclone. This is
  the layer for "I dropped the wrong table": a fine-grained, DB-only
  restore.
- **DigitalOcean weekly droplet backups** (control panel → droplet →
  Backups → Enable, about 20% of the droplet price). This is the layer
  for "the droplet is gone". It needs nothing on the box.

A dump that stays on the droplet dies with it, so the off-site copy is
what makes `pg_dump` a real backup.

**One-time setup (on the droplet):**

```bash
# 1. Off-site target (Backblaze B2, or any rclone remote).
sudo apt install rclone
rclone config            # new remote "b2": type b2, an application key
                         # scoped to ONE bucket (e.g. corewar-backups)
# In the B2 bucket settings, add a lifecycle rule that deletes
# old versions after 30 days.

# 2. A first run by hand: must end with "==> done".
BACKUP_RCLONE_REMOTE=b2:corewar-backups ~/corewar/backup.sh

# 3. Nightly at 03:17 UTC.
crontab -e
# 17 3 * * * BACKUP_RCLONE_REMOTE=b2:corewar-backups ~/corewar/backup.sh >>~/corewar/backups/backup.log 2>&1
```

`backup.sh` exits non-zero on any failure (a compose error, an empty
dump, a missing table, a failed upload) and never leaves a partial file
under a `.dump` name. Check `~/corewar/backups/backup.log` after the first
few nights. The required-table list in the script must grow with the
schema: a new core table belongs there.

**Prove a dump restores** (no effect on the running stack; it uses a
throwaway container):

```bash
~/corewar/restore-check.sh ~/corewar/backups/corewar-<stamp>.dump
# prints row counts per table, the newest migration, and "restore OK"
```

**Restore into production** (data loss, or a new droplet after §§1–7 and
a first deploy):

```bash
cd ~/corewar
./backup.sh                                  # dump the current state first
./compose.sh stop backend
./compose.sh exec -T postgres sh -c \
  'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists \
     --no-owner --single-transaction --exit-on-error' \
  < backups/corewar-<stamp>.dump
# A dump older than the image: bring the schema forward (9b).
./compose.sh run --rm --no-deps -T backend core-war-migrate </dev/null
./compose.sh up -d backend
curl -fsS https://api.<your-domain>/health
```

`--single-transaction` means a failed restore changes nothing. To restore
from B2 on a fresh box, first `rclone copy b2:corewar-backups/<file>
~/corewar/backups/`.

## What's NOT here (yet)

- **Redis check in `/health/deep`.** Currently only Postgres is probed;
  adding Redis means restructuring `AppState`. Tracked in #76.
- **Zero-downtime deploys** (blue/green or rolling). Current `docker
  compose up -d` produces a ~5–15s window where `/health` returns
  connection refused. Fine at single-digit users; revisit if the user
  base grows or post-deploy validation becomes a goal. Tracked in #79.
