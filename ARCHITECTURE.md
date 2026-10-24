# Alchemy Game Cloud — Architecture

"Vercel for game servers": customers pick a game (Minecraft Java/Bedrock, TF2,
CS2), a plan and a region, pay through Polar, and get an isolated Hetzner Cloud
VM provisioned by **Alchemy** (`alchemy/Hetzner`, Infrastructure-as-Effects),
managed from a full game panel (live console, file manager with uploads and an
editor, power controls, startup variables, backups, stats, players, schedules,
mods, team members) — with serverless style **scale-to-zero hibernation** (the
VM is destroyed, the Volume and IP are kept) and **wake-on-connect** (while
hibernated the IP answers as a "sleeping" server and a join attempt wakes it).

```
 browser / native / extension
        │  HTTPS + WSS (Better Auth session; owner or member permissions)
        ▼
 apps/server  (Hono on Bun) ── MongoDB (mongoose, packages/db)
   ├─ REST /api/*, WS /api/servers/:id/ws      ── Polar (checkout, plan changes, webhooks, usage outbox)
   ├─ Tunnel hub  WS /agent/v1/connect  ◄──────────────┐ agent dials OUT (TLS via control plane)
   ├─ Waker API  /internal/waker/v1/*  ◄───────────┐    │ waker polls assignments / requests wakes
   ├─ Scheduler (cron schedules, Mongo-locked)      │    │
   ├─ Notifier (outbox → Discord, webhook, email)   │    │
   ├─ Health  /health/live, /health/ready           │    │
   ├─ Modrinth proxy (search / versions)            │    │
   └─ Provisioner (job queue in Mongo)              │    │
        │ spawns `alchemy deploy|destroy`           │    │
        ▼                                           │    │
 packages/infra/src/game-server.ts  (Alchemy Stack, one stage per game server: gs-<slug>)
   Hetzner.Firewall (game ports only) · Hetzner.Volume (game data, only grows)
   Hetzner.FloatingIp (stable IPv4) + optional DNS record
   Hetzner.FloatingIpAssignment "IpAssignment" → the VM while running,
                                               → the location's waker while hibernated (GS_WAKER_SERVER_ID)
   Hetzner.Server (only when GS_RUNNING=true; cloud-init installs Docker)
   Hetzner.Service  ── apps/agent (bundled by Alchemy, systemd unit) ──────────────┘
                         └─ docker container running the game, data bind-mounted from the Volume
                                                    │
 packages/infra/src/platform.ts  (Platform stack: control VM, web, API supervisor, wakers)
   per PLATFORM_WAKER_LOCATIONS entry:              │
   Hetzner.Firewall "WakerFirewall-<loc>" (every catalog game port)
   Hetzner.Server   "Waker-<loc>" (cx23 / cpx11)    │
   Hetzner.Service  ── apps/waker ──────────────────┘
                         └─ holds hibernated servers' Floating IPs (eth0:wk), answers
                            MC SLP / RakNet ping / A2S as "sleeping", wakes on a join attempt
```

## Packages

