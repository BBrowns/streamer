# Streamer — Open-Source Media Streaming Aggregator

> A self-hosted, cross-platform alternative to Stremio. Install any Stremio-compatible add-on, browse its catalog, and stream content directly on iOS, Android, Web, or Desktop — all from one app you control.

## What It Does

Streamer aggregates content from third-party add-ons that implement the [Stremio Add-on Protocol](https://github.com/Stremio/stremio-addon-sdk) — a simple, open JSON-over-HTTPS standard. The server fans out requests to all your installed add-ons in parallel, merges the results, and serves them to the mobile/desktop client.

Torrent streams work on all platforms, including iOS, via a local P2P daemon that bridges magnet links to HTTP byte-range streams in real time.

> **Deep dive:** See [ARCHITECTURE.md](./ARCHITECTURE.md) for full system design, module breakdown, resilience patterns, and improvement suggestions.
> **Current handoff:** See [AGENT_HANDOFF.md](./AGENT_HANDOFF.md) for the latest playback/bridge/UI roadmap and next recommended PRs.
> **Playback control plane:** See [PLAYBACK.md](./PLAYBACK.md) for `PlaybackSession` persistence and event rules.
> **UI direction:** See [UI.md](./UI.md) for the dark-cinematic, adaptive streaming-app direction and current UX guardrails.
> **Release candidates:** See [RC_CHECKLIST.md](./docs/RC_CHECKLIST.md) for release freeze and validation requirements.

---

## Monorepo Structure

```
streamer/
├── apps/
│   ├── mobile/          # Expo SDK 57 — iOS, Android, Web
│   └── desktop/         # Electron shell (wraps the web build)
├── packages/
│   ├── shared/          # TypeScript types & Zod schemas (shared by server + mobile)
│   └── stream-server/   # Local P2P daemon (WebTorrent + Chromecast/Bonjour)
└── server/              # Hono API + Prisma ORM + PostgreSQL
```

---

## Prerequisites

- **Node.js 26.7.0** (see `.nvmrc`; use the repository runtime guard)
- **npm 12.0.2**
- **Docker Desktop** (recommended for local PostgreSQL). The repository's
  Compose configuration owns the development database; start only that service
  with `npm run dev:db`.
- [k6](https://k6.io/docs/get-started/installation/) _(optional — load testing only)_

---

## Quick Start

### 1. Install dependencies

```bash
nvm install
nvm use
npm install --global npm@12.0.2
npm run ci:install
```

`npm run ci:install` checks lifecycle-script approvals, installs with scripts
disabled, and then applies only the reviewed dependency patches. Use `npm
install` only when intentionally changing dependencies and committing the
resulting lockfile. Keeping the pinned Node/npm pair is especially important
for Electron and native bridge modules. See
[DEPENDENCY_SECURITY.md](./docs/DEPENDENCY_SECURITY.md) for the audit and
install-script policy.

### 2. Configure the server

```bash
cp server/.env.example server/.env
```

Edit `server/.env`:

```env
DATABASE_URL=postgresql://streamer:streamer_dev@127.0.0.1:5432/streamer_db?schema=public
JWT_SECRET=<a-long-random-secret-minimum-32-chars>
# Production also requires dedicated TOKEN_HASH_KEY, CREDENTIAL_ENCRYPTION_KEY,
# and a Redis URL; development falls back to JWT_SECRET and may omit Redis.
```

### 3. Start the local database

```bash
npm run dev:db
```

PostgreSQL 19 uses a separate volume. Before first use, inventory existing
containers (including stopped ones) and volumes with `docker container ls -a`,
`docker volume ls`, and `docker volume inspect <volume>`. Identify the actual
source mount with `docker container inspect <container> --format '{{json .Mounts}}'`.
An old PostgreSQL 17 volume or an anonymous PostgreSQL 19 parent volume must
be backed up and recovered separately before switching. Never attach it to the
new major or delete it as part of startup.

For a **new, empty installation**, explicitly choose the project and its
new volume after inventory, for example

```bash
export COMPOSE_PROJECT_NAME=streamer-postgres19
export STREAMER_POSTGRES19_PREFIX=streamer-postgres19
npm run dev:db
```

The launcher checks the project, container and volumes before Compose starts.
After `docker compose down`, a retained volume requires the same explicit
project prefix. The launcher checks its PostgreSQL 19 data read-only using the
pinned local image before restarting. A missing image, unexpected data or an
ambiguous layout blocks startup. Preserve the volume and inspect it before
retrying. Direct Compose also requires
`STREAMER_POSTGRES19_PREFIX` to be set explicitly. The new project uses `db19` and `server19` with
`streamer-db-19` and `streamer-server-19`. These identities keep the legacy
database and server separate. Do not override the project name to the legacy
project or use Compose's orphan-removal options. Direct Compose bypasses the
launcher check, so perform the same inventory before using it. Do not select
an old volume. Keep the chosen project name consistent on subsequent starts.

For an existing installation, stop application writes and record the source
container, PostgreSQL version, actual data directory and mount. Take a logical
backup with the source version's `pg_dump` and retain the original volume.
Restore into a separately initialized PostgreSQL 19 database using the 19
tools, then compare counts, keys, relations and control values. Rehearse with
the isolated restore script before switching. If validation fails, keep writes
stopped, reconnect the original version to its original volume and verify
readability before resuming. Never write to the restored target while switching
back. A real migration requires a separate authorized operation.

This starts and waits for Compose's `db19` service only. It does not start the
containerised API service and therefore cannot conflict with local
`npm run dev:server` on port 3001. It also never changes the schema by itself.

`npm run dev:server` performs the same preflight for a loopback
`DATABASE_URL`: if PostgreSQL is unavailable, it starts only Compose's `db19`
service and waits for it. It then runs a non-destructive Prisma schema sync for
that loopback development database, so additive schema changes are ready before
the API starts. Prisma will refuse changes that require explicit data-loss
approval.

Use a separately managed local database by adding
`STREAMER_DEV_DATABASE=external` to your shell or `server/.env`; the launcher
will then never start Docker or synchronize that database implicitly. Remote
database URLs are likewise never Docker-managed or automatically changed.

### 4. Initialise the database

```bash
npm run db:push --workspace=server
```

This explicit command remains available for external development databases.
Production uses versioned migrations as documented in
[`docs/SERVER_PRODUCTION.md`](./docs/SERVER_PRODUCTION.md), never this
development sync.

### 5. Start everything

```bash
npm run dev
# Starts server (:3001) + stream-server daemon (:11470) + Expo mobile app (:8081)
```

Or start services individually:

```bash
npm run dev:server          # API server only — http://localhost:3001
npm run dev:db              # Compose PostgreSQL only — waits until ready
npm run dev:db:status       # Read-only Compose DB status
npm run dev:stream-server   # P2P daemon only  — http://localhost:11470
npm run dev:mobile          # Expo client only — press 'i' (iOS), 'a' (Android), 'w' (Web)
npm run dev:desktop         # Electron shell — requires Expo web on :8081 and a free bridge port
npm run dev:desktop-all     # Canonical desktop flow: API + Expo web + Electron-owned bridge
```

Root development commands check the installed native dependencies and
automatically select a matching Node 26 runtime (including `.nvm` and the
desktop vendor runtime on macOS). This applies to the API, Expo, Expo web,
desktop prebuild, and stream-server entrypoints. If dependencies were installed
under Rosetta or another CPU architecture, repair them with:

```bash
npm run dev:repair-native
```

The launcher refuses mixed `esbuild`/`node-datachannel` architectures instead
of starting a bridge whose torrent engine cannot load. Set `STREAMER_DEV_NODE`
only when an explicit supported Node 26 binary is required. Workspace commands
use the selected runtime's explicit npm 12 runner and a versioned local cache;
Node 26 no longer relies on Corepack being bundled.

The API server does not start the bridge by default. Desktop starts and owns its
own bridge sidecar so it can choose the correct Node/native-module
architecture. Set `STREAMER_BRIDGE_SUPERVISOR=true` only when you explicitly
want the API server to supervise a standalone bridge process.

Do not run `dev:stream-server` alongside `dev:desktop`: both would own port
`11470`. The desktop launcher now fails before opening Electron when that port
is occupied, and `dev:desktop-all` waits for both the API and the HTML renderer
before it starts the desktop process. One interrupt stops the complete
desktop-all process group.

---

## Features

| Feature                | Details                                                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auth**               | JWT access tokens (15 min) + rotating refresh tokens (7 d). Email verification, password reset. Rate-limited.                                         |
| **Add-on Registry**    | Install any Stremio-compatible add-on by URL. Manifest validated via Zod on install.                                                                  |
| **Catalog Aggregator** | Parallel fan-out to all installed add-ons; 5 s timeout + circuit breaker per add-on.                                                                  |
| **Library**            | Save movies/series; resume watch progress across devices.                                                                                             |
| **Video Player**       | `expo-video` with session-driven Play Best planning for HLS, MP4, and torrent gateway sources. Real-Debrid is optional and only used when configured. |
| **Downloads**          | Session-driven offline downloads with verified local-file state — native (iOS/Android), Electron bridge (desktop), anchor fallback (web).             |
| **Trakt.tv**           | OAuth integration; auto-scrobbles watch events and syncs history bidirectionally.                                                                     |
| **Casting**            | Session-driven cast preparation with Google Cast SDK where available and Bonjour/castv2 through the desktop bridge.                                   |
| **Notifications**      | In-app notification system; download completion triggers a server-side notification.                                                                  |
| **Resilience**         | Cockatiel circuit breakers, React Error Boundaries, Sentry exception tracking, React Query retry.                                                     |
| **i18n**               | i18next — locale files in `apps/mobile/locales/`.                                                                                                     |

---

## Getting Content

After logging in, go to **Settings -> Sources & Devices** and install at
least one add-on.

**Recommended add-ons to start:**

| Name      | What it provides        | Manifest URL                                 |
| --------- | ----------------------- | -------------------------------------------- |
| Cinemeta  | Movie & series metadata | `https://v3-cinemeta.strem.io/manifest.json` |
| Torrentio | Torrent streams         | `https://torrentio.strem.fun/manifest.json`  |

> Torrent streams via Torrentio require a local bridge. The desktop app starts
> its own bridge sidecar; mobile/native dev flows can run
> `npm run dev:stream-server` or point Sources & Devices at a desktop bridge
> LAN URL.

---

## Current Product Guardrails

- Current phase: architecture complete enough; reliability/productization and
  QA/release evidence are still open.
- The primary playback UX is **Play Best**. Source picking is an advanced
  fallback and should not become the default flow again.
- `PlaybackSession` is the persistence-safe source of truth for Play,
  Download, and Cast. Do not persist raw media URLs, magnets, info hashes, or
  bridge URLs.
- Torrent payloads use an explicit Streamer-owned WebTorrent cache directory
  with TTL and size-cap cleanup. Do not rely on WebTorrent's legacy default
  `/private/tmp/webtorrent` location.
- Remuxed gateway output is materialized to a temporary MP4 before range
  serving, but real-device remux seek behavior and FFmpeg runtime handling
  still need validation/productization.
- Downloads are offline-playable only after a real local file URI is verified.
  Do not show fake offline completion.
- Real-Debrid is optional, disabled by default, paid-service aware, and absent
  from first-run onboarding.
- In the desktop flow, Electron owns the bridge sidecar. The API server bridge
  supervisor is opt-in through `STREAMER_BRIDGE_SUPERVISOR=true`.
- Desktop updates are manual notices only. Do not enable silent downloads or
  installs until signing, release publishing, rollback, and packaged-app QA are
  proven.

---

## Testing

For a change-scoped plan, use the repository verification map. It selects the
focused checks from the supplied or detected changed files and avoids treating
unrelated dirty-worktree files as task evidence:

```bash
npm run verify:change -- --plan --files packages/shared/src/example.ts
npm run verify:change -- --focused --files packages/shared/src/example.ts
npm run verify:change -- --final --files packages/shared/src/example.ts --output artifacts/verification/shared.json
```

`--final` reruns the focused checks, adds the mapped repository gate, and emits
a versioned receipt with the revision, task and verification-map fingerprints,
toolchain evidence, command durations, and final status. `--output` writes that
JSON atomically, including for failed verification. Review the plan before
running it when the worktree contains unrelated changes.

Repository skills also have an optional outcome comparison. It runs four fixed
fixtures in temporary workspaces with repository skills enabled and disabled,
then records acceptance tests, scope violations, observed verification, model
usage, and diffs in a gitignored result directory:

```bash
npm run skills:eval:ab
npm run skills:eval:ab -- --model <model-id> --case shared-contract --runs 2
```

This invokes real Codex model runs and can consume account quota. It is an
on-demand diagnostic, never a CI or release requirement.

Use the quick command while iterating. It catches formatting, lint, type,
native-preflight-contract, and shared-contract regressions without requiring
Docker or a browser download:

```bash
npm run verify:quick
```

Before opening or marking a PR ready, run the complete local gate when the
required runtimes are available. It adds every workspace test suite, the
isolated PostgreSQL integration suite, browser golden paths, Electron smoke,
build, release configuration and release gate checks:

```bash
npm run verify:full
```

`verify:full` requires Docker Desktop for the server test container, the
Playwright Chromium browser installed by the repository setup/CI, and network
access for the production dependency audit.

Use the native evidence preflight before scheduling an iOS or Android run. It
only inspects the configured Detox targets and local SDK/runtime files; it does
not boot a simulator or emulator, start `adb`, or query a physical device:

```bash
npm run native:evidence:preflight
# Machine-readable result for a local QA record or CI artifact:
npm run native:evidence:preflight -- --json
```

Run the small, versioned visual-regression subset locally when changing a
rendered screen. Its Home, Settings, and Search baselines complement the
semantic golden paths; refresh an image only after deliberate visual review:

```bash
npm run test:visual
npm run test:visual -- --update-snapshots
```

```bash
# Server — unit & integration tests (Vitest + isolated Testcontainers PostgreSQL)
npm run test:server:integration

# Mobile — unit tests (Jest + Testing Library)
npm run test --workspace=apps/mobile

# All workspaces via Turbo
npm run test:all

# E2E user journey — requires server on :3001
npx ts-node server/tests/e2e-journey.ts

# Optional load test — 50 VUs for 50 s (requires k6; run before release/performance changes)
NODE_ENV=test npm run dev:server &
k6 run server/tests/k6-load-test.js

# Mobile E2E — Detox on iOS Simulator
npm run test:e2e --workspace=apps/mobile
```

Server tests never use the normal `DATABASE_URL` from `server/.env`. Locally,
they start and remove an ephemeral PostgreSQL container automatically. Start
Docker Desktop before running them. On Docker Desktop for macOS, the test
setup automatically adopts the active Docker context (including the usual
`~/.docker/run/docker.sock` endpoint); an explicitly configured `DOCKER_HOST`
always takes precedence. If Docker is unavailable but you have a purpose-made
disposable test database, pass it explicitly:

```bash
STREAMER_TEST_DATABASE_URL='postgresql://user:password@host:5432/streamer_test?schema=public' \
  npm run test:server:integration
```

Do not point `STREAMER_TEST_DATABASE_URL` at a development or production
database: the integration suites apply the Prisma schema and create test data.
Set `STREAMER_TEST_LOG_LEVEL=debug` only when diagnosing a failing server test;
the default is intentionally quiet so failures remain readable.

---

## Environment Variables

| Variable                                | Default                         | Required   | Description                                                                                                         |
| --------------------------------------- | ------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                          | —                               | ✅         | PostgreSQL connection string                                                                                        |
| `JWT_SECRET`                            | —                               | ✅         | HS256 signing secret (≥ 32 chars)                                                                                   |
| `TOKEN_HASH_KEY`                        | `JWT_SECRET` outside production | production | Dedicated HMAC key for opaque auth/recovery token digests                                                           |
| `CREDENTIAL_ENCRYPTION_KEY`             | `JWT_SECRET` outside production | production | Dedicated key for encrypted integration credentials                                                                 |
| `JWT_ACCESS_EXPIRY`                     | `15m`                           |            | Access token lifetime                                                                                               |
| `JWT_REFRESH_EXPIRY`                    | `7d`                            |            | Refresh token lifetime                                                                                              |
| `PORT`                                  | `3001`                          |            | API server port                                                                                                     |
| `NODE_ENV`                              | `development`                   |            | Set to `test` to disable rate limiting                                                                              |
| `CORS_ORIGINS`                          | `http://localhost:8081`         |            | Comma-separated allowed origins                                                                                     |
| `REDIS_URL`                             | —                               | production | Redis for session revocation, shared throttling, and cross-device state                                             |
| `RD_CLIENT_ID`, `RD_CLIENT_SECRET`      | —                               |            | Optional Real-Debrid device authorization client credentials                                                        |
| `ADDON_TIMEOUT_MS`                      | `5000`                          |            | Per-add-on HTTP request timeout                                                                                     |
| `ADDON_ALLOW_PRIVATE_NETWORKS`          | `false`                         |            | Dev/test opt-in for local/private add-ons; keep off in production                                                   |
| `STREAMER_TORRENT_CACHE_DIR`            | platform cache dir              |            | App-owned WebTorrent cache root; macOS defaults to `~/Library/Caches/Streamer/webtorrent`                           |
| `STREAMER_TORRENT_CACHE_MAX_BYTES`      | `8589934592`                    |            | Max WebTorrent cache size before oldest inactive entries are evicted                                                |
| `STREAMER_TORRENT_CACHE_TTL_MS`         | `86400000`                      |            | Stale inactive WebTorrent cache TTL before startup/lifecycle cleanup                                                |
| `STREAMER_TORRENT_NETWORK_PROBE_MAGNET` | —                               |            | Optional server-owned synthetic torrent used by the authenticated network capability probe; omitted means `unknown` |
| `STREAMER_REMUX_CACHE_MAX_BYTES`        | `5368709120`                    |            | Max seekable MP4 remux cache size                                                                                   |
| `STREAMER_REMUX_CACHE_TTL_MS`           | `1800000`                       |            | Stale remux cache TTL                                                                                               |

### Torrent Cache Hygiene

The stream-server bridge configures WebTorrent with an explicit app-owned cache
path instead of WebTorrent's default temp directory. On macOS development builds
that path is:

```text
~/Library/Caches/Streamer/webtorrent
```

Override it with `STREAMER_TORRENT_CACHE_DIR` when testing. The bridge cleans
inactive entries on startup, after torrent lifecycle cleanup, and when the
cache exceeds `STREAMER_TORRENT_CACHE_MAX_BYTES`. Active torrent directories are
protected while the WebTorrent client still owns them.

The local bridge also exposes a protected manual cleanup endpoint for inactive
torrent cache entries:

```http
POST /api/cache/torrent/cleanup
```

When `STREAMER_BRIDGE_TOKEN` is configured, call it with either
`Authorization: Bearer <token>` or `x-streamer-bridge-token: <token>`.

If an older development run already filled WebTorrent's legacy default cache,
you can remove only that stale legacy folder:

```bash
rm -rf /private/tmp/webtorrent
```

Do not run broad temp-folder deletes such as `rm -rf /private/tmp/*`.

---

## Useful Commands

```bash
npm run typecheck:all        # TypeScript across all workspaces
npm run lint                 # ESLint (Turbo)
npm run format               # Prettier (all files)
npm run dev:db               # Start only the local Compose PostgreSQL service
npm run dev:db:status        # Show the local Compose PostgreSQL service status
npm run db:studio --workspace=server   # Prisma Studio (DB GUI)
npm run db:seed --workspace=server     # Seed the database
npm run package:dir --workspace=@streamer/desktop    # Build unpacked desktop app
npm run package:check --workspace=@streamer/desktop  # Verify packaged sidecar inputs
```

## Contribution and repository hygiene

Pull requests run the repository's formatting, lint, typecheck, workspace-test,
dependency-compatibility, security-audit, browser, and release-gate checks as
applicable. Dependabot groups routine updates and keeps Expo, React Native,
native-module, and Jest dependencies on their validated compatibility lines;
an update is not ready to merge until the relevant CI checks pass.

For local changes, install with `npm run ci:install` and run
`npm run verify:quick` before opening a pull request. Use `npm run verify:full`
when the complete release-oriented suite is available. Do not commit local
audit reports, test output, database files, or build artifacts.
See [DEPENDENCY_SECURITY.md](./docs/DEPENDENCY_SECURITY.md) and
[CI_RELEASE_GATES.md](./docs/CI_RELEASE_GATES.md) for the detailed policies.
