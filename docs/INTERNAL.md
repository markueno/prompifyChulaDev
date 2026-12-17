# Prompify — Internal Engineering Doc

The single internal reference for this repo: how to run it, how to deploy it, how it is built,
what is open, and what to keep in mind next. `README.md` is the public-facing intro and
deliberately carries no operational detail. Deep-dive originals live in [`archive/`](archive/) and
are indexed at the bottom.

**This file is tracked in git. Never put a secret value in it** — only variable names. Live values
belong in `.env` on the machine that needs them.

Last verified against the code: 2026-10-26. Sections 5 (TLS), 12, 14 and 15 updated 2026-11-17.
Sections 8, 9 and 15 (new "Builder reliability" subsection) updated 2026-12-03. Sections 14 and 15
(release status, deploy order, what is left) updated 2026-12-07.

---

## Table of Contents

1. [Orientation](#1-orientation)
2. [The machine](#2-the-machine)
3. [Local development](#3-local-development)
4. [Environment variables](#4-environment-variables)
5. [Production deploy](#5-production-deploy)
6. [Schema changes — read before adding a column](#6-schema-changes--read-before-adding-a-column)
7. [Architecture](#7-architecture)
8. [Data model](#8-data-model)
9. [API reference](#9-api-reference)
10. [Email — Resend](#10-email--resend)
11. [Billing — Stripe](#11-billing--stripe)
12. [Security status](#12-security-status)
13. [Keep in mind — security](#13-keep-in-mind--security)
14. [Keep in mind — deployment](#14-keep-in-mind--deployment)
15. [Open work](#15-open-work)
16. [Archive index](#16-archive-index)

---

## 1. Orientation

Prompify is an AI-powered B2B enterprise app-suite builder. A non-technical operator describes an
internal web app in plain English and gets a running app in the browser — editor, terminal and
preview included. The loop is: prompt → AI streams code into an in-browser WebContainer → live
preview in an iframe → iterate or deploy.

Unlike per-app builders, Prompify works at the **company level**: one workspace, many apps, shared
identity, shared data, RBAC and an audit log.

**Lineage.** This is a fork of bolt.diy. The oldest commit is the upstream Bolt base (2026-02-28).
A team layered auth, multi-tenancy and PostgreSQL on top from July 2025 onward. That split matters
when triaging: upstream-inherited code can often simply be deleted, whereas team-introduced code is
core to the auth model. `app/routes/api.update.ts` is the clearest live example — see section 12.

**Stack**

| Layer | Choice |
|---|---|
| Framework | Remix + Vite, React 18 |
| Runtime | Node 22.23.4 (`.tool-versions`, `Dockerfile` `ARG BASE`) |
| Prod server | compiled `server.js` over `remix vite:build` output |
| In-browser runtime | WebContainer API (Node via WASM) — needs `SharedArrayBuffer` + COOP/COEP |
| Database | PostgreSQL 15 (`pg`, parameterized; some Drizzle) |
| Sessions | Redis 7 is declared in compose but **has zero references in `app/` or `server.js`** |
| AI provider | Qwen via DashScope (transparent to users) |
| Object storage | Huawei OBS, S3-compatible, bucket `prompify-snapshots` |
| Editor / terminal | CodeMirror 6 / xterm.js |
| Deploy target for generated apps | Netlify |
| Package manager | pnpm 9.4.0 (`pnpm-lock.yaml` is the only lockfile; the stale `package-lock.json` was removed 2026-10-26) |

**Dual runtime, load-bearing.** The app was written against the Cloudflare adapter, so loaders and
actions read `context.cloudflare.env.X`. Under `node server.js` there are no Cloudflare bindings,
so `server.js` installs a shim (`loadContext = { cloudflare: { env: process.env } }`). Without it,
auth silently falls back to a default secret. Do not remove it.

Also do not delete `app/utils/process-shim.ts` (present, verified) — see
`archive/PROMPIFY-INTERNAL-DOCS.md` section 3 for why.

---

## 2. The machine

| | |
|---|---|
| Host | **GCP VM `prompify-vm`**, project `prompify-prod`, `asia-southeast1` (Singapore), `e2-standard-2` (2 vCPU / 8 GB + 4 GB swap), 50 GB balanced disk, Ubuntu 24.04, static IP **`136.85.6.42`**. Live since **2026-12-15**. SSH: console → VM instances → SSH, then `sudo -i` |
| Old host | Huawei VM `159.138.244.247`. Since 2026-12-15 it only runs `prompify-forward` (nginx `stream` passthrough of 80/443 to the GCP IP, config `/root/forward.conf`) for clients still resolving the old A record. Its app, cron, backup, nginx and certbot are stopped. To be stopped ~2 days after the NameSilo change (done 2026-12-15), deleted ~a week later |
| Object storage | Moving from Huawei OBS `prompify-snapshots` to GCS bucket **`prompify-snaps`** (asia-southeast1, uniform access, CORS = the OBS rules) through its S3-compatible API with an HMAC key (`S3_ENDPOINT=https://storage.googleapis.com`, `S3_REGION=us-east-1`). The OBS settings are kept in `.env.obs-backup` on the VM for rollback. Copy tool: rclone from rclone.org (Ubuntu's 1.60 does not know the GCS provider and every upload fails with `InvalidArgument`); remotes `obs` and `gcs` in `/root/.config/rclone/rclone.conf` hold keys |
| Backups | `BACKUP_PREFIX=backups-gcp` in the VM's `.env`. Huawei's history stays under `backups/` in OBS and was not copied |
| Repo path | `~/prompifyChulaDev` (root's home, so `/root/prompifyChulaDev`) |
| Deployed branch | local **`EulerOS`**, reset onto `origin/feat/persistence-on-euleros` |
| Remote | `github.com/markueno/prompifyChulaDev`. Found **public** on 2026-12-11 (an anonymous clone worked); only markueno can make it private. Servers clone over HTTPS with no saved credentials |
| Postgres | container `prompify-postgres`, db `prompify`, user `prompify_user` |
| DB volume | `prompifychuladev_postgres_data` |

`origin/EulerOS` is the **pre-upgrade rollback branch**. Local `EulerOS` is only a deploy pointer
and has moved onto the feature line — **never push `EulerOS` to origin**, or the rollback target is
destroyed.

**Containers**

| Container | Image | Role |
|---|---|---|
| `prompify-app` | `bolt-ai:production` | compiled Node server, bound to `127.0.0.1:5173` |
| `prompify-postgres` | `postgres:15-alpine` | platform + runtime app data |
| `prompify-redis` | `redis:7-alpine` | declared, unused by app code |
| `prompify-nginx` | `nginx:alpine` | TLS termination, reverse proxy |
| `prompify-certbot-dev` | `certbot/certbot:latest` | Let's Encrypt renewal loop |
| `prompify-backup` | `postgres:15-alpine` | WAL archiving, pg_dump, basebackup |
| `prompify-cron` | `curlimages/curl:latest` | sleep-check, GC, inactivity nudges |

The app binds to `127.0.0.1` only — nginx is the sole public path.

A planned server migration is expected; section 14 has the checklist.

---

## 3. Local development

**Prerequisites:** Docker Desktop or Docker Engine + Compose; at least one AI provider key; a
Netlify token for deploy testing; optionally a GitHub org for code push.

### Docker Compose (primary)

```bash
docker compose -f docker-compose.prod.yaml --profile production up --build --force-recreate
```

- direct: `http://localhost:5173`
- via nginx: `https://localhost` (if certs are configured)

Every compose command needs `--profile production`. It is not set via `COMPOSE_PROFILES`.

### Without Docker

```bash
pnpm install
pnpm run build          # required before `node server.js` — see below
pnpm run dev            # or this, for the Vite dev server
```

`node server.js` imports `./build/server/index.js` at runtime, so it fails outright if `build/` is
absent. `build/` is gitignored and was deleted from this working tree on 2026-10-26; run
`pnpm run build` to recreate it. The Vite dev server (`pnpm run dev`) does not need it.

### Scripts

```bash
pnpm run dev                   # Vite dev server on :5173
pnpm run build                 # remix vite:build
pnpm run typecheck             # tsc
pnpm run lint                  # eslint
pnpm run lint:fix              # eslint --fix + prettier
pnpm run test                  # vitest --run
pnpm run test:watch            # vitest
pnpm run test:db               # database connectivity check
pnpm run test:framework-fixes  # scripts/test-framework-fixes.js
pnpm run clean                 # scripts/clean.js
pnpm run sync:backup           # scripts/daily-sync.js
pnpm run setup:cron            # scripts/setup-cron.sh — see the warning in section 14
pnpm run typegen               # wrangler types (Cloudflare leftover)
```

### Useful container commands

```bash
docker logs prompify-app -f
docker exec -it prompify-postgres psql -U prompify_user -d prompify
```

**Never** run `down -v` against prod — the Postgres image would re-run `schema.sql` on a fresh
empty volume.

### Known local gotchas

- A different project's Postgres may squat port 5432; the local `prompify-postgres` container has
  been dead since a broken bind mount. Local dev typically points at a separately started Postgres.
- The pre-commit hook has failed historically on `tsc` and prettier. If commits pass suspiciously
  fast, check whether the hook is being bypassed.

---

## 4. Environment variables

`.env.example` is the source of truth for names and the only env file that should ever be tracked.
`.gitignore` has a catch-all `*.env` plus `.dev.vars`/`*.vars`, so a stray `staging.env` or
`prod.env` cannot be committed by `git add -A`.

```bash
cp .env.example .env
```

### Core

```env
NODE_ENV=production
PORT=5173
DATABASE_TYPE=postgresql
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/prompify
POSTGRES_DB=prompify
POSTGRES_USER=prompify_user
POSTGRES_PASSWORD=
REDIS_PASSWORD=                # compose requires it even though app code never reads Redis

JWT_SECRET=                    # long random string; fail-closed, no fallback
AUTH_DISABLED=false            # MUST be false in prod
CRON_SECRET=                   # bearer token for /api/cron/*
DATA_API_SECRET=               # signs runtime data-proxy tokens; falls back to JWT_SECRET
```

A password containing `@` works inside `DATABASE_URL` because node-postgres splits at the last `@`.

### AI provider

```env
DASHSCOPE_API_KEY=             # Qwen — the live provider
DASHSCOPE_API_BASE_URL=
DISABLE_DYNAMIC_MODELS=true
DEFAULT_NUM_CTX=
```

Other providers exist in `.env.example` but are unused in prod: `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `OPEN_ROUTER_API_KEY`, `XAI_API_KEY`, `GROQ_API_KEY`,
`GOOGLE_GENERATIVE_AI_API_KEY`, `MISTRAL_API_KEY`, `COHERE_API_KEY`, `DEEPSEEK_API_KEY`,
`PERPLEXITY_API_KEY`, `TOGETHER_API_KEY` / `TOGETHER_API_BASE_URL`, `HYPERBOLIC_API_KEY` /
`HYPERBOLIC_API_BASE_URL`, `LMSTUDIO_API_BASE_URL`, `OLLAMA_API_BASE_URL`,
`OPENAI_LIKE_API_KEY` / `OPENAI_LIKE_API_BASE_URL`, `AWS_BEDROCK_CONFIG`.

### Snapshots and object storage

```env
SNAPSHOTS_ENABLED=true
VITE_SNAPSHOTS_ENABLED=true    # baked in at Docker BUILD time, not runtime
S3_ENDPOINT=
S3_BUCKET=prompify-snapshots
S3_REGION=
S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=
```

`VITE_`-prefixed variables are inlined into the client bundle at build time. **Never put a secret
behind a `VITE_` name** — it ships to every browser. This was a real finding once
(`VITE_AUTH_DISABLED`).

### Email, billing, integrations

```env
RESEND_API_KEY=                # see section 10
FROM_EMAIL=noreply@prompify.com
FROM_NAME=Prompify
EMAIL_VERIFICATION_REQUIRED=true

STRIPE_SECRET_KEY=             # see section 11
STRIPE_WEBHOOK_SECRET=
STRIPE_PRICE_<TIER>_<MONTHLY|ANNUAL>=

SUPABASE_URL=                  # per-app database provisioning
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=     # highest-privilege secret in the file — see section 13

KOOGALLERY_ENABLED=
KOOGALLERY_ACCESS_ID=
KOOGALLERY_ACCESS_KEY=         # HMAC-SHA256 marketplace callbacks
KOOGALLERY_API_BASE_URL=https://api.koogallery.com

GITHUB_TOKEN=                  # server-side, for api.github-template
```

### URLs and client flags

```env
APP_URL=https://www.prompify.com     # email links, Stripe redirects, email logo host
SITE_URL=
PROMPIFY_PUBLIC_URL=
VITE_LOG_LEVEL=debug
VITE_HIDE_SETTINGS= / VITE_HIDE_GIT_CLONE= / VITE_HIDE_IMPORT_CHAT= / VITE_HIDE_IMPORT_FOLDER=
VITE_DISABLE_FRAMEWORK= / VITE_DISABLE_DATABASE= / VITE_DISABLE_CSS_FRAMEWORK= / VITE_DISABLE_LANGUAGE=
VITE_GITHUB_ACCESS_TOKEN= / VITE_GITHUB_TOKEN_TYPE=
```

### Dead variables — delete if still set

Verified absent from `.env.example`, read by nothing:

- `SENDGRID_API_KEY` — SendGrid fully removed; transport is Resend.
- `STRIPE_PRICE_TOPUP_1M` — the customer-facing top-up pack was removed. Admins still grant tokens
  manually from the admin console.
- `STRIPE_PUBLISHABLE_KEY` — checkout is a server-side redirect; no client-side Stripe key exists.

`AUTH_DISABLED=true` is a full-access local bypass that also grants superadmin. It is ignored when
`NODE_ENV=production`, and the app logs a warning if set there.

The app service is declared `env_file: '.env'`, so any new variable in that file reaches the
container with no compose edit. **`up -d` recreates a container and picks up env changes;
`restart` does not.** Always verify with `exec app printenv | grep ...`.

---

## 5. Production deploy

```bash
cd ~/prompifyChulaDev
git log --oneline -1                       # note this — it is the rollback commit
sudo docker compose -f docker-compose.prod.yaml --profile production stop app
git fetch origin && git reset --hard origin/feat/persistence-on-euleros
sudo docker compose -f docker-compose.prod.yaml --profile production up -d --build app
sudo docker compose -f docker-compose.prod.yaml --profile production logs -f app
```

Watch for `listening` and no `relation ... does not exist`. If boot aborts, roll back.

Back up first when a release touches the schema:

```bash
docker exec prompify-postgres pg_dump -U prompify_user -d prompify -Fc -f /tmp/pre-$(date +%F).dump
docker cp prompify-postgres:/tmp/pre-$(date +%F).dump ./
ls -lh pre-*.dump                          # confirm non-zero
```

### Rules

- Every compose command needs `--profile production`.
- **Never remove `postgres_data`. Never `down -v`.**
- Stop **`app` only**. Postgres and Redis stay up.
- Never a bare `up -d` — it starts nginx and certbot too, which can hit Let's Encrypt rate limits.
- `--build` is required. Without it compose reuses the existing `bolt-ai:production` image, because
  the service declares both `image:` and `build:`. This is how a stale runtime survives a "deploy".
- If Docker reports CACHED on the pnpm step when it shouldn't, add `--no-cache`.
- Each deploy leaves ~2 GB of build cache and old image layers. Every month or two:
  `sudo docker builder prune -f && sudo docker image prune -f` (safe: never touches images that
  running containers use). On 2026-12-10 this plus removing three stale `bolt-ai` tags took the
  Huawei disk from 84% to 49%.
- Prod `.env` must have `AUTH_DISABLED=false`. Never copy staging's `.env` over it — staging ran
  with auth disabled and a different database password.
- Changing `JWT_SECRET` logs everyone out.
- Aux services are separate: `up -d cron` and `up -d backup` are untouched by `up -d app`.

### Verify

```bash
sudo docker exec prompify-app node --version    # expect v22.23.4
curl -s http://localhost:5173/api/health
sudo docker exec prompify-postgres psql -U prompify_user -d prompify \
  -c "SELECT to_regclass('codebase_versions'), to_regclass('codebase_blobs'), to_regclass('app_tables');"
```

Any `NULL` from that last query means a partially-migrated database — read section 6.

Then on https://www.prompify.com: log in (nobody should be forced to re-auth), existing chats load,
generation streams, edit a file then save then hard refresh and the edit survives (this exercises
snapshots, OBS and CORS), and version history lists and restores.

### Rollback

```bash
sudo docker compose -f docker-compose.prod.yaml --profile production stop app
git reset --hard <commit from step 1>
sudo docker compose -f docker-compose.prod.yaml --profile production up -d --build app
```

Data is untouched — the volume is never removed. Restore from a dump only if data looks corrupt.

### TLS certificates

Let's Encrypt via the certbot container, webroot challenge. Current cert was issued 2026-10-18 and
expires **2027-01-16**.

**OPS-1 — fixed, not yet proven.** nginx caches certificates in memory, and certbot renews without
a `--deploy-hook`, so a renewed cert used to stay unserved until something reloaded nginx. Since
commit `19de558` (deployed to the VM 2026-11-13) the nginx service in `docker-compose.prod.yaml`
reloads itself every 6 hours.

Still to confirm: renewal is due around **2026-12-17**. After that date, run the check below; the
served `notAfter` must match the one on disk. If they differ, the reload loop is not running and the
site hard-fails on **2027-01-16**. "The dates match today" before the renewal proves nothing.

Check what is served versus what is on disk:

```bash
openssl s_client -connect www.prompify.com:443 -servername www.prompify.com </dev/null 2>/dev/null \
  | openssl x509 -noout -dates -issuer
sudo docker exec prompify-nginx cat /etc/letsencrypt/live/prompify.com/cert.pem \
  | openssl x509 -noout -dates -issuer
```

Differing `notAfter` values mean renewal works but the reload does not. Manual reload:

```bash
sudo docker exec prompify-nginx nginx -t && sudo docker exec prompify-nginx nginx -s reload
```

Two traps in the cert scripts:

- `scripts/renew-certbot.sh` calls `docker-compose` (v1, hyphen) with no `sudo`, which does not
  match this VM. Run `which docker-compose` before scheduling it, or it fails silently from cron.
- `scripts/init-certbot.sh` patches `nginx-ecs.conf`, but compose mounts `nginx-prod.conf`. It
  works only because the domain is hardcoded in the mounted file, and will silently do nothing if
  the domain ever changes.

`ssl_prompifycom/` is still bind-mounted by `docker-compose.prod.yaml:250` but now holds only a
`.gitkeep`. The previously committed cert and private key were removed on 2026-10-26; the key was
already rotated out of use. The `ssl_certificate` lines referencing it in `nginx-prod.conf` are
commented out.

### Backups

Three layers (`scripts/backup-runner.sh`, container `prompify-backup`): WAL archiving to OBS every
60s, `pg_dump` daily, `pg_basebackup` weekly, each with retention. If the backup container dies,
WAL segments accumulate harmlessly on a shared volume without affecting Postgres.

A backup you have never restored is a hypothesis, not a backup — see section 14.

---

## 6. Schema changes — read before adding a column

This is the highest-value operational section in this document. The naive summary — "migrations
are idempotent and run automatically on boot" — **is wrong on prod**, and believing it has already
caused two production outages.

### How it is supposed to work

`schema.sql` is the single source of truth, inlined at build time via a Vite `?raw` import and
applied by `createPostgresTables()` in `app/lib/database-postgresql.ts`. It is applied two ways:

1. the Postgres image runs it on a **fresh volume** (`/docker-entrypoint-initdb.d/schema.sql`);
2. the app runs it on **every startup** via `ensurePostgresReady()`.

Every statement is written to be idempotent: `CREATE TABLE IF NOT EXISTS`,
`INSERT ... ON CONFLICT`, plus 15 explicit `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`. A
`schema_migrations` table records one-off migrations, guarded by
`IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE name = '...')`.

### How it actually behaves

Two things break the guarantee:

1. **`createPostgresTables()` aborts partway through on prod.** The documented cause is a
   `project_id` foreign-key migration that fails on orphan chats. Everything *after* the failing
   statement never runs. `ensurePostgresReady()` memoizes the promise and rethrows, so the failure
   is also easy to miss.
2. **Not every database entry point runs migrations at all.** `getPostgresPool()` — used by the
   version-save path, `api.data.*` and `api.import-data` — does **not** call
   `createPostgresTables()`. Only `getPostgresDatabase()` does.

The observed consequences, both real incidents:

- the `change_summary` column was never added, so **every version save 500'd** with
  `column change_summary does not exist`;
- `app_tables` did not exist, so **every data route 500'd** with
  `relation app_tables does not exist`.

### The current workaround

Two lazy, self-contained "ensure" functions run once per process on the *same pool* their caller
uses:

- `ensureCodebaseVersionSchema()` — creates the two codebase tables, the `change_summary` and
  `message_id` columns, and the indexes.
- `ensureAppTablesSchema()` — creates the `app_tables` registry plus its indexes and the
  `category` / `workspace_type` / `workspace_id` columns.

Both are `IF NOT EXISTS` throughout and log-and-retry on failure.

### What this means for you

- **Adding a column late in `schema.sql` is not enough.** On an existing prod database it may never
  be applied, because the function can abort before reaching it. Add an explicit
  `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, and if the column is read by a path that uses
  `getPostgresPool()`, add it to that path's `ensure...Schema()` too.
- **After any schema release, verify on prod** with the `to_regclass` query in section 5 and a
  direct `\d <table>` on the changed table. Do not trust a clean boot log.
- **The real fix is to make `createPostgresTables()` complete.** Clean up the orphan chats, or make
  the FK migration tolerant, so the function runs to the end. Until then every new column carries
  this hazard and the ensure-function workaround keeps growing. This is the top item in section 15.

`archive/PROMPIFY-INTERNAL-DOCS.md` section 5 covers the same hazard from the original author's
perspective.

---

## 7. Architecture

```
User (browser)
    |-- Structured prompt wizard (6 questions -> system prompt)
    |-- AI IDE - WebContainer (Node via WASM)
    |     |-- CodeMirror 6 editor
    |     |-- xterm.js terminal
    |     \-- live preview (iframe)
    \-- Deploy -> Netlify, code pushed to a GitHub repo
                   \-- app appears in /c/{company-slug}
```

```
nginx (443/80)
  \-- app (Remix, 127.0.0.1:5173)
        |-- postgres (15)
        |-- redis (7, unused)
        \-- cron -> /api/cron/* on a schedule
```

The request lifecycle, snapshot save/restore path, rewind flow and the full prompt-to-files flow
are documented in `archive/PROMPIFY-INTERNAL-DOCS.md` sections 3 and 4, and
`archive/ARCHITECTURE-v2.md` Parts 3 to 6. Read those before changing persistence.

### Snapshots (content-addressed)

Three-tier restore in `app/lib/snapshots/loadSnapshot.ts`: IndexedDB cache, then server manifest
plus blob download, then message replay. Saves are debounced 1s in `scheduleSnapshot.ts`, with a
`pagehide`/`visibilitychange` flush and a session-token stale-cache bypass so a cache from a
previous page session is not trusted.

Streaming persistence is throttled. `storeMessageHistory` used to `JSON.stringify` the entire
message array roughly 20 times a second during streaming, which froze the page. It now writes every
2s while loading, and always at turn end.

### Cross-origin isolation (fragile, easy to break)

WebContainer needs `crossOriginIsolated === true`, which requires COOP/COEP on **every** response.
`server.js` sets `Cross-Origin-Embedder-Policy: require-corp`,
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: cross-origin` on all
responses; `entry.server.tsx` also sets them on documents (same values, so the later `setHeader` is
a harmless overwrite).

**Do not add these headers in nginx.** `add_header` *appends*, producing duplicates, and browsers
treat a duplicated COOP/COEP as invalid → the policy falls back to `unsafe-none` →
`crossOriginIsolated === false` → WebContainer and `SharedArrayBuffer` die behind the proxy. The
comments in `nginx-prod.conf` say this; they are load-bearing.

The same file carves `/api/data/` out of the `location /` block for an analogous reason: the app is
the sole CORS authority there, and the blanket `Access-Control-Allow-Origin *` would produce two
`Access-Control-Allow-Origin` values, which browsers reject.

### Mobile

WebContainer cannot run on mobile — it needs `SharedArrayBuffer` and cross-origin isolation, and
StackBlitz does not support mobile browsers (iOS Safari in particular). This is a hard platform
limit, not a CSS problem.

| Works on a phone | Cannot work, ever |
|---|---|
| Landing, signup, pricing, billing | Workbench: editor, terminal, preview |
| Chatting with the AI | Anything WebContainer-backed |
| Viewing a deployed preview link | |

The interstitial is built (`WorkbenchUnavailable.tsx`, gated at `useViewport(640)`). Do not invest
in making the workbench responsive; keep the landing, auth and billing funnel solid instead — that
is the acquisition path, and people click marketing links on phones constantly.

---

## 8. Data model

Two concerns share one Postgres instance: **platform data** (users, chats, projects, billing) and
**runtime app data** (the tables generated apps read and write).

### Platform tables

All 32 tables defined in `schema.sql` (`chat_thumbnails` added 2026-12-03, local only so far —
it is also created lazily by `ensureThumbnailTable()` because `schema.sql` can stop partway on prod,
see section 6):

| Area | Tables |
|---|---|
| Identity | `users`, `user_sessions`, `user_activity` |
| Projects & chats | `projects`, `project_members`, `chats`, `chat_members`, `chat_invitations`, `prompts` |
| Companies | `companies`, `company_members`, `company_invitations`, `company_invite_codes`, `audit_logs` |
| Billing | `subscriptions`, `subscription_tiers`, `payments`, `token_usage`, `token_balances`, `token_consumption_allocations` |
| Persistence | `codebase_versions`, `codebase_blobs`, `chat_thumbnails` |
| Runtime data | `app_tables`, `workspace_brand_context` |
| Deployment | `app_deployments` |
| Marketplace | `koogallery_instances`, `koogallery_logs` |
| Ops | `email_logs`, `rate_limits`, `contact_submissions`, `schema_migrations` |

Phase-2 `projects` columns: `company_id`, `status` (`draft|building|active|sleeping|failed`),
`runtime_type` (`static|worker|container`), `github_repo`, `deploy_url`, `last_active_at`,
`build_logs`.

### Runtime app data — isolation

Schema-per-workspace, not per-app:

- **Personal** tables live in `usr_<userId>` — owner only.
- **Company** tables live in `cmp_<companyId>` — all company members read and write.
- Each table gets a chat-scoped physical name via `physicalNameFor(tableName, chatId)`, so two
  projects using the same logical name never collide.
- `app_tables` tags each row with `workspace_type` (`personal|company`), `workspace_id`,
  `category` (`master|transactional`), and a `columns` JSONB carrying soft FK `references`.
- A project's workspace is **fixed at creation** — copy to move, never migrate.

Isolation layers, strongest first:

1. schema namespace (`usr_` / `cmp_`)
2. server-side checks — `getChatById` for chat access, `getCompanyMember` for company membership
3. registry scoping — `getRegisteredTable(chatId, logicalName)` requires the table to belong to
   this chat
4. `SET LOCAL statement_timeout = 5s` plus row caps on the proxy

`runAppQueryInSchema` is the migratability hook: a different backend (Neon, RLS, multi-DB) can be
swapped in behind it without touching callers. At current scale (~150 schemas) the per-schema model
has years of headroom; `data/DBProposal.md` evaluates twelve alternatives and recommends Neon
per-project if scale ever demands it.

### Master vs transactional

`app_tables.category` is `master` (reference data such as users or products) or `transactional`
(events and records such as orders or messages). Master data may be personal or company-shared.
Only company admins can create master tables in a company workspace. The Data panel groups tables
into Master / Transactional / Uncategorized.

### Foreign keys

Soft FKs are shipped: `columns[].references = { table, column }` in the columns JSONB, with the
Data panel rendering a parent-row dropdown in the add/edit modal. Strict database `FOREIGN KEY`
constraints and FK-aware seeding are deferred — see section 15.

---

## 9. API reference

68 route modules under `app/routes/api.*`. Grouped below; names map to files as
`api.<name>.ts`.

### Auth — public by design, rate-limited
`auth.login` · `auth.register` · `auth.logout` · `auth.verify` · `auth.forgot-password` ·
`auth.reset-password` · `auth.change-password`

### AI, generation, deployment
| Route | Notes |
|---|---|
| `chat`, `chat.$id` | streams generation (SSE); `requireAuth` |
| `llmcall` | direct LLM call; `requireAuth` |
| `enhancer` | prompt enhancement; `requireAuth` |
| `review` | `requireAuth` |
| `generate-context`, `workspace-context` | brand/workspace context extraction — the user-supplied-URL fetch path guarded by `safe-fetch.server.ts` |
| `models`, `models.$provider` | provider/model listing |
| `deploy` | Netlify deploy; `requireAuth` |
| `github.push` | **orphaned — zero call sites**; the live push runs in the browser |
| `github-template` | uses the server `GITHUB_TOKEN` |
| `git-proxy.$` | `requireAuth`; host allowlist + private-IP blocklist; strips `cookie`/`authorization` upstream |
| `update` | **superadmin-only shell-out — see section 12** |

### Runtime data proxy
`data.$chatId.$resource` (GET/POST/PATCH/DELETE) · `data.$chatId.$resource.seed` ·
`data.$chatId.$resource.generate` · `data.$chatId.schema` · `data.token` · `import-data`

### Snapshots and versions
`snapshots.upload-url` · `snapshots.dedup` · `chats.$id.version` · `chats.$id.version.$n` ·
`chats.$id.version.latest` · `chats.$id.versions` · `chats.$id.rollback`

### Chats, sharing, companies
`chats` · `chats.$id.members` · `chats.$id.invite` · `chats.$id.invitations` ·
`chats.$id.prompts` · `chats.$id.thumbnail` (GET: any project role; POST: `canBuildInProject`,
JPEG data URL ≤ 400 KB, magic bytes checked) · `invitations` · `invitations.$id.accept` · `companies` ·
`companies.$id.members` · `companies.$id.invite` · `companies.$id.invite-code` ·
`companies.$id.leave` · `companies.join`

### App lifecycle and cron
`apps.$id.wake` · `apps.$id.sleep` · `cron.sleep-check` · `cron.gc` · `cron.inactivity`

Cron routes require `Authorization: Bearer $CRON_SECRET`, compared with
`crypto.timingSafeEqual`.

### Billing
`billing.checkout` · `billing.portal` · `billing.webhook` (HMAC signature verified)

### Supabase provisioning
`supabase.config` · `supabase.schema`

### Marketplace (Huawei KooGallery)
`koogallery.create-instance` · `koogallery.query-instance` · `koogallery.update-instance` ·
`koogallery.update-instance-status` · `koogallery.upgrade-instance` ·
`koogallery.release-instance`

HMAC-SHA256 signed, timing-safe compare. Nginx also exposes `/saasproduce` as the SaaS 2.0
endpoint. Nonce replay protection is still open (M-3).

### Ops
`health` · `metrics` · `contact` (public, sanitized and length-capped) · `admin.users`

### Pages
`_index` · `about` · `app`, `app._index`, `app.overview`, `app.pricing`, `app.settings`,
`app.admin`, `app.data`, `app.workspace` · `auth.*` · `c.$slug._index`, `c.$slug.settings` ·
`company.new` · `chat.$id` · `projects.$projectId.chats.$id` · `git` · `invite.accept` ·
`join.$code` · `webcontainer.preview.$id` · `saasproduce` · `robots.txt` · `sitemap.xml` ·
`env-config.js`

**There is no global auth middleware.** Authorization is per-route. Every new route must opt in
explicitly — see section 13.

---

## 10. Email — Resend

Email is **built**; what follows is configuration. `app/lib/email.ts` is a dependency-free Resend
client — there is no `resend` package to install. SendGrid has been removed entirely.

| Template | Fires when |
|---|---|
| Verification | account registered |
| Welcome | verification link clicked |
| Password reset | reset requested |
| Invitation | someone invited to a project |
| Inactivity nudge | 30 days idle, again at 60 |

Email stays inert until `RESEND_API_KEY` is set — every template logs to the console instead of
sending. Nothing breaks; people simply never receive mail.

### Setup

1. resend.com, then **Domains → Add Domain → `prompify.com`**. Add the printed MX and two TXT
   records (SPF, DKIM) at the DNS host, then **Verify**. Until it reads *Verified*, every send from
   `noreply@prompify.com` is refused with a 403. Start here, not last — propagation can take hours.
2. Do **not** work around a pending domain with Resend's shared `onboarding@resend.dev`. It only
   delivers to your own account address, so it looks like it works for you and silently fails for
   every real customer.
3. **API Keys → Create API Key**, permission *Sending access*. The `re_...` value is shown once.
4. Test the credentials before touching the app:
   ```bash
   RESEND_API_KEY=re_... FROM_EMAIL=noreply@prompify.com ./scripts/test-resend.sh you@example.com
   ```
   The app fails soft on email — a refused send is logged and the request carries on — so a bad key
   is otherwise invisible until someone reports never getting a verification link. A 401 or 403 here
   means the key is wrong or the domain is not verified.
5. Walk the signup path and assert against `email_logs`, not the Resend UI:
   ```sql
   SELECT email_type, delivered, error_message, sent_at
   FROM email_logs WHERE user_id = '<userId>' ORDER BY sent_at;
   ```
   Expect `verification / true`, then a second row `welcome / true` after clicking the link.
   `delivered = false` carries Resend's reason. Re-clicking a used link must **not** produce a
   second welcome row.
6. Go live: back up `.env` first (`cp .env .env.bak.$(date +%F)`), add the three variables, delete
   `SENDGRID_API_KEY`, deploy per section 5, then recreate **both** `app` and `cron` — the cron
   service carries the nightly schedule and `up -d app` does not touch it. Confirm:
   ```bash
   sudo docker compose -f docker-compose.prod.yaml --profile production exec app printenv | grep -E 'RESEND|FROM_'
   ```

### Deliverability

A brand-new sending domain has no reputation, so early mail lands in spam more often. Two existing
design choices protect it and should be left alone: the welcome mail is sent *after* verification,
so only confirmed addresses are ever mailed; and the inactivity job only selects
`is_verified = TRUE` and stops after two nudges. Add DMARC once DKIM and SPF verify.

### Inactivity nudges

The cron container calls the endpoint nightly at about 04:45 UTC and runs **dry-run by default** —
it mails real customers, so sending is an explicit choice.

```bash
curl -s -X POST http://localhost:5173/api/cron/inactivity \
  -H "Authorization: Bearer $CRON_SECRET" | jq
```

`due` is how many people would be mailed on the first run — and the first run is the entire
backlog, not the daily trickle. Hundreds at once on a domain verified last week is exactly how a
domain gets marked as a spam source. Cross-check before switching it on:

```sql
SELECT COUNT(*) FROM users
WHERE is_verified = TRUE
  AND COALESCE(last_login, created_at) < NOW() - INTERVAL '30 days';
```

Ramp with `?apply=true&limit=50` for a few days, watching bounce and complaint rates, before
letting the nightly job send unlimited. `more: true` means the batch saturated and a backlog
remains. To go live, add `?apply=true` to the inactivity line in `docker-compose.prod.yaml` and
recreate `cron`.

Thresholds are constants in `app/lib/engagement/inactivity.server.ts`: `INACTIVITY_DAYS` (30, with
the second nudge a further 30 days later) and `MAX_INACTIVITY_NUDGES` (2). Signing in resets the
clock. Raising the cap mails dormant mailboxes indefinitely — it exists on purpose.

**Kill switch:** empty `RESEND_API_KEY` and recreate. All sending stops immediately, every template
falls back to logging, no code change and no broken request paths.

---

## 11. Billing — Stripe

Billing is **built**. `app/lib/billing/stripe.server.ts` is a dependency-free Stripe client — no
`stripe` package. It covers checkout, the billing portal, webhook signature verification,
company-scoped subscriptions and token grants. Tiers are seeded in `schema.sql` with ids matching
`app/lib/billing/plans.ts`.

Billing stays inert until `STRIPE_SECRET_KEY` is set — `/api/billing/checkout` returns 503 and the
pricing page says billing is not configured.

### Naming

`STRIPE_PRICE_PRO_MONTHLY` from the business side is `STRIPE_PRICE_BUILDER_MONTHLY` in code — same
plan. Builder is the $8/mo tier, and six other tiers already follow
`STRIPE_PRICE_<TIER>_<INTERVAL>`, so the variable is renamed rather than the code.

### Tier map

| Stripe product | tierId | Monthly var | Annual var | `plans.ts` |
|---|---|---|---|---|
| Builder | `tier_builder` | `STRIPE_PRICE_BUILDER_MONTHLY` | `..._ANNUAL` | $8 / $72 |
| Innovator | `tier_innovator` | `STRIPE_PRICE_INNOVATOR_MONTHLY` | `..._ANNUAL` | $19 / $192 |
| Team | `tier_team` | `STRIPE_PRICE_TEAM_MONTHLY` | `..._ANNUAL` | $129 / $1,260 |
| Business | `tier_business` | `STRIPE_PRICE_BUSINESS_MONTHLY` | `..._ANNUAL` | $349 / $3,480 |
| Scale | `tier_scale` | `STRIPE_PRICE_SCALE_MONTHLY` | `..._ANNUAL` | $749 / $7,500 |

`tier_trial` (free) has no Stripe price and must never get one — it is the 3-prompt trial granted
in-app at signup and is never rendered as a purchasable card.

Annual totals are **not** a clean multiple of monthly. They are `priceAnnualPerMonthCents × 12`,
using the printable headline per-month figure ($6, $16, $105, $290, $625) rather than the $6.67 a
10× annual total would produce. **The Stripe annual price must equal the total in this table.**
`plans.spec.ts` only enforces that the card's own two numbers agree with each other; nothing can
check them against Stripe, so a divergence means the page advertises one figure and the card is
debited another.

Every tier resolves its price id from an env var at request time (`resolvePriceId`,
`stripe.server.ts:163`), so enabling a plan means setting its variable and recreating the
container — no code change. A tier with no price id cannot be purchased and the pricing page hides
it.

### Two properties that decide whether a price id works at all

- **Mode.** Price ids are scoped to test or live mode. A `sk_live_` key with a test-mode `price_`
  id fails at checkout with a raw Stripe API error, not a graceful message. The id itself does not
  say which mode it belongs to — confirm with whoever sent it.
- **Interval.** A price is created as monthly *or* yearly recurring; the same id cannot serve both.
  `_MONTHLY` and `_ANNUAL` must come from two different Stripe prices on the same product.

### Test mode first

1. Test mode, product **Builder**, recurring $8/month, copy the price id.
2. Set `STRIPE_SECRET_KEY=sk_test_...`, `STRIPE_PRICE_BUILDER_MONTHLY=price_...`,
   `APP_URL=http://localhost:5173`.
3. `stripe listen --forward-to localhost:5173/api/billing/webhook`, then put the printed
   `whsec_...` into `STRIPE_WEBHOOK_SECRET` and restart. **This secret differs between test and
   live mode** — swapping keys later without swapping it fails every webhook on signature.
4. Buy with card `4242 4242 4242 4242`, any future expiry, any CVC.
5. Assert against the database, not the Stripe UI:
   ```sql
   SELECT company_id, tier_id, status, stripe_subscription_id
   FROM subscriptions WHERE company_id = 'cmp_personal_<userId>';
   -- expect tier_builder / active / sub_...

   SELECT source, tokens_allocated, tokens_used, effective_end
   FROM token_balances WHERE company_id = 'cmp_personal_<userId>' ORDER BY created_at DESC;
   -- expect a 'tier' row of 1000000 tokens
   ```
   The `stripe listen` terminal should show `checkout.session.completed` and `invoice.paid` both
   returning 200. A 400 is almost always a stale `STRIPE_WEBHOOK_SECRET`.
6. Cancel in the dashboard — `customer.subscription.deleted` should drop the account to
   `tier_trial` and expire the tier balance. Historical top-up balances survive by design.
7. `/api/billing/portal` should open Stripe's hosted portal.

### Go live

1. Recreate the product and price in **live mode**; copy the live `price_...`.
2. Developers → Webhooks → **Add endpoint** `https://www.prompify.com/api/billing/webhook`, events
   `checkout.session.completed`, `invoice.paid`, `invoice.payment_succeeded`,
   `customer.subscription.updated`, `customer.subscription.deleted`. Its signing secret is the
   **live** `STRIPE_WEBHOOK_SECRET` — not the one `stripe listen` printed.
3. Add the live keys to prod `.env`, backing it up first. No compose edit is needed.
4. Recreate the app container, then confirm it actually sees them:
   ```bash
   docker compose -f docker-compose.prod.yaml exec app printenv | grep STRIPE_PRICE | sort
   ```
   Expect ten lines with non-empty `price_` values.
5. Do exactly one real $8 Builder purchase, run the step-5 queries against prod, then refund it.
6. Confirm all deliveries show 200 under Developers → Webhooks.

**Set both intervals per tier, or neither.** The pricing page shows a plan when *either* interval
resolves, but the Annual toggle then sends `interval: 'year'` to checkout, which returns 400
*"No Stripe price configured for X (year)"*. A monthly-only tier is a visible dead end.

Refunding does **not** revoke granted tokens. That is deliberate, but a test purchase on a big tier
hands out real allocation — test on Builder only.

On the pricing page, the **User** toggle shows Builder, Innovator and Team; **Enterprise** shows
Business and Scale. The free trial appears on neither.

### Troubleshooting

| Symptom | Cause |
|---|---|
| Checkout returns 503 | `STRIPE_SECRET_KEY` not set in the running container |
| "Plan is not available" | that tier's `STRIPE_PRICE_*` is empty, or holds a test id in live mode |
| Webhook 400 | `STRIPE_WEBHOOK_SECRET` does not match the endpoint sending the event |
| Payment succeeds, no tokens | webhook never arrived — check public reachability and 200s |
| Tokens granted twice | should not happen; grants are idempotent on the Stripe invoice id |
| "No such price" | test-mode price id with a live secret key, or vice versa |
| Tier right, grant wrong | `plans.ts` and the `subscription_tiers` seed disagree; grants read `plans.ts` |
| Tier missing from pricing page | neither price var resolved — re-run the `printenv` check |
| "No price configured for X (year)" | `_MONTHLY` set, `_ANNUAL` empty |

Rollback: restore `.env.bak.<date>` and recreate the app container. Emptying a `STRIPE_PRICE_*`
removes that plan from the pricing page without affecting anyone already subscribed — existing
subscriptions keep renewing and keep granting tokens, because `invoice.paid` falls back to the
subscription's `tierId` metadata when the price id no longer maps.

---

## 12. Security status

Two audits inform this section: a forensic audit on 2026-06-26 with remediation on 2026-07-17
(`archive/SECURITY_NOW.md`), and a read-only audit on 2026-10-26 prompted by the October 2026
"Black October" disclosures.

### Posture

- **AuthN** — JWT in an `HttpOnly; SameSite=Strict; Secure` cookie, server-side session table keyed
  by `sha256(token)`, bcrypt password hashes. Fail-closed: no secret, no boot.
- **AuthZ** — per-route `requireAuth` / `requireSuperadmin` plus ownership SQL. **No global
  middleware.**
- **Rate limiting** — Postgres-backed (`checkRateLimitPostgres`), not an in-process Map.
- **Crypto** — AES-GCM; `crypto.timingSafeEqual` for secret comparisons.
- **SSRF** — two guards: `app/lib/safe-fetch.server.ts` (`assertPublicHttpUrl`: blocklist, redirect
  re-validation, size and time bounds) for user-supplied URLs, and a host allowlist in
  `api.git-proxy.$.ts`. Both are sound. Neither defeats DNS rebinding.

### October 2026 exposure review

| Incident | Applies? |
|---|---|
| PHP2Shell (CVE-2026-109618/109619) | **No** — no PHP runtime. Shiki ships PHP/Blade grammars for syntax highlighting only |
| LiteLLM 1.107.0 supply chain | **No** — no Python dependencies, no `litellm` anywhere |
| GitLab CVSS 10.0 (CVE-2026-110264) | **No** — GitHub-hosted; self-managed only |
| Railway / Zeabur breaches | **No** — Netlify, own VM, Huawei OBS |
| Node2Shell Brotli RCE (CVE-2026-111497) | **Closed** — prod verified on v22.23.4, a fixed version |
| eMudhra CA key compromise (CVE-2026-111943) | **Indirect** — rebuild anything Go-based on Go 1.26.10+ |

Node2Shell deserves a note. `fetchTextLimited` fetches user-supplied URLs with
`redirect: 'follow'`, which is exactly the documented attack surface (a hostile server replying
`Content-Encoding: br`). The SSRF guard checks *where* you fetch, not *what* comes back, so the
runtime version is the only thing between that path and the bug. Keep the runtime patched.

### `api.update.ts` — correction to the old audit

`archive/SECURITY_NOW.md` records CRIT-3 as "route deleted". **It was not deleted.**
`app/routes/api.update.ts` is 592 lines, still routed, and still shells out to git and pnpm via
`child_process.exec`. It was *hardened*:

- `requireSuperadmin(request, context)` on entry, which 404s a non-superadmin;
- a `SAFE_BRANCH` regex (`/^[A-Za-z0-9._\/-]{1,255}$/`) on the branch name before it is
  interpolated into shell commands.

That is a reasonable guard, and the in-file comments are honest about the history. But it remains
remote command execution by design inside the production container, inherited from bolt.diy, whose
purpose is self-updating from `stackblitz-labs/bolt.diy` upstream — something Prompify never does.
**The recommendation is to delete the route**, not to guard it better. It is residual risk with no
product value, and it is one superadmin credential away from being an RCE.

### Open findings

| ID | Finding | Severity |
|---|---|---|
| DB-1 | `createPostgresTables()` aborts partway on prod; two paths need lazy ensure-functions to compensate. Every new column carries a silent "does not exist" risk | **High** |
| CI-2 | Unpinned `pip install mkdocs-material` in `docs.yaml` with `contents: write` | High |
| CI-3 | CI uses EOL Node 20 in `update-stable.yml` | High |
| CI-4 | Actions pinned to mutable tags. `semantic-pr.yaml` pins a full SHA and is the pattern to copy | Medium |
| OPS-1 | Fixed in `19de558` (6-hourly nginx reload), but unproven until the ~2026-12-17 renewal is seen being served. Deadline 2027-01-16 | Verify |
| SEC-1 | `scripts/daily-sync.js` sets `ssl: { rejectUnauthorized: false }` on both Postgres pools, nightly, over `users` and `user_sessions` | Medium |
| SEC-2 | `app/lib/fetch.ts` sets `rejectUnauthorized: false` — gated to `import.meta.env.DEV` and imported nowhere. Dead code, but delete it | Low |
| SEC-3 | Wildcard `Access-Control-Allow-Origin: *` on `location /` and in `api.git-proxy` | Medium |
| SEC-4 | `nginx-prod.conf` cipher list contains non-existent suites (`ECDHE-RSA-AES256-GCM-SHA512`); nginx silently ignores unknown names, so the effective list is narrower than written | Low |
| SEC-5 | `auth_file.txt` — committed Huawei Marketplace ownership token. May still be served for verification; confirm before removing | Low |
| SEC-6 | Secrets in git history — a TLS private key and two database passwords. **All rotated and inert**; history purge still pending | Medium |
| H-1 | Company IDOR — any authed user can edit any company. Deferred; company features not live. Only the POST branch was re-verified in October | High |
| M-3 | KooGallery nonce replay. Timing-safe compare done; nonce tracking deferred | Medium |
| L-4 | Snapshot dedup is an existence oracle | Low |
| — | No CSRF tokens on state-changing routes; `SameSite=Strict` is the only defense. Verified still absent | Medium |

### Closed since the last audit

- **Server API key sent to a user-supplied base URL** — closed 2026-11-16 in `7f8c38a`, deployed.
  `getProviderBaseUrlAndKey` (`base-provider.ts`) used a `baseUrl` from the client's provider
  settings together with the *server's* key, so any user could point a provider at their own host
  and receive the key. The client base URL is now ignored unless `ALLOW_CLIENT_PROVIDER_BASE_URL=true`.
  Found during the November 2026 DashScope key-leak review: the leaked key was shared by several
  products and had been revoked; token usage showed nothing unusual from Prompify, so it is likely
  not the source but cannot be ruled out. Use one key per product from now on.
- **SEC-0 `api.update.ts`** — deleted in `19de558` (2026-11-13), together with
  `scripts/rotate-jwt-secret.js`, which hardcoded a JWT secret (the secret was rotated on the VM;
  the old value remains in history).
- **CI-1** — `update-stable.yml` passes the commit message via `env:` since `19de558`.
- **Node2Shell** — prod runs v22.23.4, verified by `docker exec prompify-app node --version`.
- **The committed TLS private key** — removed from the index and from disk on 2026-10-26. The live
  certificate uses a different key, confirmed by comparing public-key fingerprints against what the
  server actually serves. The old DigiCert cert expired 2026-01-04, so there is nothing to revoke.
  `.gitignore` now has `ssl_prompifycom/*.pem`.
- **The Postgres password published in `README.md`** — the README section is gone and the password
  was rotated. It remains in 23 historical commits and in `docker-compose.dev.yaml`, but is inert.

The 2026-07-17 pass fixed: the `'your-secret-key'` JWT fallback (now fail-closed), seven debug
endpoints leaking env and identity (deleted), unauthenticated paid LLM and deploy endpoints,
Supabase DDL injection, cross-tenant schema access, the `AUTH_DISABLED` mock-admin, an ineffective
in-process rate limit, AES-CBC without a MAC, unhashed reset tokens, and email-existence disclosure
on register.

`archive/SECURITY_NOW.md` Appendix A is stale on **two** points: it lists `api.git-proxy.$.ts` as
having no auth (it now calls `requireAuth` on both `action` and `loader`), and it claims
`api.update.ts` was removed (it was not).

---

## 13. Keep in mind — security

Forward-looking. None of this is on fire; all of it is the kind of thing that becomes a finding if
nobody writes it down.

### Authorization has no safety net

There is no global middleware. A new route with no `requireAuth` is simply public, and nothing in
CI or review catches it. Two consequences worth internalizing:

- **A `withAuth` wrapper is the single highest-leverage security investment in this codebase.** It
  converts "every author must remember" into "opt out deliberately". It has been a deferred P2 item
  since June.
- Until then, treat *adding a route* as a security-relevant change and state its auth posture in
  the PR description. Appendix A in `archive/SECURITY_NOW.md` is the per-route table to keep
  updated.

### CSRF

State-changing routes rely entirely on `SameSite=Strict`. That is genuinely good coverage for
modern browsers, but it is one mechanism, not two, and it breaks down if a cookie is ever relaxed
to `Lax` for a cross-site redirect flow (OAuth, a GitHub App installation callback). **If the
GitHub App work in section 15 proceeds, revisit CSRF at the same time** — that is precisely the
change that would weaken the only defense.

### Supply chain

October 2026 was a supply-chain month, and the lessons map directly onto this repo:

- **Pin by digest, not by tag.** `actions/checkout@v4` is mutable; `semantic-pr.yaml` already pins
  a full SHA and is the model. Same for `pip install` and any base image.
- **A write-capable `GITHUB_TOKEN` plus an unpinned install is the GhostAction pattern.** Audit
  workflow permissions down to least privilege; most jobs need `contents: read`.
- **Secrets in CI are the prize, not the code.** Rotate anything a workflow has touched if a
  runner is ever suspect.
- Consider `pnpm audit` in CI, and Dependabot or Renovate for lockfile hygiene. Two lockfiles
  existed until 2026-10-26; keep it at one.

### Runtime and trust-store cadence

- **Do not let a runtime go EOL again.** Node 20 was EOL and unpatchable when Node2Shell landed;
  the 2026-10-23 bump to 22.23.4 is what closed it. Node 22 is LTS with maintenance into 2027 —
  diary the EOL date and move before it, not after a CVE forces it.
- **eMudhra's lesson is that trust stores are code, not config.** Anything carrying its own CA
  bundle — Go binaries, Python `certifi`, Node's bundled roots, container base images — needs a
  *rebuild* to distrust a compromised intermediate. A config change cannot do it. When a CA is
  distrusted, the question is "what do we ship that embeds a root store?", and the answer includes
  every Go-based tool in the deploy path.
- The same applies in reverse: `rejectUnauthorized: false` (SEC-1) makes every CA compromise
  irrelevant, because verification is already off. Fix those before the next CA incident, not
  during it.

### Secrets

- **Rotation is two steps for Postgres, not one.** Changing `POSTGRES_PASSWORD` in `.env` does
  nothing to an existing volume — that variable is only read on first initialization. Rotation is
  `ALTER USER prompify_user WITH PASSWORD '...'` inside the running container, *then* `.env`
  (`POSTGRES_PASSWORD` **and** `DATABASE_URL`), then `up -d app`. Never `down -v`.
- **`SUPABASE_SERVICE_ROLE_KEY` is the highest-privilege secret in the file** — it bypasses RLS
  entirely. It belongs in prod `.env` only, should never reach a client bundle, and is the first
  thing to rotate if the VM is ever suspect.
- **Never put a secret behind a `VITE_` name.** Those are inlined into the browser bundle at build
  time.
- **A pre-commit secret scanner would have caught the README password.** `gitleaks` or
  `detect-secrets` in the existing Husky hook is a small change that closes a whole class of
  mistake — and this repo has made that mistake twice.
- The history purge (SEC-6) is now hygiene rather than an emergency, but it needs doing before the
  repo is ever made public or shared more widely. Treat "make this repo public" as blocked on it.

### Multi-tenancy

The four isolation layers in section 8 are genuinely well built, but they are *application*
isolation, not database isolation. Everything lives in one Postgres role. If a tenant ever
demands real separation — or a compliance review asks — the answer is `runAppQueryInSchema`, which
is the seam a Neon-per-project or RLS backend drops into. Decide deliberately rather than
discovering the limit under pressure. `data/DBProposal.md` has the analysis.

Also still open: the data proxy's guards do not stop a *generated app* from being written to abuse
its own tenant's data; isolation is between tenants, not between an app and its owner.

---

## 14. Keep in mind — deployment

### The server migration

A move to Google Cloud is planned (late Nov – mid Dec 2026, then prompify.app hosting). Deploy the
current release on the old server first and let it run a few days (section 15, item 0); migrate a
known-good version. Things that travel badly:

- **The OPS-1 reload loop travels with `docker-compose.prod.yaml`** (fixed in `19de558`). On the
  new host, confirm after its first renewal (about 60 days after issuing) that the served cert
  matches the one on disk — see section 5.
- **Issue fresh certificates on the new host.** Do not copy `ssl_prompifycom/` across — that is the
  directory whose private key was public in git. It now holds only a `.gitkeep`, which exists
  solely because compose bind-mounts the path.
- **Path assumptions are wrong in two scripts already.** `scripts/setup-cron.sh` hardcodes
  `/opt/prompify` while the repo lives at `/root/prompifyChulaDev`; `scripts/renew-certbot.sh`
  calls `docker-compose` (v1) where this host uses `docker compose` (v2). Both will be wrong again
  on a new host unless parameterized.
- **`.env` is not in git, by design.** It is the one artifact that must be moved by hand, and the
  only copy of several live secrets. Copy it first, verify with `printenv` in the new container,
  and treat the migration as the moment to rotate anything stale.
- **`DATABASE_URL`, `APP_URL`, `SITE_URL` and `PROMPIFY_PUBLIC_URL`** all encode the current host
  or domain. Grep for the IP `159.138.244.247` before cutover.
- **The migration is the natural time to move `nginx-*.conf` and `docker-compose*.yaml` into a
  `deploy/` directory.** It is deliberately *not* done now: compose and the deploy runbook
  reference them by root-relative path, so moving them mid-flight breaks production for no benefit.
  Do it as part of standing up the new host, where the paths are being rewritten anyway.

### GCP migration plan (written 2026-12-10)

Goal: stand Google Cloud up next to Huawei, test it privately, then switch DNS silently — users and
testers notice nothing. Huawei stays up as a proxy and fallback until GCP has run cleanly for 1–2
weeks.

**What the Huawei inventory showed (2026-12-10):** Ubuntu 24.04, 16 vCPU / 60 GB RAM, but the whole
stack uses ~2 GB (app 125 MB, Postgres 146 MB, Chromium 254 MB). Database 125 MB (45 users, 104
projects, 141 tables; `chats` is 94 MB of it). ~7,000 requests/day. Disk 40 GB at 84%: Docker images
23 GB + build cache 13.5 GB (12 GB reclaimable) — not data. `/root/qa/ssl` is empty;
`/etc/nginx/dhparam.pem` is the only host file compose needs. No host crontab. `uniagentd` is
Huawei's monitoring agent (not needed on GCP). Deployed user apps live on Netlify, not here.

#### Target

| | Choice |
|---|---|
| VM | Compute Engine **e2-standard-2** (2 vCPU, 8 GB). Resizing is a stop/start if builds feel slow |
| Disk | **50 GB balanced persistent disk** (plus `docker builder prune` after deploys) |
| Region | `asia-southeast1` (Singapore). Bangkok (`asia-southeast3`) has no E2/N2D and N4 costs more. VM `e2-standard-2` created 2026-12-11 and kept **stopped** until the migration work, with the static IP `prompify-ip` attached |
| OS | Ubuntu 24.04 LTS (same as Huawei) |
| Network | Static external IP; firewall 80/443 open, 22 from the user's IP only (or IAP) |
| Database | Postgres 15 in Docker, same compose file — Cloud SQL can come later |
| Files | Keep using Huawei OBS (`S3_*` unchanged) at first; move to Cloud Storage later |
| DNS | NameSilo (A records for `prompify.com` and `www`) |

Nothing that names the domain changes: `APP_URL` / `SITE_URL` stay `https://www.prompify.com`, the
Stripe webhook, Resend's DNS records and KooGallery callbacks all use the domain.

#### Phase 0 — on Huawei, now

1. Free disk: `sudo docker builder prune -f` (and `sudo docker image prune -f`).
2. In NameSilo, set the TTL of the `prompify.com` / `www` A records to the lowest allowed (NameSilo's
   minimum may be 3600 s) at least a day before cutover.
3. ~~Find out whether KooGallery is live~~ — **checked 2026-12-10: never used.** No calls to the
   endpoints in 30 days of nginx logs (the only hits were browsers fetching the routes' JS chunks
   under `/assets/`), 0 rows in `koogallery_instances` and `koogallery_logs`. Nothing to carry over;
   the endpoints move with the code and keep working on the domain if a listing is ever activated.

#### Phase 1 — build GCP (no user impact)

1. Project + billing; enable Compute Engine; create the VM, static IP and firewall rules above.
2. Install Docker Engine + compose plugin; add a read-only GitHub deploy key; clone the repo into
   `/root/prompifyChulaDev`; `git checkout -B EulerOS origin/feat/persistence-on-euleros`.
3. Copy from Huawei by `scp` (never through git): `.env`, `/etc/nginx/dhparam.pem`, and the
   Let's Encrypt volume (`prompifychuladev_certbot-etc`, as a tar). Copy the certificate **after**
   the ~2026-12-17 renewal, or again just before cutover. `mkdir -p /root/qa/ssl`.
   Do **not** copy `ssl_prompifycom/` (the leaked key).
4. Rehearse the data move: restore last night's dump into GCP Postgres.
5. Start `postgres redis app chromium nginx` only. **Do not start `backup` or `cron` yet**:
   backup would write WAL into the same OBS prefix as Huawei, and cron would send inactivity
   emails to real users from the copied database.
6. Test privately: add `<GCP IP> prompify.com www.prompify.com` to
   `C:\Windows\System32\drivers\etc\hosts`, then log in, open projects, generate, save, restore a
   version, create a company context. Remove the hosts line afterwards.

#### Phase 2 — cutover (~15 min, quiet hour)

1. Huawei: stop `app`; final `pg_dump`; `scp` it to GCP.
2. GCP: stop `app`; drop + recreate the database; restore the dump; start `app`; check health.
3. Huawei nginx: proxy everything to the GCP IP (same cert on both, `Host` header kept), so anyone
   whose DNS still points at Huawei lands on GCP and its data. (Config to be written at the time.)
4. NameSilo: point both A records at the GCP static IP.
5. GCP: start `backup` and `cron`. Huawei: stop `backup` and `cron`.
6. Watch both nginx logs for 24–48 h; Huawei's traffic should fall to zero.

**Rollback** before step 4: nothing changed — start Huawei `app` again. After step 4: point DNS
back and start Huawei `app`, but data written on GCP since cutover must be dumped back first.

#### Phase 3 — after 1–2 clean weeks

Keep a final dump locally, then delete the Huawei VM. Keep the OBS bucket until Phase 4.

#### Phase 4 — optional, later

Copy OBS to a Cloud Storage bucket (`rclone`), switch the `S3_*` values to Cloud Storage's
S3-compatible endpoint with HMAC keys. Check first that the AWS SDK's default checksum headers are
accepted (may need `requestChecksumCalculation: 'WHEN_REQUIRED'`). The user said project data loss
here is acceptable, so this is low priority.

#### Found along the way

- **Backup retention is broken.** `prune_prefix` in `scripts/backup-runner.sh` uses
  `date -d "-N days"`, which BusyBox `date` rejects (its usage text is in the backup log), so the
  cutoff is empty and **nothing is ever deleted** — old dumps and WAL pile up in OBS. Daily dumps
  themselves succeed (13.5 MB). Fix: `date -u -d "@$(( $(date +%s) - days * 86400 ))" +%Y-%m-%d`.
- Redis still runs unused (see "Redis" below) — the move is a good time to drop it.

### Deploy mechanics worth not relearning

- **`--build` is not optional.** The `app` service declares both `image:` and `build:`, so compose
  silently reuses the existing image without it. A "deploy" that changes nothing is the symptom.
- **`up -d` recreates; `restart` does not.** Env changes need the former. Verify with `printenv`
  rather than assuming.
- **`--profile production` on every command.** Omitting it appears to succeed while touching
  nothing.
- **A bare `up -d` starts nginx and certbot**, which can burn Let's Encrypt rate limits. Always
  name the service.
- **There is no zero-downtime path today.** `stop app` → `up -d --build app` is a visible outage for
  the length of a Docker build, and the build is where failures surface. If uptime starts mattering,
  build the image first (or in CI), then swap — rather than building in the deploy window.

### Things that are not monitored

This is the gap most likely to produce the next incident.

- **Certificate expiry.** OPS-1 would have been caught instantly by an external expiry check. One
  is worth more than the reload fix itself, because it catches the whole class, including a future
  mechanism that breaks differently.
- **Backup restores.** Three backup layers exist and none has a documented restore drill. Restore
  the latest dump into a throwaway database and count rows — quarterly is enough. Until that has
  been done once, recoverability is an assumption.
- **Boot-time schema failures.** `createPostgresTables()` failing partway is invisible in a healthy
  log. The `to_regclass` check in section 5 should be part of every deploy, ideally asserted by
  `/api/health` rather than run by hand.
- **Disk.** WAL archiving, `build/` output and Docker images all grow. `build/` alone was 38 MB
  locally; images accumulate per deploy. `docker image prune` is not scheduled anywhere.
- The app has `/api/metrics` and `/api/health`, but nothing described here consumes them.

### Image and dependency pinning

`nginx:alpine`, `certbot/certbot:latest`, `redis:7-alpine`, `postgres:15-alpine` and
`curlimages/curl:latest` are all floating tags. This cuts both ways: floating picks up security
rebuilds automatically (which is what you want for the eMudhra class of fix), but makes builds
irreproducible and lets an upstream change break a deploy with no code change. The defensible
middle is to pin a digest and rebuild deliberately on a schedule. If you keep `latest`, know that a
rollback of *your* code does not roll back *their* image.

### Redis

`prompify-redis` runs, has a required password, and is referenced nowhere in `app/` or `server.js`.
Either wire sessions to it or drop the service — a running, unused, network-attached datastore is
cost and attack surface for zero benefit. Removing it means dropping the service block and
`REDIS_PASSWORD`.

---

## 15. Open work

### Ordered

0. **Deploy `1b2f454` to the current server — before the GCP migration.** Decided 2026-12-07.
   Why first: the migration should move a version already proven in production, so a problem after
   cutover is a host problem and not "new code or new host?". It also ships the security fix
   `7f8c38a` and the builder fixes to users now instead of in weeks.
   - Status 2026-12-07: both commits are local; the first push did **not** reach GitHub
     (`origin` still at `7f8c38a`). Push again, check with `git ls-remote origin
     feat/persistence-on-euleros`, then run section 5 (with the `pg_dump` backup: this release adds
     `chat_thumbnails`).
   - No manual SQL: `chat_thumbnails` is created by the app on first use (`CREATE TABLE IF NOT
     EXISTS` in `database-postgresql.ts`); the project list falls back if it fails.
   - The `git reset --hard` deletes `ssl_prompifycom/cert.pem` and `key.pem` from the server
     checkout. That is intended: nginx uses `/etc/letsencrypt/live/prompify.com/` (the
     `ssl_prompifycom` lines in `nginx-prod.conf` are commented out). The removed key was public
     in git — treat it as compromised and never reuse it.
   - Push the six template repos first (helpdesk `21a23e1`, appointments `e9584af`, landing
     `9f6e15d`, inventory `3bcf1d99`, crm `fff9bd6`, projects `6c7a78f`), or new projects get the
     old helper (no thumbnails / blank check, Helpdesk portal loads every ticket).
   - After deploy: open a project, generate a small change, confirm the gallery tile and that
     `reply usage:` lines appear in `docker logs prompify-app`.
   - **Deployed 2026-12-09** (`7aab916`). First live generations ran on V4 Pro because the
     browser cookie kept the old choice: the reply itself took 2 min (11,953 tokens), but the tab
     then went quiet (no client-trace lines after the reply) — unexplained, re-check on Flash.
     That message sent 112k prompt tokens in one call; look at it after the next Flash run.
   - **Follow-up release 2026-12-09:** `fef0ab2` — the wizard's colour step is pre-filled with the
     company context's brand colours and offers them as "Your company" (`app/lib/company-palette.ts`,
     + spec); `f4c5948` — DeepSeek V4 Flash is the only DeepSeek model: Pro removed from the list,
     and old chats / saved cookies naming it run on Flash (`RETIRED_MODELS` in `app/utils/constants.ts`,
     + spec). Deploy like section 5; no schema change.
1. **DB-1 — make `createPostgresTables()` complete.** Clean up the orphan chats or make the
   `project_id` FK migration tolerant. Until this is fixed, every schema change risks a silent
   "column/relation does not exist" in production and the ensure-function workaround keeps growing.
   See section 6.
2. **OPS-1 — verify after ~2026-12-17.** The 6-hourly nginx reload is deployed (`19de558`); after
   the next renewal confirm the served cert matches the one on disk (section 5). Hard date
   **2027-01-16**. Do not switch to a certbot `--deploy-hook` that needs `/var/run/docker.sock` —
   that is root-equivalent on the host.
3. **CI-2.** Pin `mkdocs-material` in `docs.yaml` (it runs with `contents: write`).
4. **CI-3.** Bump CI off EOL Node 20.
5. **SEC-1.** Give `daily-sync.js` a real CA instead of disabling verification.
6. **An external certificate-expiry alert**, and one backup restore drill.
7. **SEC-6.** Purge git history. Blocking only on making the repo public.

### Product backlog

- **Stuck generation (paused by the user, 2026-11-16).** Some generations stall in the builder tab
  even though the server log shows the full model reply was delivered, so the stall is client-side.
  Diagnostics are deployed (`8b1e807`): `app/lib/diagnostics/clientTrace.ts` reports chat request
  spans, shell commands, action spans, autofix / preview recovery, stalls over 3 s, a 30 s
  "still running" heartbeat and window errors to `POST /api/client-trace`, which logs
  `client-trace` lines. On the next stuck run, read them with
  `sudo docker logs --since 30m -t prompify-app 2>&1 | grep -E 'client-trace|Sending llm call|Aborting' | tail -80`.
  The "3-minute timeout" theory did not hold (the stuck reply took about 2 minutes).
  **Update 2026-12-03:** two causes found, see "Builder reliability" below. (1) The browser tab
  freezes while it is not visible (`stall | page frozen for 192.8s`, heartbeats stop; afterwards
  the dev server dies with exit 130) — mitigated by the server now saving the reply itself; not
  fixed. (2) Many "nothing happened" replies were the model writing `<boltAction id title>`
  wrappers instead of `<boltArtifact>`, which the parser showed as text and never ran — fixed.
- **W3** — share personal into company (per-table copy). `LinkExistingTableModal` exists but only
  links within the user's own chats, not into a company workspace.
- **W4** — data-overview page: a cross-project, cross-workspace browser with workspace and category
  columns.
- **W5** — master-data reuse: inject the company workspace's master tables into
  `getSchemaContext`, with a prompt rule to link to an existing master rather than recreating it.
- **Phase FK** — strict database `FOREIGN KEY` constraints plus FK-aware seeding (the AI emits an
  `@users[0].id` sentinel and the seed route resolves it to the parent's Nth row id).
- **Q6 scroll** — chat scroll-to-bottom on refresh is still unreliable. The `!isStreaming` guard
  was removed, but it may still not scroll. Leading hypothesis: `scrollRef` sits on an element that
  does not actually overflow, so `el.scrollHeight === el.clientHeight` and `isAtBottom` stays
  `true`. Next step is to confirm which DOM node actually scrolls.
- **Diagnosis logging cleanup** — remove the `console.warn`/`console.log` lines in
  `loadSnapshot.ts`, `scheduleSnapshot.ts` and `useChatHistory.ts` once Q6 is confirmed fixed.
- **Data panel 500** on `POST /api/data/{chatId}/document_versions/seed` — likely a column or
  data-type mismatch in AI-generated sample rows, or the table was never properly created.
- **Phase Neon** (long-term, optional) — implement a `NeonBackend` behind `runAppQueryInSchema` if
  scale demands it.

### Builder: replies in DeepSeek tool-call markup; old favicon (2026-12-16)

- **Replies showed `<｜｜DSML｜｜ calls>` text and nothing happened.** DeepSeek V4 Flash sometimes
  writes its steps in its own tool-call markup ("DSML") instead of `<boltAction>`. The builder did
  not understand it, so the markup was shown raw and nothing ran; often the call held only the file
  name and no content. Once one such reply was in the history the model copied it in every following
  reply. `lib/runtime/dsml.ts` (`normalizeDsml`) turns complete calls into `<boltAction>` tags and
  calls that cannot run into a short note. It runs on AI replies before the chat parser (an
  unfinished block is held back while streaming), on the history in `api.chat.ts` before it goes back
  to the model, and in `onFinish`: a reply with calls that could not run gets one automatic redo
  (`DSML_RETRY_PROMPT`, appended to the same message). The system prompt now says never to write
  tool-call markup. Old chats show the note instead of the markup.
- **The purple lightning favicon came back on reload / freeze / error pages.** Pages link
  `/prompify1.png`, but browsers also fetch `/favicon.ico` on their own, and that (and the unused
  `favicon.svg`) were still the original project's icon. `favicon.ico` is now the Prompify logo;
  `favicon.svg` is deleted. Browsers cache favicons, so a hard reload may be needed to see it.

### Installs in the preview: what went wrong on 2026-12-16, and the terminal fix (2026-12-17)

Investigated from the production client trace of the CRM food-ordering chat (`…96e07fdb`), 07:49–09:15
UTC: `docker logs --since 4h -t prompify-app 2>&1 | grep client-trace`, filtered for
`action-shell|action-start|shell-command|autofix|autostart|dev-server|preview-recovery`.

- **Why the kit download fails (proven 2026-12-17, in the preview's own terminal).** Inside the
  WebContainer, StackBlitz's network relay drops (`socket hang up` / `ECONNRESET`) any request to a
  non-npm host that carries a header it does not know. npm sends `pacote-integrity: <sha512>` whenever
  it already knows a package's checksum — i.e. whenever the lock file holds it, which every saved
  project does. Results: codeload plain ✅, codeload with npm's normal headers (`user-agent`,
  `pacote-req-type`, `pacote-pkg-id`, `npm-command`) ✅, codeload with `pacote-integrity` (short or
  long value) ❌, codeload with an invented `x-test` header ❌, registry.npmjs.org with
  `pacote-integrity` ✅, the same headers to codeload from outside the preview ✅. `npm pack <codeload
  url>` showed the pattern in every run: two downloads without the checksum work, the third (with it)
  fails 3× and npm falls back to its cache after ~71 s; `npm install` with a lock file fails after
  ~71 s (npm's retry schedule). It only ever worked without a lock file (the Nov 27 test, and twice
  after the AI ran `rm -f package-lock.json`). Nothing changed at GitHub. Removing the checksum from
  the lock is no fix: npm writes it back on the next install.
- **Fix: the kits are on the npm registry** (`prompify-crm-kit@1.0.0`, `prompify-admin-kit@1.0.0`,
  published 2026-12-17 from `../prompify-templates/crm-kit` and `admin-kit`; the npm account needs 2FA
  to publish). `crm-v2` / `inventory-v2` depend on `"1.0.0"` (npm's own `npm install …@1.0.0
  --save-exact`, so the lock files are npm's). The published `dist/` equals the GitHub tag's apart from
  CRLF line endings inside three dev-only "guesser" files. Apps made before that are switched
  automatically: `lib/runtime/kit-packages.ts` (`migrateKitPackages`) rewrites package.json and the
  lock entry (version, resolved, integrity — the same three fields npm itself changes) before any
  npm/pnpm/yarn/npx shell action and before the auto-install (`ActionRunner.#migrateKitPackages`).
  **A new kit version means: bump the version, `npm publish`, update `KIT_PACKAGES` (tarball +
  integrity from `npm pack --dry-run --json`) and the templates.**
- **The builder turned one failed download into an hour of failures.** Seen in the trace:
  (1) the terminal lost track of its commands: commands "ended" after 0 ms with another command's
  exit code (`npm install --no-audit` "succeeded" in 1 ms), commands were typed into a busy line
  (`npm ru dev❯ npm ru de❯ …`), and four callers waited 9 minutes for a prompt (09:06–09:15);
  (2) every reopen of the chat replayed its old shell / start actions (`npm install` → start →
  `npm install --fetch-retries…` → start, ~50 s after each load, killing each other);
  (3) the start action's background install was killed by the next action's Ctrl+C 2 s later;
  (4) the auto-start of each artifact fired together (2–3 at once) and fought over the terminal;
  (5) a half-finished `node_modules` counted as installed (`vite: command not found` without a
  reinstall); (6) preview recovery and auto-fix fired while installs still ran.
- **Fixed (1), 2026-12-17: `BoltShell` (`utils/shell.ts`).** Callers each read the shared output
  stream, so reports went to whichever read first, and only the first report in a chunk was
  looked at. Now one loop reads the output and handles every report (`parseOscEvents`); commands run
  one at a time in arrival order; each waits for the prompt that answers its own Ctrl+C before it is
  typed; a long-running command (start actions, auto-start, restarts, and shell actions that end in a
  dev server, `isDevServerCommand`) is stopped by the next command, but anything else (installs) is
  left to finish, and is only stopped after 10 minutes of blocking the line. Tests:
  `utils/shell.spec.ts` (fake jsh). **Still open: (3)–(6)**, to be done one at a time, each checked
  against the trace after deploying.
- **Fixed (2) and the ~57 s before anything ran, 2026-12-17.** The opening path is now traced
  (`chat-load`, `snapshot-load`, `snapshot-restore`, `snapshot-flag`, `reloaded-messages`,
  `file-replay`, `restore-skipped-steps`, `restore-start`). It showed the chat loaded **twice**: the
  sidebar (`Menu.client.tsx`) also called `useChatHistory()`, whose effect loads the route's chat;
  its load started 0.2 s after the first had mounted snapshot v19, switched the "old file writes are
  skipped" flag off, and the old file writes then ran one by one while its own (second) mount took
  48 s. Only the chat loads now (`useChatHistory({ load: false })` in the sidebar). And when the
  files came from the snapshot, old shell / start / data / build steps of reloaded messages are
  skipped too (`WorkbenchStore._runAction`); the app is started once afterwards with the latest
  start command (`#scheduleRestoreStart` → `ActionRunner.startAppAfterRestore`: kit switch, install
  if `node_modules` is missing, dev server). Without a snapshot everything still replays.
- **Auto-fix no longer handles network errors.** The AI was asked twice to "fix the code" for a
  failed download; it retried the install, deleted the lock file and guessed package names.
  `lib/runtime/network-errors.ts` (`isNetworkError`) makes `Chat.client.tsx` skip auto-fix for those,
  and for the "command not found" that follows within 5 minutes; the error card stays up (which also
  pauses the preview recovery) and a toast says to try again.

### Builder: project leaks between chats, scrolling, command noise (2026-12-15)

Found while testing the GCP copy (the same code runs on Huawei). A fresh "startup landing page" came
out titled "Golden Age Foundation — Project Cost Planner" (an older project), the AI tried to `cat`
files from yet another project, the chat could not be scrolled while commands ran, and generation
froze.

- **Project state leaked into the next project.** The chat id, `description` (the project name)
  and workbench files are module-level stores that only a page load resets. "Start new chat" does a
  page load; the header logo, Overview/Settings "Back to app", Data "Go to app", the Overview and
  Data project links, the company page's "New App" links and Sign Out did not. The new chat
  inherited the old name, saved into the old chat record, and sent the old files to the AI. Fix:
  `reloadDocument` on those links, Sign Out as a native form post, and a safety net
  (`lib/persistence/staleChatGuard.ts`, called from `useChatHistory`) that reloads when the route
  moves to another chat while the stores still hold one. **Projects opened before the fix may have
  had a newer chat saved into them.**
- **The chat could not be scrolled during generation.** The ResizeObserver snapped to the bottom on
  every content change, cancelling an animated wheel scroll before its first scroll event, so
  following never stopped and "Jump to latest" never appeared. `useSnapScroll` now stops following
  on wheel-up / PageUp / touch / scrollbar press. The button moved above the composer (it was
  centred on the page, over the preview).
- **Command noise.** The system prompt listed `cat` / `ls` as available; it now says never to read
  files with shell commands. Skipped commands are no longer shown as cards (one "Skipped N
  commands" line instead), and long step lists show the latest 6 with "Show N earlier steps".
- **The freeze.** The AI ran prose into a command (`cat x I'll continue…`); the apostrophe left a
  quote open and the terminal waited forever. `hasUnclosedQuote` (`shell-commands.ts`) skips such
  commands.
- **Still open:** the preview's `Failed to resolve import "react-dom/client"`: the in-browser
  package install did not finish. Not investigated yet.

### Builder reliability (2026-12-01 → 2026-12-03)

Came out of the user's local template tests: a generation "crashed" mid-demo, and an existing app
(chat `45487f5f-…`, "Team Attendance & Meeting Scheduler", Appointments template) got a dashboard
request that broke the build and later produced nothing. **Committed 2026-12-07** on
`feat/persistence-on-euleros` as `5e44bad` (docs move, old landing page, lock file and leaked SSL
files removed) and `1b2f454` (everything below). Not on production until the deploy in section 15
item 0 runs.

#### Root causes found

1. **The AI saw at most 5 files.** The `select-context` pre-pass picked ≤ 5 files (and dropped
   files already in context). The AI then "checked" other files by rewriting them from memory
   (actions titled "Read App.tsx…" that are file writes), breaking exports used elsewhere —
   e.g. `"BADGE_VARIANT" is not exported by "src/config/app.ts"` plus ~15 tsc errors.
2. **The AI cannot see shell output** but ran `cat`, `grep`, `npm run build` and then claimed the
   build passed. Every shell action also Ctrl+C's the terminal, i.e. kills the dev server.
3. **The dev server is lenient**: type errors and broken imports in unused files never show in the
   preview, so a broken change looked like "nothing happened" and would only fail at deploy.
4. **Malformed actions.** DeepSeek often writes `<boltAction id=".." title="..">` as the wrapper
   (sometimes forgetting to close it) instead of `<boltArtifact>`. `message-parser.ts` only knew
   `<boltArtifact>`, so those actions were rendered as text and never ran. In the test chat this
   explains "I cannot find the dashboard" (reply 8 never ran) and why both auto-fix attempts failed
   (their `rm` / file rewrite never ran).
5. **Tab freeze.** The builder tab stops running while hidden (Firefox; the user had switched
   windows): `stall | page frozen for 192.8s`, no heartbeats, then the dev server exits 130 and the
   browser never saved the reply.
6. **DeepSeek V4 Pro is slow** (~6–7 tok/s, 20+ min runs), which made 5 far more likely.

#### What was built

| Change | Where |
|---|---|
| Default model → `deepseek-v4-flash` (~15k tokens in 8 min) | `app/utils/constants.ts` |
| Server saves the reply at finish if the browser did not (`saveReplyIfMissing`, row-locked; appends a `server-recovered` message or replaces a shorter partial); the client prefers the server copy when it is ahead and replays its file actions | `database-postgresql.ts`, `database.ts`, `routes/api.chat.ts`, `persistence/useChatHistory.ts` |
| Whole project as AI context when it fits `CODE_CONTEXT_BUDGET_CHARS = 200_000` (~50k tokens; excludes images, fonts, `.md`, `.bolt/`); over budget → pre-pass picks first, then the rest smallest-first until full. Helpdesk 92k, Appointments 183k, Landing 68k, Warehouse 98k fit; Projects 316k and CRM 488k use picks + fill | `.server/llm/select-context.ts` (+ spec) |
| Prompt lists the files the AI was **not** given ("do not rewrite them from memory"); context buffer labelled as current on-disk content | `.server/llm/stream-text.ts` |
| Editing rules: writing a file replaces it; only rewrite files shown in the context buffer, starting from that content; keep exports / props or update every user; never claim a build passed; never run build / tsc; every `<boltAction>` has a `type` and sits inside a `<boltArtifact>` | `common/prompts/prompts.ts` |
| Look-around and check commands (`cat`, `grep`, `ls`, `curl`, `npm run build`, `tsc`, …) are skipped instead of run; anything that writes (`>`), installs or deletes still runs | `runtime/shell-commands.ts` (+ spec), `runtime/action-runner.ts` |
| **Build check** after every reply: waits for the action queue (`workbenchStore.whenActionsIdle()`), derives steps from `scripts.build` (`tsc … --noEmit`, `vite build` into `node_modules/.cache/prompify-build-check`), runs them in a separate process (preview keeps running), and on failure enqueues an alert "The app does not build" that the existing auto-fix sends to the AI. Max 2 reports in a row; reset by a passing build or a user message; timeouts (180 s) are not reported | `runtime/build-check.ts` (+ spec), `Chat.client.tsx` |
| Parser accepts `<boltAction id title>` wrappers, bare `<boltAction type>` outside an artifact, and stray / unclosed wrappers; one card per message. Such artifacts get the id prefix `unwrapped:`, and the workbench does **not** run them for reloaded (historical) messages — old replies that never ran must not suddenly `rm` files or seed tables when a chat is reopened | `runtime/message-parser.ts` (+ 5 tests), `stores/workbench.ts` |
| Gallery thumbnails: the home-page tile view shows a picture of the app. A helper inside each app (`src/prompify-preview.ts`, html-to-image from jsDelivr) answers `prompify:capture` with a JPEG via postMessage (the preview is cross-origin, and the WebContainer API has no script injection); the builder asks 6 s after a load and 10 s after a reply, POSTs it, and the tile falls back to the icon | `lib/previewThumbnail.ts`, `lib/thumbnail-helper.ts`, `workbench/Preview.tsx`, `routes/api.chats.$id.thumbnail.ts`, `ProjectLauncher.client.tsx`, `chatSync.ts`, `schema.sql`; prompt tells the AI to add the helper to apps that lack it; templates committed by us and pushed by the user (helpdesk 551ca4b, appointments c3257c0, landing 792eb54, inventory 408acb5f, crm 73f176a, projects cd477fb) |

Verified: 255 `app/lib` tests pass, `tsc --noEmit` clean, eslint clean, local image rebuilt and
healthy; the build check reproduces the exact BADGE_VARIANT failure; the real replies of the test
chat replayed through the new parser yield every action with no tag leaking into the text. The
first real run (2026-12-03) showed the build check catching a real error and auto-fix stopping
after 2 attempts as designed — the fixes failed only because of cause 4, fixed afterwards.

#### Follow-ups the same day (after the first real Flash generation, a CRM app)

- **18-minute "slow" generation was the browser, not the AI.** The server finished the 20k-token
  reply in ~2 minutes; the visible tab then showed `stall | page frozen for 1066.1s`. `useChat` had
  no throttle, so every streamed token re-rendered the whole chat (~50 ms). Pro (~6 tok/s) left time
  between tokens; Flash (~170 tok/s) built a backlog the page worked through without yielding.
  Fix: `experimental_throttle: 100` in `useChat` (`Chat.client.tsx`). Measured with a headless-Edge
  replay of the real reply (`%TEMP%/claude-browser/replay-speed.cjs`, all writes faked):
  **before 1070.8 s shown / 1063.2 s longest freeze; after 4.2 s / 2.9 s.**
- **Project named "Changes".** The wizard prompt (a user message) contains the literal text
  `<boltAction type="data">`, which the lenient parser treated as an action. Lenient parsing is now
  only applied to assistant messages (`parse(id, text, fromAssistant)`), and project naming ignores
  `unwrapped:` artifacts. The already-created project keeps the name until renamed.
- **Cost note (not yet investigated):** that CRM chat sent ~141k prompt tokens per message, well
  above the ~50–60k the 200k-char code context accounts for. Suspect the template import message
  (the full template source, ~500k chars) in the history; check whether `simplifyBoltActions`
  actually strips it before the model call.

#### Open points

- **Not yet verified in a real generation:** a full dashboard run with the build check + auto-fix
  actually repairing the build; thumbnail capture inside a real WebContainer preview (jsDelivr load);
  the server reply rescue after a frozen / closed tab.
- **Next test (the user):** Ctrl+F5 → TeamSync chat → History → restore **version 2** → ask for the
  dashboard again, keeping the tab visible. Then the remaining template scenarios: Landing (rerun),
  Helpdesk, Appointments, CRM.
- **Tab freeze: largely explained** by the per-token re-render (fixed with `experimental_throttle`,
  see above) — freezes in a visible tab should be gone; re-check. A tab that is genuinely hidden can
  still be paused by the browser; the server-side reply save covers that case.
- **Token cost per prompt went up**: 74–83k prompt tokens per message on the Appointments-based
  chat (from the `usage` annotations), versus a 5-file context before. Watch costs; option 2 (repo map: file list + exports instead of full content
  for the over-budget part) was **deferred by the user** ("no need for 2 yet").
- **Projects and CRM exceed the budget**: the AI sees picks + fill, not the whole app; watch for
  edits to unseen files there.
- **Helpdesk portal privacy is only partly solved** (see 2026-12-04 below): the status page no
  longer loads every ticket, but the app's data token is public in `/env-config.js`, so anyone
  determined can still list the tables through the proxy. Real privacy needs CAP-1 (end-user
  identity / row rules).

#### Done 2026-12-04 (the four small open items; committed in `1b2f454`)

- **Token cost explained and reduced.** The 141k "prompt tokens" on the first CRM message is the
  sum of three calls (chat summary ~12k, file picker ~15k, main reply ~85–100k: system prompt ~9k,
  file list ~6k, code context ~60k, unseen-file list ~5k, the 25k-char wizard prompt ~7k). The
  history is not the cause (summary and main call strip it). Fixes in `select-context.ts`: the
  picker gets the previous context's file **names** instead of their full content (saves up to
  ~50k tokens per message on Projects / CRM after the first message), and context files are sent
  in path order so DeepSeek's prompt cache can bill the unchanged leading part cheaply.
  `api.chat.ts` now logs `reply usage: … cache {…}` per message — check the real cache-hit share
  after a few generations.
- **Data proxy list filters**: `GET …/:resource?col=value` (exact) and `?col.ieq=value`
  (case-insensitive), registered columns only, bound parameters (`buildEqualityFilters` in
  `app/lib/data-params.ts`, + spec). Unknown plain parameters are still ignored so existing apps do
  not break; an unknown `.ieq` column is a 400. Verified against Postgres on a real app table.
  The system prompt tells the AI to filter on the server for public pages.
- **Helpdesk `/support/status`** asks for the tickets of the email typed in and that ticket's
  messages only (`db.find` in `src/lib/data.ts`; rows re-checked client-side for older servers).
  43-check flow test passes (run with AUDIENCE='both'). Template commit 21a23e1 (user pushes).
- **Read-only template files are enforced.** The import writes the template's `.bolt/ignore` into
  the project; the workbench refuses an AI write that would overwrite a listed file (creation is
  allowed, hand edits in the editor too; trace `read-only`), and every message's system prompt
  lists them (`app/lib/read-only-files.ts`, + spec). Replaying the test chats: only the AI's
  from-memory rewrite of `src/lib/prompify.ts` would have been blocked. Only projects created after
  this change have the list.
- **Blank preview detection.** After a build passes, the builder asks the in-app helper whether
  the page shows anything (text, or an image / svg / canvas over 40 px). A blank page is reported
  to auto-fix as "The app shows a blank page" with the page's recent errors (max 2 per user
  message) and is never stored as the tile picture. Crashes were already caught by the existing
  preview error bridge. Helper updated in `thumbnail-helper.ts` and all six templates (helpdesk
  21a23e1, appointments e9584af, landing 9f6e15d, inventory 3bcf1d99, crm fff9bd6, projects
  6c7a78f — user pushes); tested in a real browser (blank + error, hidden, text, icon-only).
  Apps without the new helper simply get no blank check.
- The AI still emits many `cat` / `grep` "inspection" commands despite the rules — harmless now
  (skipped) but wasted tokens.
- `chat_thumbnails` must exist on prod — the lazy ensure covers it, and the project list falls back
  to `NULL AS thumbnail_at` so projects never disappear if it fails.

### GitHub integration — move from PAT to a GitHub App

**Status:** push works; the connection flow is the wrong shape for non-technical users. Today a
user must visit github.com/settings/tokens, create a scoped token and paste it into Settings →
Connections, where it is stored in `localStorage` under `github_connection`. There is no OAuth. For
this audience that is a hard drop-off.

**Recommendation:** a GitHub App installed in one click, with the repo in the *user's* own account —
what Lovable and Base44 do. Repos-in-our-org was considered and rejected:

| | Repos in Prompify's org | GitHub App on user's account |
|---|---|---|
| Setup friction | none | one Install click |
| Rate limits | 5,000/hr **shared across all users** | 5,000/hr **per installation** |
| Code ownership | ours, with the liability | the user's |
| Blast radius | one org suspension kills every project | isolated per user |
| Portability | user cannot clone without an invite | they already own it |

The deciding argument: projects are **already persisted server-side**, so repos in our org would be
a second copy with worse economics, not new durability. GitHub's value to the user is ownership and
portability, which only exists when the repo is in their account.

Three things that are not what they look like:

- `app/routes/api.github.push.ts` and `app/lib/github-push.ts` are **orphaned** — zero call sites.
  The live push builds Octokit **in the browser** at `app/lib/stores/workbench.ts:701-808` using the
  `localStorage` PAT. That orphaned route is still the better skeleton to revive: it already has
  `requireAuth`, a `getCompanyMember` role check, `updateAppStatus` and an audit log.
- **No credential storage exists anywhere** — no `user_connections` or `oauth_tokens` table. The
  closest pattern to copy is `subscriptions.stripe_customer_id` with `setStripeCustomerIdForCompany`
  (`billing-db.server.ts:38-48`). `companies.github_org` already exists; an installation id belongs
  beside it — and per section 6, add it via an explicit `ALTER` plus the relevant ensure-function.
- **No new dependencies needed** — `jsonwebtoken` (RS256) and `@octokit/rest` are already direct
  deps, and prod runs Node in Docker so `crypto` is available.

No OAuth route exists to copy; `api.billing.webhook.ts` (signature verify, and `resolveCompany` for
mapping an external id to a company) is the closest model for an install callback. Genuine
user-credential consumers are only `PushToGitHubDialog`, `GithubConnection` and
`RepositorySelectionDialog`. Leave alone: `api.github-template.ts` (server env token),
`selectStarterTemplate.ts` (anonymous), `api.git-proxy.$.ts` (strips auth headers by design),
`GitUrlImport.client.tsx` (public). Dead code to clear while in there: the cookie fallbacks at
`workbench.ts:704-705` (nothing writes them) and the unused `ConnectionForm.tsx`.

Agreed scoping: company projects to the company's GitHub org, personal projects to the user's own
account. **Revisit CSRF as part of this work** — an installation callback is exactly the
cross-site redirect that weakens `SameSite=Strict`.

### Vertical / template upgrade

#### Status at a glance (updated 2026-11-27, end of day)

**All six templates have finished the deep dive (steps 1–4), are pushed to GitHub, and are wired into
the local wizard.** The next step is the user testing real generations locally.

Deep-dive progress (the 4 steps: breakdown + strip → SPEC.md → placeholders / theme → wizard files;
details per template further down):

| Template | Folder → GitHub repo | Steps done | Click-through test | On GitHub (HEAD, checked 2026-11-27) | Local wizard choice → template |
|---|---|---|---|---|---|
| Helpdesk | `helpdesk-v2` → prompifysup-hub/ticketing | 1–4 + colour balance | `.bolt/test/flow-full.cjs` 43 checks | yes, all pushed (8a4bbc1) | Helpdesk → `prompify-helpdesk` |
| Appointments | `appointments-v2` → prompifysup-hub/appointments | 1–4 + colour balance | 30 checks | yes, all pushed (e7ec2dd) | Appointment App → `prompify-appointments` |
| Projects | `projects-v2` → prompifysup-hub/projects | 1–4 + FEATURES switches + colour balance | 43 checks | yes, all pushed (8bec500) | Project Management → `prompify-projects` |
| Landing | `landing-v2` → prompifysup-hub/landing | 1–4 | 18 checks | yes, all pushed (d0d74cb) | Landing Page → `prompify-landing` |
| Warehouse | `inventory-v2` → prompifysup-hub/inventory | 1–4 | 31 checks | yes, all pushed (0256373) | Warehouse / Inventory → `prompify-warehouse` |
| CRM | `crm-v2` → prompifysup-hub/crm | 1–4 | 21 checks | yes, all pushed (209bd85) | CRM / Sales → `prompify-crm` |
| (package) | `admin-kit` → prompifysup-hub/admin-kit, tag v1.0.0 | — | — | pushed + tagged (52b4fde); README edit committed locally (73b3864), push pending | used by Warehouse |
| (package) | `crm-kit` → prompifysup-hub/crm-kit, tag v1.0.0 | — | — | pushed + tagged (04ea16d) | used by CRM |

What every finished template now has: no third-party branding or real people; one config for content
/ wording / domain lists; `src/theme.css` in Prompify's variable names (incl. `--secondary`,
`--accent`, `--accent-strong` and the look tokens) so the palette + style apply on import;
`src/prompify-settings.ts` (THEME_MODE, and AUDIENCE where the template has one); `.bolt/SPEC.md`;
`.bolt/wizard/{README, description, colours, style, audience}.md`; a narrowed `.bolt/ignore`
(shared buttons / inputs / cards editable so the style answer can act; logic files read-only);
`.bolt/test/flow-full.cjs` against demo data. Packages install inside the WebContainer only from the
npm registry or `https://codeload.github.com/<org>/<repo>/tar.gz/refs/tags/vX` (jsDelivr /
raw.githubusercontent fail) — never vendor kit code into a template (every template file goes into the chat).

**2026-11-27 in short:** Warehouse steps 1–4 (admin-kit rebuilt + tagged; stock rules: not below zero,
opening stock as a movement, final PO statuses, delete guards); CRM steps 1–4 (crm-kit rebuilt + tagged;
Faker demo → `demoData.ts`, attachments / Gravatar / favicon lookups / branding removed; delete cascades,
company in-use guard, activity-log id 0 bug, demo ids from 1; theme with brand-secondary header and accent
tabs / trend lines; lead statuses in config; leads wording in `crm.leads`; 140 unused messages removed;
wizard files); user pushed every repo; wizard wired to all six (HR / Knowledge Hub removed); local Docker
image rebuilt and healthy. Details in the Warehouse / CRM records below.

Prompify-side changes made for this work (all **local, uncommitted** — the user deploys later):
`app/lib/template-theme.ts` (+ spec, 21 tests: theme generator incl. secondary / accent roles and
lighter tints), `app/lib/template-customize.ts` (writes theme.css / AUDIENCE / THEME_MODE, picks the
wizard guide sections), `app/utils/selectStarterTemplate.ts`, `Chat.client.tsx`,
`PromptingMultipleChoice.tsx` (the six app types: CRM / Sales, Warehouse / Inventory, Project
Management, Helpdesk, Appointment App, Landing Page — HR App and Knowledge Hub removed with their
archetype notes and fill-in sentences; Projects added), `app/lib/stores/vertical.ts` (all six mapped)
+ `vertical.spec.ts` (updated), `app/utils/constants.ts` (six `prompify-*` template registrations),
plus the server crash / compose / schema fixes listed at the end of this section. The local image was
rebuilt on 2026-11-27 (`docker compose -f docker-compose.prod.yaml --profile production up -d --build`;
Docker Desktop must be running). Locally `prompify-nginx` (no prompify.com certificates) and
`prompify-backup` (CRLF line endings in backup-runner.sh on the Windows checkout) restart-loop — harmless,
the app is reached directly on :5173. Template changes pushed to GitHub need no rebuild: Prompify
downloads the template on each generation.

How to test a generation locally: Docker Desktop running → rebuild command above → http://localhost:5173
→ wizard (app type, who uses it, style, three distinct colours, a real business description) → check
the app keeps the template's look, primary only on main actions, secondary on the header / sidebar,
accent on active states, the style visibly changes shape / spacing / mode, names and sample data match
the description, buttons work. Without `VITE_GITHUB_ACCESS_TOKEN` GitHub allows ~60 template downloads
an hour. CRM is the largest template (~100k+ tokens of template code per generation): watch for slow or
cut-off runs.

**2026-12-03:** testing turned up builder problems rather than template problems; see
"Builder reliability" above for the fixes and the next test. Warehouse generated with demo items
(bolts) instead of the described coffee supplies — accepted by the user for now; live data not
reaching the preview locally is also accepted.

Next, in the user's order:
1. The user tests generations locally for all six templates (in progress — Warehouse done;
   Landing rerun, Helpdesk, Appointments, CRM still to do).
2. Fix what the tests turn up (template or prompt side); prompt engineering on real generations
   (token check per run, query below), especially CRM's size.
3. Done 2026-11-30: admin-kit README committed (73b3864, user pushes); `app/routes/about.tsx` FAQ "What kind
   of apps" now names the six app types (local, ships with the Prompify deploy).
4. Later: portal privacy (Helpdesk `/support/status` loads all tickets client-side); commit + deploy the
   Prompify changes (explicit paths only — the index holds the user's own staged work), then rebuild
   the production image on the VM.

**Status (2026-11-17, historical — see "Status at a glance" above): six templates built and tested
locally; not yet on GitHub or in the wizard.**

The user chose six app types: **Helpdesk, CRM, Appointments, Landing page, Projects, Inventory**.
HR, Knowledge Hub and Invoicing were dropped. Each template is a real open-source app kept in its
original look (the user rejected an earlier set rebuilt on one shared shell as "generic"), with
login and its own backend removed, data wired to Prompify's data proxy, and every button working.
They live outside this repo in `../prompify-templates/` (the `*-v2` folders; the older plain
folders there are a rejected first version kept at the user's request, and `_sources/` holds the
downloaded originals). Each has `.bolt/prompt` (tables to create, what the AI adapts) and
`.bolt/ignore`, and runs locally with demo data via `npm install && npm run dev`.

| App type | Folder | Original (MIT) | Prompify tables |
|---|---|---|---|
| Helpdesk | `helpdesk-v2` | Ticketfy | tickets, ticket_messages |
| CRM | `crm-v2` | marmelab/atomic-crm | companies, contacts, contact_notes, deals, deal_notes, tasks, tags |
| Appointments | `appointments-v2` | lramos33/big-calendar (moved Next.js → Vite) | staff, appointments |
| Landing page | `landing-v2` | tailark/blocks, "Dusk" sections | leads (optional contact form) |
| Projects | `projects-v2` | oldboyxx/jira_clone + added Backlog (sprints) and Roadmap (epics) | project, users, sprints, epics, issues, comments |
| Inventory | `inventory-v2` | marmelab/shadcn-admin-kit demo + suppliers, stock movements, purchase orders, reorder levels | categories, suppliers, products, customers, orders, purchase_orders, stock_movements |

How they talk to Prompify: each reads `window.__PROMPIFY_CONFIG` from `/env-config.js` and calls the
data proxy directly. CRM, Inventory and Projects keep the original app's in-browser data layer
(FakeRest, or the Jira clone's API calls answered in the browser), fill it from the tables on load
and write every change to the proxy first. Sample rows the AI seeds may reference related rows by
**name** (tags, sprint / epic names, assignee names, products in order baskets); the templates
resolve names to ids on first load and save them back, because the AI cannot know uuids and the
seed route only auto-links declared FK columns. Generic table names (users, staff, tags…) are marked
*transactional* in every prompt so they are never linked to another app's master table.

CRM and Inventory install their component library as a package instead of carrying ~450 KB of
source in the template (less AI context): `../prompify-templates/crm-kit` (`prompify-crm-kit`,
Atomic CRM's fork) and `../prompify-templates/admin-kit` (`prompify-admin-kit`, official
shadcn-admin-kit). Both packages save and delete immediately (no 5-second undo window, which a
preview reload would lose); `admin-kit`'s sidebar shows the app's `<Admin title>`.

**Remaining steps, in order (2026-11-17 plan — superseded by the deep dive; kept for the GitHub /
wizard details, which still apply to Warehouse and CRM):**

1. **Button audit** of Helpdesk, CRM, Appointments and Landing (Projects and Inventory were
   click-tested end to end): every button, link and form must work or be removed — e.g. the landing
   page's Login / Sign Up / footer links still point at `#`.
2. **GitHub:** one public repo per template (template import downloads the repo zip anonymously
   unless `VITE_GITHUB_ACCESS_TOKEN` is set), plus the two kit packages. Then change the
   `prompify-crm-kit` / `prompify-admin-kit` dependencies in `crm-v2` and `inventory-v2`
   `package.json` from the local `file:` tarball to a public URL (e.g. a GitHub release tarball).
   Repo names must not contain `shadcn` — `selectStarterTemplate.ts` filters those out.
3. **Wizard:** register the repos in `STARTER_TEMPLATES` (`app/utils/constants.ts`); map the
   verticals in `VERTICAL_TEMPLATES` (`app/lib/stores/vertical.ts`, today all `bolt-vite-react`);
   replace the `hr` and `knowledge` options with `helpdesk` and `projects` in
   `PromptingMultipleChoice.tsx` (options, `ARCHETYPE_NOTES`, `FILL_BLANKS_TEMPLATES`) and keep
   `vertical.spec.ts` passing. The wizard's choice already reaches template selection through the
   `selectedVertical` store, so no LLM selection is involved for wizard prompts.
4. **Test inside real Prompify** (only a fake proxy was used so far): generate one app per template,
   check the data action creates the tables, the sample rows resolve, and the AI edits stay in the
   template's style. CRM is the largest (~180 source files) and the most likely to strain the AI.

Constraints that still hold: the system prompt requires a Vite project (`vite.config.ts`, host
true, port 5173) — all six templates comply; never register a template that does not preview in a
WebContainer; keep MIT notices; no AGPL / GPL / unlicensed sources.

#### Template deep-dive process (decided by the user 2026-11-25 — supersedes the fast pass below)

The user judged the first pass "too fast and not deep enough". Each template is now done ONE AT A
TIME, fully, before the next (Helpdesk first; expect days to a week per template), and before any
further prompt engineering:
1. **Breakdown + strip**: UI (screens, components, buttons), DB (tables, columns), logic (rules,
   data flow). Remove everything not needed for a solid basic version; record what went and why.
2. **Function spec** (`SPEC.md` in the template repo): every screen, button / form → effect and
   data written, every table / column, every rule, plus a test checklist; the core must be stable
   and every function working.
3. **Placeholders**: everything the wizard should change becomes a named variable in ONE config
   with working defaults (the template still runs as-is): identity (app name, tagline, logo text,
   company, contact), colours (primary / secondary / accent + neutrals: background, surface,
   border, text, muted), look (font, sizes, spacing, radius, shadows), wording, domain lists,
   sample data.
4. **Wizard mapping files in the repo**, one per question: colours (which placeholders, which
   files), style (per brand: font, spacing, margins, radius, shadows, density — detailed),
   audience (minor for now), and the description file — the backbone: how the user's description
   adjusts placeholders and logic while staying stable (what may change, what never changes,
   recipes).
Token check after every test generation: `select chat_id, count(*), sum(prompt_tokens),
sum(completion_tokens) from token_usage group by chat_id` (local DB). Baseline 2026-11-25: Helpdesk
old prompt 102k in / 21k out; new prompt 90k in / 11.5k out; Appointments 165k in / 25k out over 6 calls.

**Helpdesk deep dive — progress (started 2026-11-25; do not start another template until done)**

Step 1 breakdown (agreed with the user):
- UI: Dashboard (/dashboard: 4 stats, date range, recent replies, pending), ticket queue
  (/tickets + /open /pending /closed, search), staff new ticket (/tickets/new), ticket page
  (/tickets/:id: status, priority, custom fields, conversation, reply, delete), Settings
  (custom ticket fields), public /support (submit) and /support/status (check + reply).
- DB: tickets, ticket_messages, ticket_fields (custom fields; values in tickets.custom_fields).
- Logic: staff reply open→pending; customer reply → open; delete removes messages first; search
  over subject / description / requester / department / custom values; STATUSES, PRIORITIES,
  DEPARTMENTS, CURRENT_USER in src/lib/helpdesk.ts.
- Approved removals: header bell (dead button), sidebar "Online" dot, header user dropdown (only
  linked Settings), StatsCard `trend`, unused components/index.ts and pages/index.ts, the four
  queue routes → one Tickets page with status tabs.
- Approved clean-ups: shared Input / Select / Textarea / Label; one TicketForm shared by staff
  new-ticket and public submit; rename AdminDashboard → Dashboard, Dashboard → TicketQueue.
- Not added (basic version): assignees, SLAs, canned replies, email notifications.
- Limitations to document in SPEC.md: 1,000-row load limit; ticket delete is not atomic.
- **Open task — public portal privacy:** /support/status loads ALL tickets into the visitor's
  browser and matches number + email client-side, so in a published customer-facing app anyone
  can read every ticket via the data proxy. Needs a server-side lookup in Prompify (an endpoint
  that returns one ticket for number + email). Until then 'customers' mode is not safe for real
  customer data. Not yet scheduled.
**Step 1 DONE (2026-11-25, local, not pushed):** all removals and clean-ups applied — new
`src/components/ui/FormControls.tsx` (Input, Select, Textarea, Label, Field; no raw styled
controls left), `src/components/TicketForm.tsx` (variant 'staff' | 'public'), `src/lib/custom-fields.ts`
(FIELD_TYPES, sortFields), `src/pages/Dashboard.tsx` (was AdminDashboard), `src/pages/TicketQueue.tsx`
(was Dashboard; status tabs via ?status=). tsc, eslint (0 warnings) and build clean. Full
click-through `%TEMP%/claude-browser/flow-helpdesk-full.cjs` (AUDIENCE 'both', demo data): 40/40
checks pass — dashboard range, sidebar + collapse, tabs, search incl. custom values, new ticket,
priority / status / custom field / reply (open→pending) / delete, Settings add / validate / edit /
reorder / delete, fields on the form, public submit / find / reply / reaches queue.
**Step 2 DONE (2026-11-25, local, not pushed):** `helpdesk-v2/.bolt/SPEC.md` — roles and AUDIENCE,
every screen and button, the 3 tables, the 7 rules, the look / wording files, 7 known limitations,
and the test checklist. `.bolt/` is not imported by Prompify, so the spec costs no tokens. The
automated checklist is `.bolt/test/flow-full.cjs` (43 checks, passed twice in a row).
**Step 3 DONE (2026-11-26, local, not pushed):** placeholders in one place, with working defaults:
`src/config/app.ts` (APP name / tagline / description / company / supportEmail, LOCALE, AGENT,
STATUSES / PRIORITIES as value + label + tone with STATUS constants for the rules,
DEFAULT_PRIORITY, DEPARTMENTS, dashboard ranges and list size), `src/config/text.ts` (all on-screen
wording built from TERMS; no wording left in components), `src/theme.css` (neutrals, brand palette,
meaning colours, plus new look tokens: --font-size-base, --heading-weight, --letter-spacing,
--card-padding, --control-padding-x/y, --radius-button, --radius-badge — each used with a fallback),
`src/prompify-settings.ts` (AUDIENCE). New shared `ui/Badge.tsx`; `font-heading` utility; tab title
and meta description set from APP in main.tsx. Proven by swapping values (name, ticket→request,
a status label, base size, pill buttons) — all screens followed. Full test 43/43 twice.
**Step 4 DONE (2026-11-26, local, not pushed):**
- Template: `helpdesk-v2/.bolt/wizard/` — README, `description.md` (signals → placeholder changes,
  order of work, the never-change core, recipes A–F: new list page, assignees, field with logic,
  new status, renaming, dashboard numbers), `colours.md`, `style.md` (`## all-styles` + one section
  per brand with class-level instructions for this template's components), `audience.md`
  (`## team | customers | both`). `.bolt/prompt` trimmed to point at them.
- Prompify: `template-theme.ts` now writes per-brand look tokens (`BRAND_LOOKS`: base size, heading
  weight, letter spacing, card / control padding, button / badge radius); `template-customize.ts`
  `markdownSections()` + `wizardGuides()` pick only the matching sections and fall back to the full
  design file for a style a template has no section for (or a template without wizard files);
  `getTemplates` adds them as "HOW TO APPLY THE USER'S DESCRIPTION AND CHOICES"; the template-mode
  wizard prompt no longer embeds the full design files. 19 unit tests, tsc and eslint clean.
- Check on the real files (Apple + orange + both): theme tokens written, AUDIENCE set, sections sent
  = description, colours, all-styles, apple, both (~11k chars). Per generation the AI now gets ~16 KB
  of template-specific instructions vs 15–25 KB for a generic design file before.
Next: rebuild the local app image, generate Helpdesk with a few answer combinations, compare tokens
and quality with the baseline, fix what the AI gets wrong in the mapping files; then push.

**Appointments deep dive — started 2026-11-26** (the user moved on while testing Helpdesk in
Prompify themselves). Step 1 approved: remove the "Calendar settings" panel (nothing in it was
saved; working hours there never reached the booking page) — hours, visible hours and badge style
become config placeholders used by calendar AND booking; remove unused button-group, the year view,
and the accordion / switch dependencies; one shared appointment form for add + edit; wording and
identity into config; trim demo data; ADD client_name / client_email / client_phone columns
(online bookings stored them inside the description before). Verify: the details dialog after
delete.
**Step 1 DONE (2026-11-26, local, not pushed):** all of the above applied. New `src/config/app.ts`
(APP, WORKING_HOURS, VISIBLE_HOURS, BADGE_VARIANT, EVENT_COLORS, BOOKING) and `src/config/text.ts`
(all wording, TERMS appointment / staff member / client — so Step 3 is largely done too);
`dialogs/event-form.tsx` shared by add + edit (client fields, optional notes, end-after-start rule);
details dialog shows the client and closes after delete; Today button got an aria-label; day-view
"Happening now" dot uses the theme success colour; demo data replaced by ~25 realistic client
appointments; `booking/booking-settings.ts` folded into config; `.bolt/prompt` updated (client
columns in the table definition). tsc + build clean. Full click-through
`.bolt/test/flow-full.cjs` (29 checks, AUDIENCE 'both') passes twice. Not testable headless: drag and
drop — check by hand. **Step 4 note:** `.bolt/ignore` marks `src/components/ui/**` read-only for the
AI, which blocks restyling buttons / inputs for a style — revisit when writing style.md.
**Step 2 DONE (2026-11-26, local):** `appointments-v2/.bolt/SPEC.md` — roles and AUDIENCE /
THEME_MODE, every screen (header, frame, month / week / day / agenda, details, add / edit, booking
page), the 2 tables, 5 rules, look / wording files, 7 limitations (notably: no double-booking check
in the staff calendar, booking not protected, browser-local time zones, drag needs a mouse) and the
checklist. Writing it found that clicking a month-view day number opens the day view — added to
the test (now 30 checks, passing). Step 3 placeholders are mostly in place from step 1; next:
finish step 3 (theme look tokens like Helpdesk) → step 4 wizard files.
**Step 3 DONE (2026-11-26, local):** look tokens added to `theme.css` `:root` with defaults equal to
the original Big Calendar values (--radius-button / --radius-badge = radius − 2px, --font-size-base
16px, --heading-weight 600, --letter-spacing, --card-padding 1.25rem, --control-padding-x/y
0.75rem / 0.5rem) and wired into shadcn button (radius), input / textarea / select trigger (padding,
min-h-9 instead of fixed h-9 so the default size is unchanged), badge (radius), booking cards
(padding), page titles + month label (`font-heading`, new Tailwind fontWeight), html font size /
letter spacing in globals.css. Default look verified unchanged by screenshot; the generated Apple
theme shows pill buttons, taller inputs, more card padding. Full test 30/30.
**Step 4 DONE (2026-11-26, local):** `appointments-v2/.bolt/wizard/` — README, `colours.md` (both
modes, shadcn class names, `accent` = hover vs `highlight` = brand accent, appointment colours stay
labels), `style.md` (`## all-styles` with the editing order and current classes + 10 brand
sections for header, calendar frame, view switcher, badges, dialogs, booking page),
`audience.md`, `description.md` (signals incl. opening hours / services / statuses, never-change
core, recipes A–G: services, management page pattern, status, per-staff hours, no double bookings,
buffers, renaming). `.bolt/ignore` narrowed (user agreed): buttons, inputs, select, badge, dialog,
label, avatar are now editable; calendar, time-input, single-day-picker, popover, scroll-area,
tooltip, form, avatar-group stay read-only. `.bolt/prompt` points at the guides. Import-step check
(Linear + its colours + customers): theme with both modes + Linear look tokens, AUDIENCE and
THEME_MODE set, sections = description, colours, all-styles, linear, customers (~12k chars).
Appointments is ready for a real generation test once pushed (`prompifysup-hub/appointments`).

**Projects deep dive — started 2026-11-26.** Breakdown: Jira clone (React 16, styled-components 4,
react-beautiful-dnd — kept, upgrading is risky); board / backlog + sprints / roadmap of epics /
issue panel / search / create / settings all worked; 6 tables. Found: commercial Circular fonts
bundled by the original author, the real Jira logo + Jira default project artwork + Jira favicon,
an Atlassian help-centre link on the error page; colours hard-coded in JS (`shared/utils/styles.js`
+ ~70 raw values in screens, 7 colour-maths calls) so wizard palette / style / dark mode cannot reach
it yet; no way to manage team members; "Backlog" was both a status and a page; desktop only (≥1000px,
kept as a limitation).
**Step 1 DONE (2026-11-26, local, not pushed; user approved A–G):** (A) removed the unused guest
sign-in screen, `authToken.js` and its route; (B) neutral 3-column logo (`Logo.jsx`), project tile =
first letter on the brand colour (`ProjectAvatar.jsx`), SVG favicon; (C) error page = plain message +
Reload button (forest image and Atlassian link removed); (D) Circular fonts deleted, all text uses
`var(--font-sans)` from new `src/theme.css` (default free Figtree; the jira icon font from the MIT repo
stays); (E) unused Tooltip and icon names removed, dead "Not implemented" sidebar code removed;
(F) status `backlog` labelled "To do" (value unchanged), one issue-key format (TYPE-XXXXXX) in panel and
search; (G) NEW Team section in Project settings: add / edit (name, email, validated) / remove
members; the first user ("You") cannot be removed; removing someone unassigns them and gives their
reported issues to the signed-in user, comments stay (author shown as "Former member"). New routes
POST/PUT/DELETE `/users` in `server/index.js`. Build clean. New `.bolt/test/flow-full.cjs` (42 checks,
demo data) passes. Not covered headless: drag between sprints and roadmap bar drag (verified in the
earlier pass) — check by hand. Next: Step 2 SPEC.md, then Step 3 (move every colour to theme tokens,
wording to config).
**Step 2 DONE (2026-11-26, local):** `projects-v2/.bolt/SPEC.md` — one role (no login, everyone acts
as the first user), every screen (board, backlog, roadmap, issue panel, create, sprint / epic dialogs,
search, settings + team, error page), the 6 tables + the sample-data name→id linking + the API routes,
7 rules, look / wording files, 8 limitations (no login, no live updates between people, desktop only,
fixed 4 statuses / 3 types, hours not story points, mouse drag, no notifications / due dates / labels
/ attachments, demo data outside Prompify), checklist. Writing it found and fixed: the create form's
Assignees tip never showed (`tio` typo); sprints accepted an end date before the start (now refused
like epics — note `Form` `validate` replaces `validations`, so all rules sit in `validate`); a board card
crashed on an unknown assignee id. Test now 43 checks (adds "sprint without a name is refused"),
passing twice; the date rule checked by a probe. Next: Step 3.
**Step 3 DONE (2026-11-26, local):** theme — `src/theme.css` now holds every colour ("R G B", the
same variable names Prompify's generator writes: background, foreground, card, muted,
muted-foreground, border, input, hover, primary(-foreground), ring, accent(-foreground), success,
warning, destructive(-foreground), shadows) for `:root, .light` (defaults = original Jira values) and
`.dark`, plus the look tokens (font, --font-size-base, --heading-weight, --letter-spacing,
--card-padding, --control-padding-x/y, --radius, --radius-button, --radius-badge).
`shared/utils/styles.js` maps them to the old `color.*` names (in-between shades via `color-mix`, e.g.
textDark, backgroundMedium, the left bar = primary darkened), `font.size()` scales with
--font-size-base, new `font.heading`, mixin darken / lighten / rgba use color-mix for theme colours and
the color library only for hex label colours. All ~45 radius values, control heights / padding, board
card padding, page-title weight and every raw #fff / white surface in Styles.js wired to tokens; SVG
loader reads the variables at runtime; spinner uses style fill. No light / dark switch (the generated
theme puts the style's mode on :root). Checked by screenshot: default identical to before, .dark, and
generated Apple / Linear / custom-palette themes. Placeholders — `src/config/app.js` (APP tab title,
STATUSES with tone + STATUS initial / done, ISSUE_TYPES, PRIORITIES, defaults, CATEGORIES, EPIC_COLORS,
BOARD / SPRINT / ROADMAP numbers; `shared/constants/*` now derived from it, all literal 'done' /
'backlog' / 'task' / '3' replaced) and `src/config/text.js` (TERMS + every on-screen string, incl.
validation messages, server defaults, CSS `content:` texts). Swap test (issue→task, sprint→cycle,
epic→initiative, an extra "In review" status) changed the board columns and all wording; reverted.
Test 43/43. `.bolt/prompt` and SPEC §5 / limitation 4 updated. Not changed: demo data (10 issues; only
used outside Prompify). Next: Step 4 wizard files.
**Step 4 DONE (2026-11-26, local):** new placeholder `FEATURES { sprints, roadmap }` in config/app.js
(false = plain Kanban: no Backlog page / sprint fields / sprint header, board shows every issue; no
Roadmap page / epic fields) — common requests now cost a config edit instead of code removal; probe
checked both off, test 43/43 with both on. `projects-v2/.bolt/wizard/`: README, `colours.md` (palette
→ where it shows; `color.*` names; status tags via `tone`; label colours stay), `style.md`
(`## all-styles` with the styled-components editing order and current look + 10 brand sections in
CSS terms), `audience.md` (always a team tool; customers / both = client work → epics or a client
field per client, optional read-only progress page; no-login warning), `description.md` (signals incl.
FEATURES, stages, types; never-change core; recipes A–G: due dates, labels, client field, story
points, several projects, read-only /progress page, renaming). `.bolt/ignore` narrowed like
Appointments: Select / Modal / DatePicker `Styles.js` now editable (their .jsx stay read-only),
`shared/constants/**` added (derived from config). `.bolt/prompt` intro no longer says "do not
restyle", status / type values point at config, ADAPT list replaced by a pointer to the guides, rules
for wording / colours. Import-step check: Linear + customers → dark theme, sections description,
colours, all-styles, linear, customers (~14.4k chars); custom palette + Apple + team → light theme,
sections …, apple, team; 24 read-only files. Projects is ready for a real generation test once pushed
and registered locally (it is NOT yet in the local STARTER_TEMPLATES / VERTICAL_TEMPLATES).

**Colour balance + style fix (2026-11-26, user feedback after testing two Helpdesk generations):**
"the brand choice barely changes anything" and "primary is everywhere, too little secondary /
accent". Findings from the two chats in the local DB: the themes DID differ (Apple 0.875rem radius,
pill buttons, SF font; Airbnb 1.25rem, 8px buttons, Nunito) but Helpdesk's `.bolt/ignore` still had
`src/components/ui/**` read-only, so the AI could not restyle Button / Badge / Card / FormControls
as style.md asks; Apple's SF font does not exist on Windows (fell back to Arial). Secondary only
tinted surfaces, accent was used in 1–2 places. Changes: `template-theme.ts` now writes `--secondary`
/ `--secondary-foreground` (the user's exact secondary; toned down in dark mode when pale), `--accent`
= the user's exact accent for fills (softened in dark mode when very pale) + `--accent-strong`
(readable as text / lines); light-mode surface tints lowered (bg 0.22→0.07, muted 0.5→0.2, border
0.3→0.2) since secondary now has real surfaces; Apple loads Inter as fallback font; 2 new tests (21).
Templates: Helpdesk — top header + portal header `bg-secondary`, active nav / status tabs / portal
tabs / agent avatar / "high" tone `bg-accent`, resolution icon `text-accent-strong`; `.bolt/ignore`
no longer locks `src/components/ui/**`. Appointments — new Tailwind name `brand-secondary` (shadcn
`secondary` stays the neutral button) on the staff header and booking header; today, the Today strip
and the active view button `bg-highlight` (+ `highlight.strong`); test passes. Projects — left bar
`color.brandSecondary`, project tile + active sidebar link `color.accent`, Today line
`color.accentStrong`; test 43/43. Each template's theme.css defaults got the three new variables
(defaults keep the original look where possible) and each colours.md got the new mapping + a "balance
the three colours" rule. Needs a Prompify image rebuild (generator change) and a push of helpdesk-v2.

**Landing deep dive — started 2026-11-26.** Breakdown: Tailark Dusk sections (React 19, Tailwind 4,
shadcn), no theme.css (oklch colours in globals.css) so the wizard palette / style never reached it;
real companies' logos (logo strip, Google / Trustpilot / G2 rating badges, footer AI-summary buttons),
real people (GitHub avatars of Théo Balick / shadcn in the hero, a named testimonial + stock video),
incoherent placeholder copy, every link `#`, no contact form despite `lib/leads.ts`, a SaaS-only
map / uptime / chart section with heavy deps.
**Step 1 DONE (2026-11-26, local, not pushed; user approved A–G):** removed `components/logos/*`
(13), `sections/pipeline-features.tsx`, `components/ui/chart.tsx`, npm `dotted-map` + `recharts`;
hero = headline + Contact us / See what we offer + photo + star rating line; partner strip = names as
text; testimonials = made-up names, initials, a photo (no video, no logos); photo-features card
illustration (fake person + money) → photo; logo = neutral mark + `SITE_NAME` ("Nestwise"); footer =
in-page links, email / phone, © year + name; header menu → #features / #pricing / #testimonials /
#faq, Login removed, "Contact us" → #contact, mobile menu closes on tap; section ids + scroll-mt;
smooth scroll; NEW `sections/contact.tsx` (name, email, phone, message; validation; Sending… /
error / thank-you / send another; saveLead source "contact form"); every Get Started → #contact;
index.html title + description; `.bolt/prompt` and README updated. Test `.bolt/test/flow-full.cjs`
(15 checks: no removed names visible, all 28 links resolve, menu / hero scroll, form errors / bad
email / thank-you / saveLead called / reset, FAQ opens, mobile menu) passes twice; build clean.
Copy is still the mixed placeholder — Step 3 replaces it with one coherent example via config.
**Step 2 DONE (2026-11-26, local):** `landing-v2/.bolt/SPEC.md` — roles (visitor; owner reads `leads`
in Prompify), the 12 sections with file / id / links, the contact form's states, site identity, the
`leads` table, 5 rules (every link resolves, CTAs → contact, no third-party logos / real people, one
h1, form keeps values on failure), look / wording files, 6 limitations (no spam protection or email
notification, no admin page, one page, placeholder content, Unsplash photos, dark follows system).
Found and fixed: the pricing heading was a second `h1`. Test now 18 checks (adds one-h1 and the
failed-save path: error shown, values kept), passing twice; tsc + build clean. Next: Step 3 (theme.css
in Prompify's format + config for all wording / content).
**Step 3 DONE (2026-11-26, local):** NEW `src/theme.css` in Prompify's variable names (defaults = Dusk
dark; `.light` block too) and `src/prompify-settings.ts` (`THEME_MODE`, forced by next-themes — the
site shows the style's mode, no system switch); globals.css rewritten: `@theme inline` maps the
variables (shadcn `secondary` = neutral, `accent` = hover, new `brand-secondary`, `highlight`,
`highlight-strong`), radius scale from `--radius`, `font-heading` utility, html font-size =
`--font-size-base`, letter spacing; the unused "mist" / "veil" theme blocks, oklch values and self-
referencing font / shadow lines removed. Look tokens wired: buttons (radius-button, height / padding
from control padding), cards `p-[calc(var(--card-padding)*2)]`, inputs, "Popular" radius-badge,
headings `font-heading`. Colour roles: side feature card + first quote card `brand-secondary`, second
quote card + "Popular" `highlight`, stars + thank-you tick `highlight-strong`, primary for buttons /
links. NEW `src/config/site.ts` holds ALL content (SITE, NAV, HERO with nullable rating, PARTNERS empty
= hidden, FEATURES, ABOUT with icon names, STATS, PRICING any number of plans, TESTIMONIALS, FAQ, CTA,
CONTACT form texts, FOOTER) with one coherent example (Nestwise, a family budgeting app); every section
reads it; document.title = SITE.title. Checked: default screenshot = original Dusk look; generated
Apple (light) and Linear (dark) themes with the user's palette show all three colours; content swap
(new name, no partners, no rating, 2 plans) works; Prompify's import step writes theme.css + THEME_MODE
(light for Apple, dark for Linear). Test 18/18. `.bolt/prompt` and SPEC §5 updated. Next: Step 4.
**Step 4 DONE (2026-11-26, local):** `landing-v2/.bolt/wizard/`: README, `colours.md` (palette → where
it shows, shadcn vs brand names, balance rule, text on photos), `style.md` (`## all-styles` editing
order + current look + 10 brand sections in Tailwind terms), `audience.md` (team = internal public page
without pricing, "Ask the team" form; customers = default conversion page, social proof only if real;
both = customer page + careers section / second form source), `description.md` (signals → site.ts
blocks, which sections to remove, never-change core incl. one h1 and section ids, house pattern for
new sections, recipes A–G: booking request in the contact form (extras written into `message`, leads.ts
read-only), newsletter, hours + location (maps search link, no iframe), menu / services, team,
gallery, social links as text). `.bolt/ignore`: button + card now editable (7 read-only files).
`.bolt/prompt` points at the guides ("do not restyle" removed). Import-step check: Linear + customers →
THEME_MODE dark, sections description, colours, all-styles, linear, customers (~12.2k chars); Airbnb +
user palette + both → light, …, airbnb, both; custom + Apple + team → light, …, apple, team. Landing is
ready for a generation test once pushed (prompifysup-hub/landing) and registered locally (wizard
`landing` still maps to bolt-vite-react).

**Warehouse deep dive — started 2026-11-27** (`inventory-v2` → prompifysup-hub/inventory). Breakdown:
shadcn-admin-kit demo reworked into a warehouse (items, stock movements, purchase orders, suppliers,
locations, categories, dashboard); components from the `prompify-admin-kit` package. Found: the
package was installed from a local `file:` tarball and the `../admin-kit` (and `../crm-kit`,
`_sources`) folders had been deleted by the user, so the template could never install inside
Prompify; category cards loaded the shop demo's poster images (broken); the item list's toggle filter
was full-width and pushed Create / Export off screen; a received PO could be set back to draft in the
form and received again (stock booked twice); stock out could go below zero; deleting an item left
orphan movements; shop leftovers (customers / orders / reviews / posters labels, price / sales fields,
"Jane Doe").
**Step 1 DONE (2026-11-27, local; user approved A–G):** (A) `../prompify-templates/admin-kit` rebuilt
from the installed copy (`dist/`, `package.json` without dev deps, MIT LICENSE, README,
`prompify-admin-kit-1.0.0.tgz` 124 KB, git init with remote prompifysup-hub/admin-kit — the user
creates the repo, pushes and tags `v1.0.0` — done 2026-11-27); the template depends on
`https://codeload.github.com/prompifysup-hub/admin-kit/tar.gz/refs/tags/v1.0.0`. **Tested in a
WebContainer:** registry tarball URLs and GitHub `codeload` tag tarballs install (exit 0, 104 packages
incl. peers, `dist/` present); jsDelivr and raw.githubusercontent.com URLs fail with ECONNRESET
"socket hang up" even though both send CORS / CORP headers, and `github:` specs fail (ENOENT) — so
template packages must come from npm or codeload. `npm install` locally + tsc + build + the 25-check
test pass with the downloaded package. Why not
vendor it: `selectStarterTemplate.ts` puts the content of EVERY template file (read-only ones too)
into the chat, so 1 MB of kit code would cost every generation. Proven: a WebContainer (Prompify's
`@webcontainer/api`, test page in the session scratchpad `wc-test/`) installs a dependency given as a
tarball URL (`npm install` exit 0).
(B) categories = DataTable with item counts + edit page listing the category's items; (C) toggle
filter `w-auto` + wrapping actions; (D) PO status only via buttons (status field removed from the
form), new "Cancel order" (confirm), received / cancelled POs render a read-only summary, and the data
layer refuses updates to them and deletes of received ones (`RULE_ERRORS` in providers/index.ts);
(E) a movement that would take stock below zero is refused ("Not enough stock: only N unit of …");
(F) deleting an item with movements or PO lines is refused; (G) labels file rewritten with only used
keys, NUMBER_FIELDS / `sales` cleaned, user "Warehouse team", Items menu icon. tsc clean. New
`.bolt/test/flow-full.cjs` (25 checks: dashboard, list layout, reorder filter, create item, the
negative-stock refusal, stock out, transfer, receive PO → +20 and read-only, received PO without
delete, cancel draft, create PO, both delete rules, categories, suppliers, locations) passes twice.
**Step 2 DONE (2026-11-27, local):** `inventory-v2/.bolt/SPEC.md` — one role (no login), layout, every
screen (dashboard, items + side panel, stock movements, purchase-order life cycle incl. read-only
received / cancelled, suppliers, locations, categories), the 6 tables + sample-data name linking, 7
rules (all in the data provider), look / wording files (restyle the package only via `data-slot` CSS
or `className`), 8 limitations (no login, one location per item, no lots / expiry, no partial
receipts, no dispatch, reload to see others' changes, USD, demo data outside Prompify). Writing it
found and fixed: opening stock on a new item never appeared in its history (now booked as a "Stock
in — Opening stock" movement via products beforeCreate / afterCreate); suppliers, locations and
categories in use could be deleted, orphaning items / orders (now refused with "… is still used by N
items …", `REFERENCES` + `assertNotReferenced`). Test now 31 checks (adds opening stock, Reorder
prefill, location / supplier delete guards, unused location deleted), passing; tsc + build clean.
Next: Step 3 (theme.css in Prompify's format incl. sidebar = brand secondary, look tokens via
`data-slot` CSS, THEME_MODE for the package's light / dark switch, config for wording + currency).
**Step 3 DONE (2026-11-27, local):** NEW `src/theme.css` (Prompify's variable names; defaults = the
original neutral shadcn look converted from oklch, `.dark` block) loaded from main.tsx (a generated
theme may start with a Google-Fonts `@import`, which must not land mid-file); NEW
`src/prompify-settings.ts` THEME_MODE, seeded into the package's theme store (`localStorage
RaStore.theme`) on the first visit — the package's ThemeProvider otherwise defaults to the system
setting; index.css rewritten: `@theme inline` maps the variables (shadcn `secondary` = neutral,
`accent` = hover, `sidebar` = brand secondary, `sidebar-accent` / `highlight` = brand accent,
`highlight-strong`), oklch blocks and the stray HSL sidebar block removed, html font-size / letter
spacing, and UNLAYERED `data-slot` rules that apply the look tokens to the package without editing it
(button radius + h-9 / h-10 height and padding, input / textarea / select-trigger padding, card
`--card-spacing` = card-padding × 1.5 + shadow, page titles `h2.text-2xl` heading weight). Dashboard
card circles = `bg-highlight` (their figure is now a `<p>`, not a heading). NEW `src/config/app.ts`:
APP (name, currency, locale), UNITS, LOCATION_TYPES, PURCHASE_ORDERS (prefix, reorder quantity),
DASHBOARD (list sizes), `formatMoney()` — used by every amount (4 places had USD hard-coded). All
remaining wording moved to `i18n/en.ts` (pos.products / stock_movements / purchase_orders / suppliers
/ locations / rules / user, locations.types); list filters became `useFilters()` hooks so placeholders
translate; `RULE_ERRORS` read `pos.rules` through `i18nProvider.translate`. Checked: default
screenshot = original look; seeded dark; generated Apple (green sidebar, peach active item and card
circles, red Save, pill buttons, taller fields) and Linear (dark); swap test (name, EUR, "Materials")
works and was reverted; Prompify's import step writes theme.css + THEME_MODE (light Apple / dark
Linear). tsc + build clean, test 31/31. `.bolt/prompt` and SPEC §5 updated. Next: Step 4.
**Step 4 DONE (2026-11-27, local):** `inventory-v2/.bolt/wizard/`: README, `colours.md` (palette → sidebar
/ active item + KPI circles / main actions; shadcn vs brand names; balance rule), `style.md`
(`## all-styles`: restyle the package only via unlayered `data-slot` rules in index.css — the real
slot list was checked against the package (`sidebar-menu-button` / `[data-sidebar="menu-button"]`,
`table-*`, `dialog-content`…; badges have no slot) — then className on the template's own screens;
current look; 10 brand sections in CSS terms), `audience.md` (always a staff tool; customers / both
→ dispatch orders recipe, optional read-only availability page, no-login warning), `description.md`
(signals → config / en.ts / sample data; never-change core = the stock rules; resource pattern;
recipes A–H: extra item fields incl. barcode via the full-text search, dispatch / sales orders that
book `out` movements, stock takes → adjustments, partial receipts, stock per bin (large, warn),
expiry alerts, read-only availability page, renaming). The last raw colours (+n / −n in
StockMovementType.tsx) now use `text-success` / `text-destructive`. `.bolt/ignore` loses the
non-existent `src/hooks/**` (7 read-only files). `.bolt/prompt` points at the guides. Import-step
check: Linear + customers → THEME_MODE dark, sections description, colours, all-styles, linear,
customers (~13.4k chars); Airbnb + user palette + both → light, …, airbnb, both; custom + Apple + team
→ light, …, apple, team. tsc + build clean, test 31/31. Warehouse is ready once `inventory-v2` is pushed
and wired into the local wizard (wizard `inventory` still maps to `bolt-vite-react`).

**CRM deep dive — started 2026-11-27** (`crm-v2` → prompifysup-hub/crm). Breakdown: Atomic CRM (Marmelab,
MIT) with the leads home page (KPIs, tabs, bulk actions), contacts (notes, tasks, tags, status),
companies grid, deal pipeline, a separate phone layout; 8 tables; components from `prompify-crm-kit`.
Found: the kit was installed from the deleted `../crm-kit` folder (same problem as Warehouse); 191
source files / ~512 KB (~130k tokens per generation); Atomic CRM logo + name and a Marmelab welcome
card; demo data with photos of people from marmelab.com and lorem ipsum (Faker, 500 contacts / 1,200
notes); Gravatar (hash of every contact email) and favicon.show lookups; note attachments saved as
blob: URLs (broken after reload; Prompify has no file storage); 3 unused files (the earlier "11" were
mostly used — imports carry the `.tsx` extension).
**Step 1 DONE (2026-11-27, local; user approved A–F):** (A) `../prompify-templates/crm-kit` rebuilt from
`crm-v2/node_modules` (dist, package.json without dev deps, MIT LICENSE.md, README, git init with
remote prompifysup-hub/crm-kit — **the user must create, push and tag `v1.0.0`**); `package.json` now
`https://codeload.github.com/prompifysup-hub/crm-kit/tar.gz/refs/tags/v1.0.0` (lock file not updated
yet — npm can't resolve it until the tag exists). (B) `providers/fakerest/dataGenerator/` (Faker, 19
files) replaced by `providers/fakerest/demoData.ts` (seeded, no Faker: a design studio's 12 client
companies, 60 contacts over the last 60 days, 90 notes, 24 deals, 40 tasks incl. overdue ones,
initials instead of photos); `faker` / `@types/faker` removed from package.json. (C) unused
DealsChart / HotContacts / dashboard TasksList deleted, `@nivo/bar` removed. (D) note attachments
removed (FileInput, AttachmentField, NoteAttachments, the mobile attach button, types, provider
mapping); a note now just needs text ("Write a note first"). (E) no outside lookups: companies show
an uploaded logo or their initial, contacts an uploaded picture or initials; getContactAvatar /
getCompanyAvatar / getFaviconUrl / fetchWithTimeout / unsupportedDomains deleted. (F) neutral logo
mark (logo_light / logo_dark), title "CRM", Marmelab welcome card deleted, "Install Atomic CRM" step →
"Set up your CRM", inbound-email message removed. Result: 169 files / ~477 KB (−35 KB). tsc + build
clean. New `.bolt/test/flow-full.cjs` (16 checks: leads count, KPIs, no branding visible, Hot tab,
search + clear, Overdue tab, bulk "Set status", add lead, note, task, empty-note refusal, create
company, create deal + company required, no requests to gravatar / favicon.show / marmelab) passes
twice. Next: user pushes crm-kit + tag → `npm install` in crm-v2 → Step 2 SPEC.
**Step 2 DONE (2026-11-27, local):** crm-kit pushed + tagged by the user; `npm install` ran (installs in
a WebContainer: 99 packages); tsconfig `types: ["node"]` (faker gone). `.bolt/SPEC.md` written (screens
incl. KPI and tab definitions, phone layout, 8 tables, rules, what is not included, checklist). Bugs found
while writing it and fixed: (1) deleting a contact left its notes and tasks, deleting a deal left its
notes → cascades in `providers/fakerest/dataProvider.ts` (`deleteChildren`); (2) a company with
contacts or deals could be deleted (orphans) → `beforeDelete` guard, message "This company still has
contacts or deals. Move or delete them first."; (3) the company Activity tab showed the WHOLE CRM's
activity for id 0 (`if (companyId)` / `if (filter.company_id)` checks in activity.ts and ActivityLog.tsx →
`!= null`); the demo data now numbers ids from 1 like a real table (DealShow / DealEdit also used
`id ? …`). These rules live in the fakerest provider, which Prompify's provider also wraps, so they hold
in generated apps. Test now 21 checks (+ company activity only its own, delete refused / empty company
deleted / contact deleted), passes twice; build clean. Next: Step 3 (theme via crm-kit data-slot CSS +
THEME_MODE, KPI "qualified" / "hot" statuses into config, wording cleanup, config).
**Step 3 DONE (2026-11-27, local):** `src/theme.css` (Prompify variable names, default = the original
neutral oklch look converted to RGB) imported from main.tsx; index.css `@theme inline` maps it (shadcn
`secondary` / `accent` keep their meaning; brand colours are `brand-secondary` and `highlight` /
`highlight-strong`), keeps the avatar tints, and restyles crm-kit by data-slot (button / input /
textarea / select-trigger sizes, card spacing; the card's `ring` outline became an `outline` so
`--shadow-card` can be added; the kit's secondary-button hover mixed raw `var(--secondary)` → fixed
rule). Colour roles: header + phone bars + pull-to-refresh = brand secondary; active lead tab = accent;
header active underline + KPI trend lines = accent-strong; ~15 hard-coded greys / greens / orange →
theme classes (tag chips keep text-black on their pastel colours). `src/prompify-settings.ts`
THEME_MODE seeded into `RaStoreCRM.theme` on first visit. Config: `qualifiedLeadStatuses`,
`hotLeadStatuses`, `newLeadDays` added to defaultConfiguration.ts / ConfigurationContext / CRM.tsx props
(were hard-coded "warm" / "in-contract" / "hot" / 7); browser tab title follows `title`. Wording: the
leads page (title, tabs, columns, KPI titles, bulk dialogs with plurals) moved into
englishCrmMessages.ts `crm.leads`; 140 unused keys removed (auth / sign-up, settings page, import,
search, contact merge, profile / MCP, sales screens…; 622 → ~430 lines). `.bolt/prompt` updated (theme
classes, lead settings, crm.leads). Verified: tsc + build; 21-check test twice; Prompify's
`applyWizardChoices` rewrites theme.css + THEME_MODE (apple light / linear dark); swap test
(hotLeadStatuses → warm, title → "Prospects", THEME_MODE dark) all took effect, reverted; screenshots
default light, linear, airbnb dark, phone. Next: Step 4 (wizard files).
**Step 4 DONE (2026-11-27, local):** `.bolt/wizard/{README, description, colours, style, audience}.md`.
description.md: signals → defaultConfiguration.ts / englishCrmMessages.ts / sample data, the never-change
core (data rules, 8 tables, crm-kit, theme, no login / attachments / email), recipes A extra fields,
B products + quotes, C public lead form (`CustomRoutes noLayout` at `/#/contact-us` creating a contact
with source "website" + a note), D follow-up reminders via tasks, E reports page, F appointments.
colours.md: primary = main actions, brand secondary = header / phone bars, accent = active tab +
underline + trend lines; status / tag colours are data. style.md: crm-kit slot list + per-style
sections (all 11 styles). audience.md: team (default) / customers + both → recipe C. Checked with
`wizardGuides` / `applyWizardChoices`: right sections per answer, no fallback, ~15k chars, logic files
read-only, buttons / cards editable. **All six templates now have steps 1–4.** crm-v2 not pushed yet.

**Wizard wired to all six templates (2026-11-27, local, user: "link all"):** `STARTER_TEMPLATES`
(app/utils/constants.ts) gained `prompify-crm` (prompifysup-hub/crm), `prompify-warehouse`
(prompifysup-hub/inventory), `prompify-projects` (prompifysup-hub/projects), `prompify-landing`
(prompifysup-hub/landing); `VERTICAL_TEMPLATES` maps crm / inventory / projects / helpdesk / appointment /
landing to them. The wizard (PromptingMultipleChoice.tsx) offers exactly the six: HR App and Knowledge Hub
removed (options, ARCHETYPE_NOTES, FILL_BLANKS_TEMPLATES), Projects added (option, notes, fill-in
sentence); labels now "CRM / Sales", "Warehouse / Inventory", "Project Management", "Landing Page".
`vertical.spec.ts` updated (it still listed hr / knowledge and missed helpdesk). Local image rebuilt;
app healthy on :5173. Locally nginx (no prompify.com certs) and backup (CRLF in backup-runner.sh on a
Windows checkout) restart-loop — harmless for local tests. `app/routes/about.tsx` still mentions HR and
knowledge bases (public copy, left alone).

**Uncommitted in this repo, to ship with the next deploy (user: "local only, push and deploy
afterwards"):** `server.js` keeps running on unhandled rejections / dropped upstream connections
(a DeepSeek "Premature close" crashed the whole server, 2026-11-25); `docker-compose.prod.yaml`
gives `app` `restart: unless-stopped` (it had none, so a crash stayed down); `schema.sql` ordering
fix (token_usage index and the hash_single_use_tokens_v1 migration ran before their tables, so a
fresh database stopped after 6 tables); the template theme / wizard code (template-theme.ts,
template-customize.ts, wizardChoices, buildTemplatePrompt, getTemplates choices). Local-only and
NOT for deploy as-is: the helpdesk / appointments entries in STARTER_TEMPLATES, VERTICAL_TEMPLATES
and the wizard's helpdesk option (the final six-option list replaces them).

#### Wizard prompt for templates (2026-11-25: Helpdesk done and confirmed by the user in local Prompify — staff + customer portals generated, theme applied)

**Progress (2026-11-25):** Prompify side done, uncommitted: `app/lib/template-theme.ts` (palette +
style → theme, brand presets), `app/lib/template-customize.ts` (writes `src/theme.css` and the
`AUDIENCE` line of `src/prompify-settings.ts` on import), `wizardChoices` store in
`app/lib/stores/vertical.ts`, `buildTemplatePrompt()` + "Skip — use the style's own colors" in
`PromptingMultipleChoice.tsx`, `getTemplates(…, choices)` and the priority wording in
`selectStarterTemplate.ts`, tests in `app/lib/template-theme.spec.ts`. Helpdesk template done
locally (theme tokens everywhere, public /support pages behind AUDIENCE, new `.bolt/prompt`),
pushed by the user to `prompifysup-hub/ticketing` (commit 462de51). Local app image rebuilt; the user
generated a Helpdesk and confirmed it worked. Appointments done locally the same day: theme tokens
(shadcn names mapped in its tailwind.config.ts; `accent` = shadcn hover, `highlight` = brand accent),
both modes in theme.css with `THEME_MODE` in prompify-settings.ts (the generator now always writes
:root + .light + .dark and a --hover / --ring token), and a public /book page (src/booking/) that
offers free times from WORKING_HOURS minus existing appointments. Not on GitHub yet and not yet in
STARTER_TEMPLATES / VERTICAL_TEMPLATES. Next: the same treatment for the other four templates
(theme tokens, built-in public pages behind AUDIENCE, `.bolt/prompt` section), their GitHub repos,
then the app-type list = the final six.

**Problem, seen in the first local Helpdesk generation.** With a template the AI gets three
messages (`Chat.client.tsx` ~1021): (1) the wizard prompt, written for building from scratch
("directory structure, ALL pages, README", colours as "hard requirements", full design-system
texts, Stripe/OAuth per audience); (2) the template files; (3) the template's `.bolt/prompt`
("keep the original look", "no login screens") plus "continue with my original request"
(`selectStarterTemplate.ts` ~233). Message 3 is last and more specific, nothing says which side
wins, so the wizard choices are often ignored — colours applied only sometimes, the audience answer
has no effect. Also: the default orange palette is always sent even if untouched, and the first
generation produced ~63k characters (likely a rewrite, not "the last 15%").

**Decided by the user:**
- Priority: (1) the user's description, (2) the wizard choices, (3) the template only as the
  starting point for structure and features. The template's *look* is not kept: the palette and the
  style answer replace it.
- **Colours replace the template's colours completely** (not just the primary button).
- **Style answer restyles the app** following the selected design-system md (Apple = minimal,
  spacious, premium; Airbnb = rounder, warmer, …). Layout, pages and features stay.
- **No login for now** (customer-facing parts are public pages); login can come later.
- **Payments dropped** from the wizard for now.

**Plan:**
1. *Theme tokens in each template (prep, the bulk of the work).* All colours, corner radius,
   spacing scale, font and shadows go into one theme file (CSS variables, read by the Tailwind
   config); replace hardcoded classes (`bg-gray-800`, `bg-blue-600`…) with token classes. Without
   this a full recolour means editing dozens of files, which is what fails today.
2. *Prompify computes the theme, not the AI.* From the 3 palette colours plus the brand choice,
   code derives the full token set (background, surface, border, text, muted, primary, accent,
   radius, font, density; light or dark from the brand, e.g. Linear/Raycast dark, Apple light) and
   writes the template's theme file right after import. Colours are then always right; the AI only
   follows the design md for the finer styling. Two brands: the first sets the tokens.
3. *Template-mode wizard prompt* (`buildTemplatePrompt()` beside `buildPrompt()`, used when the
   vertical has a template): description first as the primary spec; choices as a short labelled
   list; the design md of the chosen brand(s); no from-scratch checklist, no archetype notes, no
   Stripe/OAuth.
4. *Template message hands priority back:* end of `selectStarterTemplate.ts` message says the
   user's description and choices override the template's defaults and points at the template's
   "Applying the user's choices" section (also fix the "NO NOT EDIT" typo). Remove "keep the
   original look" lines from each `.bolt/prompt`.
5. *Audience built into each template, switched by one setting* (`AUDIENCE = 'team' | 'customers' |
   'both'`): Helpdesk public submit-a-ticket + check-my-ticket pages; CRM public lead form; Appointments
   public booking page; Projects client status/request page; Warehouse request/stock-availability
   page; Landing skips the question (always public). No login.
6. *Colour step:* only send colours the user picked; otherwise a default palette per brand.
7. *App-type list = the final six* (replace HR / Knowledge Hub, add Projects; fix `vertical.spec.ts`).
8. *Test per template:* team vs both, two palettes, two brands, one description asking for a missing
   feature; check description followed, colours applied everywhere, customer pages work, files
   changed and tokens used.

Order: Helpdesk end to end first (steps 1–6 for it), test in local Prompify, then the other five.
Prompify code changes for this stay local until the user says otherwise.

### Smaller items

- **`FROM_EMAIL` may still be on the Resend sandbox.** `onboarding@resend.dev` only delivers to the
  Resend account owner. Production needs `noreply@prompify.com` with the domain verified.
- **Email logo** is now linked from `APP_URL` rather than embedded, with a text wordmark fallback.
  Worth recording why: Gmail and Yahoo strip `data:` URIs in an `img src` outright, so the banner
  was never appearing on the two biggest webmail clients. A hero image becomes possible once the
  domain is live, but Gmail clips over 102 KB so it must be hosted, never embedded.
- **Pre-commit hook** was failing before this branch (`tsc` on `app/utils/markdown.ts`, prettier on
  `Button.tsx`), fixed in `85c4962`. That means recent commits either bypassed the hook or a
  dependency drifted — worth understanding which, and a good moment to add secret scanning
  (section 13).
- **`docs/archive/CONTEXT-HANDOFF.md` still contains a live-looking `DASHSCOPE_API_KEY` fragment**
  and a rotated database password. Scrub it if the archive is ever tracked.

### Platform capability gaps (product)

Added 2026-10-29 after a read of the full route surface, the data layer and the prompt system.
These are **product capability** gaps, distinct from the ordered list above, which is ops and
technical debt. Each entry records the evidence, because the first one is easy to disbelieve.

#### CAP-1 — generated apps have no end-user identity

**The deployed app is single-identity: every visitor acts as the builder.**

Evidence:

- `api.data.token.ts:33-36` — only the chat owner gets a data token. Non-owner chat members are
  refused with 403: *"v1 strict schema-per-user: only the owner (or moderator) gets a data token."*
- `api.deploy.ts:165-167` — at deploy time a token is minted and written into the app's
  `env-config.js`. 15 minutes normally; **7 days when the user clicks Share**.
- `lib/.server/data-auth.ts:14-16` already states the consequence plainly: *"a shared deploy embeds
  a 7-day token in `env-config.js`, which is public in the deployed app."* The cross-chat scope
  leak was fixed there; the single-identity property was not, because it is a design property, not
  a bug.
- Token claims are `{ userId, chatId, role: 'data_proxy' }` (`lib/.server/data-token.ts`). There is
  no claim that could represent "the person currently using the app".

Three consequences:

1. **The apps the archetypes describe cannot be built.** A CRM where each rep sees their own
   leads, an HR app with manager and employee views, an approval queue — all need per-user data,
   and the data layer has no concept of an app end user.
2. **Any login screen the AI generates is cosmetic.** The token is in client-side JavaScript, so a
   visitor can call the data proxy directly and bypass whatever UI gate was generated.
3. **A shared app stops working after 7 days** when the embedded token expires.

This is also a promise mismatch. `PromptingMultipleChoice.tsx:340-355` (`USER_SCOPE`) instructs the
model to build *"Public signup flow with email verification. OAuth social login (Google, GitHub).
Password reset"*, *"SSO-ready (SAML/OIDC)"* and *"Role-based routing to separate interfaces"*. The
runtime cannot enforce any of it. The README's "shared identity, company SSO propagated to all
apps" rests on the same missing piece.

**Shape of a fix.** Isolation today is schema-per-builder (`usr_<userId>`, see
`data-provision.server.ts`), so end-user separation has to be row-level inside those tables, not a
new schema per person. Sketch:

- an app-end-user table per app, and a convention column (e.g. `app_user_id`) on generated tables;
- an `endUserId` claim added to the data token, issued after the end user authenticates;
- the data proxy filtering by that claim in `data-auth.ts` / `api.data.$chatId.$resource.ts` —
  one gate, already consolidated there, which is why this is tractable;
- a prompt change so generated apps use the platform's identity rather than inventing their own.

Note `app_tables` already carries `workspace_type` and `workspace_id` (`schema.sql:697-711`), so
the registry is partly workspace-aware even though the proxy is owner-only.

#### CAP-2 — no file or blob storage for generated apps

The system prompt offers generated apps a database and nothing else; a grep of `prompts.ts` for
storage finds only `localStorage`. No attachments, profile photos, receipts, documents or file
import — in a product whose named verticals are CRM, HR and inventory.

**Mostly already built.** `lib/.server/storage.ts` plus `api.snapshots.upload-url` already do
presigned-PUT uploads to S3-compatible object storage (Huawei OBS, `S3_*` in `.env.example`), with
the key derived server-side to prevent traversal. The work is exposing that primitive to generated
apps with per-app scoping and quotas — not building storage.

#### CAP-3 — no scheduled jobs for generated apps

No cron primitive is offered. That rules out reminders, digests, recurring invoices, nightly syncs
and SLA escalation — a large share of real internal-tool use cases, and a prerequisite for the
"approval workflow" item in the Phase 3 list.

A scheduler already exists in crude form: the `cron` service in `docker-compose.prod.yaml` is a
`curlimages/curl` container in a `sleep 900` loop hitting `/api/cron/*` with `CRON_SECRET`. It is
fine for a handful of fixed platform jobs and is **not** a basis for per-app user-defined
schedules; treat that as a real build.

#### CAP-4 — generated apps cannot send email

The platform sends its own auth and billing mail through Resend (`app/lib/email.ts`, section 10),
but generated apps have no way to send. No notifications, invitations or approval requests.
Transport, templates and a verified sender already exist; what is missing is a scoped, rate-limited
endpoint and the reputation question of sending on users' behalf.

#### CAP-5 — no per-app secrets

A user cannot give a generated app a third-party credential (Stripe, Slack, their own CRM), so
every generated app is an island. `env-config.js` is the obvious delivery mechanism, but note it is
**public in the deployed app** — anything placed there is readable by any visitor, so secrets
needed server-side must be proxied, never injected. See CAP-1.

#### CAP-6 — deployed apps are unobservable

No error capture, no logs, no uptime, no analytics for deployed apps; the only error-reporting code
in the tree is platform debug tooling (`lib/api/debug.ts`). When a user's internal app breaks, they
learn about it from a colleague and we have nothing to debug with. Section 14 already records that
`/api/metrics` and `/api/health` exist with nothing consuming them — the same blind spot, one layer
down.

The business-facing half is equally dark: which verticals convert, where generation fails, and
which deployed apps are actually used are all unmeasured — exactly the data that should be driving
the vertical/template work above.

#### CAP-7 — smaller

- **No first-run onboarding.** Only the wizard exists; for the non-technical operator the product
  targets, there is no guided path to a first working app.
- **Search is description-only.** `Menu.client.tsx:88-90` filters already-loaded chats by
  `description` client-side. No full-text across messages or code.
- **No "clone this app".** The cheapest possible version of the Phase 3 template marketplace, using
  apps users have already built.

#### Caveat

This came from reading the code, not from customer evidence. If current users are mostly building
single-operator dashboards, CAP-1 matters less than the architecture suggests. Worth checking
against real usage before committing a quarter to it — which CAP-6 would tell us.

---

## 16. Archive index

Originals, verbatim. Tracking here is deliberately mixed:

- **Tracked** (they already were, and carry no secrets): `CONTRIBUTING.md`, `FAQ.md`,
  `EMAIL-SETUP.md`, `STRIPE-SETUP.md`, and both `DEPLOYMENT-2026-07-27-*` files.
- **Untracked** (`.gitignore` has `*.md`), so they live only on this disk — back them up before
  wiping a machine: `ARCHITECTURE-v2.md`, `PROMPIFY-INTERNAL-DOCS.md`, `CONTEXT-HANDOFF.md`,
  `SECURITY_NOW.md`, `NEXT-STEPS.md`, `DEPLOY.md`, `claude-outputs/`.

`CONTEXT-HANDOFF.md` must **stay untracked** until scrubbed: it contains a real
`DASHSCOPE_API_KEY` fragment and a since-rotated database password.

| File | Lines | What it holds |
|---|---|---|
| `archive/ARCHITECTURE-v2.md` | 982 | The definitive database architecture: platform schema, schema-per-app runtime data, content-addressed snapshots, version control, offline resilience, data-proxy integration, cost analysis, phased implementation, security model, tested failure scenarios |
| `archive/PROMPIFY-INTERNAL-DOCS.md` | 775 | Engineering reference: layered architecture, dual-runtime notes, request lifecycle, end-to-end flows, table catalog, the migrations hazard, load-bearing invariants, deployment, testing, roadmap, glossary |
| `archive/CONTEXT-HANDOFF.md` | 303 | September 2026 session handoff: 13 commits with rationale, workspace-model decisions, key files and their roles. **Contains secret fragments and a stale cert date — historical only** |
| `archive/SECURITY_NOW.md` | 296 | The 2026-06-26 forensic audit with 2026-07-17 remediation: per-finding detail, provenance via pickaxe and blame, per-route auth posture. **Appendix A is stale on two points — see section 12** |
| `archive/NEXT-STEPS.md` | 283 | Open work with full context, including the per-vertical reference-app table and the mobile audit |
| `archive/STRIPE-SETUP.md` | 243 | Full Stripe runbook, condensed into section 11 |
| `archive/CONTRIBUTING.md` | 242 | Inherited from bolt.diy; written for public OSS contributors |
| `archive/EMAIL-SETUP.md` | 227 | Full Resend runbook, condensed into section 10 |
| `archive/FAQ.md` | 131 | Inherited from bolt.diy |
| `archive/DEPLOY.md` | 95 | The deploy runbook, carried into section 5 |
| `archive/DEPLOYMENT-2026-07-27-ENV-ADDITIONS.txt` | — | Superseded by the 2026-07-30 upgrade |
| `archive/DEPLOYMENT-2026-07-27-PREFLIGHT.sql` | — | Superseded by the 2026-07-30 upgrade |
| `archive/claude-outputs/` | — | Prior session reports: deployment/healthcheck, template-upgrade prompt |

Also in `docs/`: `Prompify-Technical-Infrastructure-Proposal.pdf`.

Elsewhere in the repo: `data/DBProposal.md` (the twelve-option database evaluation) and
`app/lib/design-md/*.md` — the latter are **product data**, design-system prompts fed to the LLM,
not documentation. `.gitignore` explicitly un-ignores them.