| Path | Owner / purpose |
| --- | --- |
| `packages/shared` | **The contract.** `games.ts` (catalog, variable groups, generated secrets, container limits, digest-pinned images, `recommendedPlan`), `plans.ts` (plans → Hetzner server types sorted by price, locations, `validatePlanChange`), `protocol.ts` (agent tunnel frames + RPC methods, `hello.features` + `hasAgentFeature`, tunnel limits, disk events), `api.ts` (REST/WS DTOs, job summary/detail, health, notification DTOs, statuses, every route with its permission, provisioner⇄stack env contract), `permissions.ts` (sub-user permissions), `schedules.ts`, `players.ts`, `mods.ts` (Modrinth targets), `notifications.ts` (events, channel inputs, webhook signing), `waker.ts` (internal waker API); v4 adds `backups-offsite.ts`, `api-keys.ts`, `domains.ts`, `modpacks.ts`, `versions.ts`, `worlds.ts`, `sftp.ts`, `ports.ts`, `metrics.ts`, `public-status.ts`, `turnstile.ts`, `fleet.ts` and `openapi.ts` (route registry behind `/api/openapi.json`). Import via subpaths: `@alchemy/shared/games`, etc. Do not change shapes without updating every consumer; new fields are optional or defaulted so older agents and clients keep parsing. |
| `packages/infra` | Alchemy stacks. `src/game-server.ts` — per-customer stack driven by `GS_*` env (see `GameServerStackEnvSchema`). `src/platform.ts` (root `alchemy.run.ts`) — the control-plane stack on Hetzner, including one waker VM per `PLATFORM_WAKER_LOCATIONS` entry. |
| `apps/agent` | Daemon on every game VM. `src/main.ts` exports `runAgent(config)` and `loadAgentConfigFromEnv()`. `src/service.ts` is the `Hetzner.Service` wrapper that Alchemy bundles and runs under systemd. Runtimes: `docker` (production) and `process` (local dev/tests: runs a command directly, no Docker). Also reports players (RCON/console `list`, A2S_PLAYER), guards archive extraction against zip bombs, sweeps stale upload temp files and grows the filesystem after a Volume resize. |
| `apps/waker` | Daemon on the per-location waker VM (Bun, launched by `src/service.ts` like the agent). Polls `GET /internal/waker/v1/assignments`, adds the assigned Floating IPs to `eth0` (label `eth0:wk`), answers Minecraft Java Server List Ping / Login, Bedrock RakNet ping and Source A2S as a sleeping server, and calls `POST /internal/waker/v1/wake` on a real join attempt. TCP binds `0.0.0.0` (destination = `localAddress`); UDP binds per Floating IP (`ip_nonlocal_bind`). |
| `apps/server` | Hono API: auth, REST + browser WS, tunnel hub, access control (owner/member permissions on every route, WS frame and AI tool), provisioner (`alchemy` driver for Hetzner, `local` driver that spawns the agent as a child process for development; redacted job logs, graceful drain), scheduler, notifier, health probes, waker API, Modrinth proxy, streaming multipart uploads, Polar webhooks + plan changes + lease-guarded usage metering outbox, AI server-admin assistant. |
| `packages/db` | Mongoose models: `GameServer`, `ProvisionJob` (TTL: 30 d after success/cancel, 90 d after failure), `ActivityLog`, `UsageRecord`, `ServerMember`, `ServerInvite`, `Schedule`, `InstalledModRecord`, `WakerNode`, `NotificationChannel`, `NotificationOutbox`, `PlatformLock`, plus Better Auth collections (TTL on sessions and verifications). |
| `packages/auth` | Better Auth + Polar plugin (products from `POLAR_PRODUCTS`, webhooks). |
| `apps/web` | Next.js: landing, pricing, deploy wizard, dashboard (owned + shared servers), server panel (console via xterm.js, file manager + Monaco editor, players, schedules, mods, settings with plan and members, backups, activity), invite accept page `/invite/[token]`. |
| `apps/native` | Expo app: server list (owned + shared, "Shared" badge; recommended plan per game when empty), power, live console, players (kick), recent provisioning jobs (`JobSummaryDto`, never the log), low-disk banner (`disk` WS frame, stats fallback for old agents), plans in price order with the recommended plan (owners), complete payment; controls hidden without the matching permission. |
| `apps/extension` | WXT browser extension: popup with server status, "Shared" badge, quick power actions (with `power`), auto-wake hint, latest job summary of changing or failed servers, recommended plan per game with a deploy-wizard link when empty, complete payment. No zod in the popup: catalog and job bodies are validated by hand. |
| `apps/fumadocs` | User + operator docs (security, notifications, operations, disaster recovery). |

## Lifecycle

1. `POST /api/servers` creates a `GameServer` (`pending_payment`) and returns a
   Polar checkout URL (`metadata.serverId`). With `BILLING_MODE=disabled` it is
   `queued` immediately. `POST /api/servers/:id/checkout` reopens or refreshes
   the checkout while the server is unpaid.
2. Polar webhook `order.paid` / `subscription.active` → `queued` → a
   `ProvisionJob{action:"deploy"}`.
3. Provisioner runs `alchemy deploy packages/infra/src/game-server.ts --stage gs-<slug> --yes --no-input`
   (cwd = repo root, env: `GS_*`, `HCLOUD_TOKEN`, `CI=true`). Jobs for one
   server are strictly serialized; logs are streamed into the job document and
   to panel sockets.
4. On first boot the agent (systemd unit) reads its env (`AGENT_SERVER_ID`,
   `AGENT_TOKEN`, `AGENT_CONTROL_PLANE_URL`, `AGENT_DATA_DIR`, …), dials the
   tunnel, sends `hello{features}`, receives `welcome{config}`, pulls the image
   and starts the game. Status → `active`. Routes that need a feature an older
   agent lacks answer `409 agent_outdated`.
5. Panel actions → REST/WS → tunnel RPC → agent. Console, stats and player
   lists stream back as agent events and are fanned out to browser sockets,
   filtered per socket by the viewer's permissions.
6. Hibernate (manual, auto after `idle` events, a schedule step, or
   subscription lapse): `ProvisionJob{action:"hibernate"}` → deploy with
   `GS_RUNNING=false` (Server + Service removed, Volume/IP/Firewall kept). When
   the server has auto-wake and its location has a fresh `WakerNode` (or a
   `WAKER_SERVER_IDS` override), the provisioner also passes
   `GS_WAKER_SERVER_ID` and the Floating IP is assigned to the waker.
7. Wake (manual, a schedule step, or a player joining through the waker:
   `POST /internal/waker/v1/wake` → hibernated && autoWake && billing ok →
   `queueWake`) → deploy with `GS_RUNNING=true`; the same `IpAssignment` moves
   back to the new VM.
8. Plan change (`POST /api/servers/:id/plan`): validate (`validatePlanChange`:
   game support, location, Volume never shrinks) → Polar subscription product
   update (subscription mode) → hibernate + wake with the new `GS_PLAN_ID`
   (never replaced while the Volume is attached; the Volume grows while
   detached and the agent runs `resize2fs`). `pendingPlanId` is set until the
   last job succeeds.
9. Delete → `alchemy destroy` for the stage, then soft delete (members,
   invites and schedules are removed).

## Scheduler

`apps/server/src/scheduler` runs per-server cron schedules (5-field cron +
IANA time zone, computed with croner). Each tick claims due schedules with an
atomic `findOneAndUpdate` lease (`lockedBy`/`lockedUntil`, heartbeat) and
advances `nextRunAt` at claim time, so restarts and multiple API instances
never double-run a slot (missed slots are not replayed). Steps (power,
command, backup, hibernate, wake, wait) run in order; the first failure stops
the run; `onlyWhenEmpty` skips the run while players are online. The last run
(status + log) is stored on the schedule and pushed as a `schedule` WS frame.

Schedules run with their creator's access: before every run (cron or manual) the
creator's current permissions must cover `requiredStepPermissions(steps)`, or the
run is `skipped` with `reason: "creator_lost_permission"` and the schedule is
disabled. Removing a member or shrinking their permissions disables their affected
schedules immediately (`schedules.disabled_on_revoke`). A backup step's `keepLast`
deletes the schedule's own oldest backups (tagged with `scheduleId`, agents with
`disk-events`) beyond that number.

## Notifications

Per-server `NotificationChannel`s (at most 10; `discord`, `webhook`, `email`;
`slack` is reserved in the contract but not creatable) subscribe to the v1 events
in `NOTIFICATION_EVENTS`: `server.crashed`, `server.crash_loop` (4 crashes in 10
min), `server.woke`, `server.hibernated`, `backup.failed`, `schedule.failed`,
`disk.low` and `billing.payment_failed`.

```
bus / lifecycle hooks ─► Notifier ─► notification_outbox (one entry per channel × event)
                                        │ worker tick (lease, up to 8 attempts,
                                        │ backoff 30 s … 1 h, Retry-After on 429)
                                        ▼
                     Discord embed · signed webhook POST · Resend email
```

- Targets and webhook signing secrets are encrypted at rest (AES-256-GCM, key
  derived from `BETTER_AUTH_SECRET` with HKDF); DTOs carry only `targetPreview`.
  The signing secret (`whsec_…`) is returned once, on create.
- Webhooks are signed `X-Alchemy-Signature: t=<unix s>,v1=<hex hmac_sha256(secret,
  "<t>.<body>")>`, with `X-Alchemy-Event` and `X-Alchemy-Delivery` (the outbox id,
  stable across retries). Receivers reject timestamps more than 300 s off;
  `verifyWebhookSignature` in `@alchemy/shared/notifications` does this with Web
  Crypto in constant time.
- Destinations must resolve to public addresses (checked before each delivery,
  redirects not followed). After `NOTIFICATION_MAX_FAILURES` (10) consecutive
  failures a channel is disabled (`disabledReason: "too_many_failures"`), its queue
  dropped and the owner emailed; re-enabling resets `failCount`.
- Routes: CRUD `/api/servers/:id/notifications` and `POST …/:nid/test` [settings].

## Security model

**Tenancy.** Every game server is its own Hetzner VM. Customer VMs live in a
separate Hetzner project (`PROVISIONER_HCLOUD_TOKEN`), so an abuse lock on one
tenant can't take down the control plane; the Platform stack warns when the
provisioner and platform tokens are missing or equal. (Floating IPs only move
within one project, so wakers must live in the customer project to route
customer IPs.)

**Agent ⇄ control plane.**
- Agents never accept inbound management connections; they authenticate to the
  control plane with a per-server random token (control plane stores only its
  sha256) and the server id. With `AGENT_IP_BINDING=true` the remote IP (trusted
  `X-Forwarded-For` only from loopback) must match the recorded tunnel address,
  the VM's IPv4, its IPv6 /64 or the Floating IP; a freshly provisioned VM (rotated
  token) is accepted, and a healthy tunnel is never replaced from a non-matching IP.
- The tunnel is bounded: every agent frame is limited to `AGENT_MAX_PAYLOAD_BYTES`
  (2 MiB) except `rpc_result` replies to a pending call (`AGENT_MAX_RPC_RESULT_BYTES`,
  8 MiB; a larger reply fails only that call with `too_large`). Every string and
  array in the protocol has a bound (free text is truncated, ids and lists are
  rejected). Each connection has a token bucket of 50 msg/s and 4 MiB/s (2 s
  burst); sustained violation closes it. Buffered events are capped by bytes.
  401s on `/agent/v1/connect` and `/internal/waker` are limited per IP (then 429).
- Features are negotiated through `hello.features` (`hasAgentFeature`): the server
  only uses disk events, `scheduleId` tagging, owned reads and the hardened
  runtime config with agents that advertise them, so older agents keep working.

**Game container (`hardened-runtime`).**
- `--cap-drop ALL` plus the catalog's `capAdd` (default `CHOWN SETUID SETGID
  DAC_OVERRIDE FOWNER`), `no-new-privileges`, `--pids-limit` (default 2048),
  `nofile`/`nproc` ulimits, a `nosuid,nodev` tmpfs `/tmp`, and the `alchemy`
  bridge with ICC off. All of it is part of the container's config hash.
- Non-public ports (Minecraft RCON) are published on `127.0.0.1` only, and the
  agent's RCON client connects there.
- The Volume is remounted `nosuid,nodev`; the backups dir is bind-mounted
  `noexec,nosuid,nodev`. Restores unpack as the data owner without stored
  owners/permissions and are then sanitized (no setuid/setgid, no device nodes);
  backups are created without xattrs/ACLs, skipping device and FIFO entries.
- Docker daemon defaults: `no-new-privileges: true`, `icc: false`;
  `userns-remap` only behind `GS_USERNS_REMAP=1` (phase 2).
- Egress (`alchemy-egress.service` + timer, DOCKER-USER/INPUT chains): drop
  169.254.0.0/16 (metadata/user-data), drop new connections to the host's own
  addresses, drop tcp/25,465,587 unless `GS_ALLOW_SMTP=1`, hashlimit new
  connections at 200/s (burst 1000) per source; drops are logged.
- Images are pinned by digest (`games.ts` `image = pinImageDigest(imageTag,
  digest)`, bumped weekly by `scripts/resolve-image-digests.ts` in CI); with
  `AGENT_REQUIRE_IMAGE_DIGEST` the agent refuses unpinned images and never falls
  back to a cached tag. Docker comes from its apt repo with a pinned GPG
  fingerprint and Bun from a pinned zip with a SHASUMS check (no `curl | bash`).

**Files (`owned-reads`).** All file paths are relative to the data root; the agent
rejects absolute paths, `..` escapes and symlinks that resolve outside the root.
Because the game container can swap symlinks between that check and the
operation, the real containment is that every file-manager read and write,
archive listing and players-list read runs in a helper process that drops to the
game's uid/gid first — it can only touch what the game itself could. The agent's
env file is `0600` in a `0700` root-owned directory. Archives are pre-scanned
(entries ≤ 200k, uncompressed size ≤ min(50 GiB, 90% of free disk)) before
extraction. At ≥ 98% disk usage uploads, extracts and backups are refused with
`disk_full` (HTTP 507), and backups need `max(1.2 × last backup, 10% of the
Volume)` free.

**Secrets.**
- CS2/TF2 RCON passwords (`generate: "random32"`) are generated on create (24
  random bytes, base64url) and stored as secret overrides; `buildRuntimeConfig`
  falls back to an HMAC of the server secret, and refuses `WEAK_SECRETS`
  (`changeme`, empty) while the game's RCON port is public. TF2's `SRCDS_PW` is
  `forceEmpty` (always passed). Saved secrets are never returned by the API.
- Provisioning logs are redacted (`JobLog({secrets})`: raw, URL-encoded and base64
  forms of the agent token, Hetzner tokens, `DATABASE_URL`, `WAKER_TOKEN`,
  `ALCHEMY_STATE_URL`, auth and billing secrets) before they are buffered,
  persisted or published. `GET /jobs` returns `JobSummaryDto` (no log) to any
  member; `GET /jobs/:jobId` and WS `logAppend` need `settings` or ownership.
- Notification targets and signing secrets are encrypted at rest (see
  Notifications).

**Users and members.**
- Every `/api/servers/:id/*` route checks owner or member permission
  (`@alchemy/shared/permissions`): non-members get 404, members lacking the
  route's permission get 403. `billing` and `delete` are owner-only and never
  grantable. The browser WebSocket re-checks per client frame and filters
  outgoing frames; membership changes push an `access` frame (and close the
  socket with 4403 on removal). The AI assistant is only given the tools the
  caller may use. Invite tokens are stored as sha256 hashes. Schedules run with
  their creator's current access (see Scheduler).
- Some permissions are admin-equivalent: `console.write` (any game command),
  `files.write` (code execution in the container, including reading its env),
  `mods` (code from Modrinth), `players` (op); `files.read` can expose secrets in
  config files; `power` includes reinstall with wipe. The docs' Security page
  lists these equivalences.
- Better Auth: `SameSite=Lax` cookies (`AUTH_COOKIE_SAME_SITE`), email
  verification required in production (boot fails without a sender), database
  rate limiting, a 5-minute cookie cache (billing, delete and member routes bypass
  it), trusted origins = `CORS_ORIGIN` + `NATIVE_APP_ORIGINS` (Expo dev origins
  only outside production).

**Wakers.** Each waker authenticates with its own token, `HMAC(WAKER_TOKEN,
"waker:v1|<location>|<serverId>")` (`@alchemy/shared/waker-token`; the Platform
stack never gives a waker VM the master token), bound to its identity headers
(constant-time compare). It can only list the assignments routed to its id and
request wakes for them, which the control plane gates (hibernated, autoWake, not
suspended, billing ok, rate-limited, idempotent). Wakers never reply with more
than 1.5× the request size on UDP and rate-limit per source IP, so they cannot be
used for amplification.

**Network edges.** Mod installs only download from `https://cdn.modrinth.com`
(checked on the control plane before the `fs.pull` RPC); pull-from-URL and
notification webhooks refuse private, loopback and link-local destinations. The
Hetzner Firewall opens only the game's public ports (+ SSH only if `GS_SSH_KEYS`
is set); waker firewalls open the catalog's game ports.

**Operations.** `/health/live` and `/health/ready` (503 when Mongo is down, a loop
missed 3 ticks, or while draining); SIGTERM drains the provisioner
(`PROVISIONER_DRAIN_MS`, default 20 min) before aborting and requeueing jobs.
Control-plane DR: Postgres Alchemy state in production, or restic backups of
`.alchemy` (hourly) and `mongodump` (nightly, unless `MONGO_HAS_PITR=1`) to
`PLATFORM_BACKUP_S3_*`, recorded in `platform_meta.lastBackupAt`. Hetzner Volumes
have no snapshots, so customer game data has no platform-level copy yet (offsite
backups are the v4 plan).

## Local development

```
bun install
cp apps/server/.env.example apps/server/.env   # fill DATABASE_URL etc.
PROVISIONER_DRIVER=local BILLING_MODE=disabled bun run dev
```

The `local` driver starts `apps/agent` as a child process with the `process`
runtime and a data dir under `.alchemy-local/<slug>`, so the whole panel works
without Hetzner, Docker or Polar. To try wake-on-connect locally, set
`WAKER_TOKEN` on the API and run `bun run dev` in `apps/waker` against it
(`WAKER_CONTROL_PLANE_URL`, `WAKER_LOCATION`, `WAKER_SERVER_ID`, the derived
`WAKER_TOKEN`, `WAKER_DEV_PORT_OFFSET=10000`): once that waker has polled, a
local hibernate with auto-wake routes a per-server loopback address
(`127.a.b.c`, listed in the waker's assignments) to it, and a Minecraft join
on that address, port 35565, wakes the server. `WAKER_DEV_ASSIGNMENTS` serves static
assignments without a control plane.

The full v2 implementation spec is in `docs/v2-spec.md`; the v4 contract, research and per-component tasks are in `docs/v4-spec.md`.
