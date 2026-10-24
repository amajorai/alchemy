# Alchemy Game Cloud — Architecture

"Vercel for game servers": customers pick a game (Minecraft Java/Bedrock, TF2,
CS2), a plan and a region, pay through Polar, and get an isolated Hetzner Cloud
VM provisioned by **Alchemy** (`alchemy/Hetzner`, Infrastructure-as-Effects),
managed from a full game panel (live console, file manager with uploads and an
editor, power controls, startup variables, backups, stats, players, schedules,
mods and modpacks, worlds, version switcher, SFTP, team members, metrics
history) — with serverless style **scale-to-zero hibernation** (the VM is
destroyed, the Volume and IP are kept) and **wake-on-connect** (while
hibernated the IP answers as a "sleeping" server and a join attempt wakes it).
v4 adds offsite backups to an S3-compatible bucket, personal API keys with an
OpenAPI document, vanity subdomains and custom domains, a free sleeping tier,
public status pages, extra port allocations and an operator fleet view with
staged agent rollouts. Every third-party service (S3, CurseForge, Turnstile) is
optional: unset, its feature is hidden (`CatalogFeatures`).

```
 browser / native / extension / scripts
        │  HTTPS + WSS (Better Auth session or agc_ API key ∩ owner/member permissions;
        │               WS ?ticket=wst_… for browsers)
        ▼
 apps/server  (Hono on Bun) ── MongoDB (mongoose, packages/db)
   ├─ REST /api/*, WS /api/servers/:id/ws      ── Polar (checkout, plan changes, webhooks, usage outbox)
   ├─ Tunnel hub  WS /agent/v1/connect  ◄──────────────┐ agent dials OUT (TLS via control plane)
   ├─ Waker API  /internal/waker/v1/*  ◄───────────┐    │ waker polls assignments / requests wakes
   ├─ Scheduler (cron schedules, Mongo-locked)      │    │
   ├─ Notifier (outbox → Discord, webhook, email)   │    │
   ├─ Health  /health/live, /health/ready           │    │
   ├─ Content proxies (Modrinth, Hangar, Spiget,    │    │
   │   CurseForge, FTB, Mojang/Paper/… versions)    │    │
   ├─ Offsite backups (SigV4 presign) ──────────────┼────┼── S3 bucket (Hetzner OS / R2 / MinIO)
   ├─ Metrics (server_metrics time series)          │    │
   ├─ Public status /api/public/servers/:label      │    │
   ├─ Fleet admin /api/admin/fleet (ADMIN_EMAILS)   │    │
   └─ Provisioner (job queue in Mongo)              │    │
        │ spawns `alchemy deploy|destroy`           │    │
        ▼                                           │    │
 packages/infra/src/game-server.ts  (Alchemy Stack, one stage per game server: gs-<slug>)
   Hetzner.Firewall (game ports + GS_EXTRA_PORTS + 2022/tcp with SFTP)
   Hetzner.Volume (game data, only grows)
   Hetzner.FloatingIp (stable IPv4) + optional DNS records (<slug>, vanity
     <label> via GS_HOSTNAME_LABEL, _minecraft._tcp SRV for Java)
   Hetzner.FloatingIpAssignment "IpAssignment" → the VM while running,
                                               → the location's waker while hibernated (GS_WAKER_SERVER_ID)
   Hetzner.Server (only when GS_RUNNING=true; cloud-init installs Docker)
   Hetzner.Service  ── apps/agent (bundled by Alchemy, systemd unit) ──────────────┘
                         ├─ docker container running the game, data bind-mounted from the Volume
                         └─ SFTP server :2022 (ssh2, sftp subsystem only; logins checked
                            by the control plane over the tunnel via `sftp.auth`)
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
| `scripts` | Operator and CI scripts: `resolve-image-digests.ts` (weekly digest bumps), `platform-backup.ts` / `platform-restore-drill.ts`, `migrate-state.ts`, and `generate-api-reference.ts` (writes the docs' API reference from `@alchemy/shared/openapi`; `--check` runs in `.github/workflows/docs.yml`). |
| `packages/infra` | Alchemy stacks. `src/game-server.ts` — per-customer stack driven by `GS_*` env (see `GameServerStackEnvSchema`). `src/platform.ts` (root `alchemy.run.ts`) — the control-plane stack on Hetzner, including one waker VM per `PLATFORM_WAKER_LOCATIONS` entry. |
| `apps/agent` | Daemon on every game VM. `src/main.ts` exports `runAgent(config)` and `loadAgentConfigFromEnv()`. `src/service.ts` is the `Hetzner.Service` wrapper that Alchemy bundles and runs under systemd. Runtimes: `docker` (production) and `process` (local dev/tests: runs a command directly, no Docker). Also reports players (RCON/console `list`, A2S_PLAYER), guards archive extraction against zip bombs, sweeps stale upload temp files and grows the filesystem after a Volume resize. |
| `apps/waker` | Daemon on the per-location waker VM (Bun, launched by `src/service.ts` like the agent). Polls `GET /internal/waker/v1/assignments`, adds the assigned Floating IPs to `eth0` (label `eth0:wk`), answers Minecraft Java Server List Ping / Login, Bedrock RakNet ping and Source A2S as a sleeping server, and calls `POST /internal/waker/v1/wake` on a real join attempt. TCP binds `0.0.0.0` (destination = `localAddress`); UDP binds per Floating IP (`ip_nonlocal_bind`). |
| `apps/server` | Hono API: auth, REST + browser WS, tunnel hub, access control (owner/member permissions on every route, WS frame and AI tool), provisioner (`alchemy` driver for Hetzner, `local` driver that spawns the agent as a child process for development; redacted job logs, graceful drain), scheduler, notifier, health probes, waker API, Modrinth proxy, streaming multipart uploads, Polar webhooks + plan changes + lease-guarded usage metering outbox, AI server-admin assistant. |
| `packages/db` | Mongoose models: `GameServer` (v4: `agent` info, `subdomain`, `customDomains`, `extraPorts`, `publicStatus`, `sftpEnabled`, trial fields), `ProvisionJob` (TTL: 30 d after success/cancel, 90 d after failure; v4 `priority`, `runAfter`, `scope`), `ActivityLog` (v4 `actorType`, `keyId`), `UsageRecord`, `ServerMember`, `ServerInvite`, `Schedule`, `InstalledModRecord` (v4 `source`), `WakerNode`, `NotificationChannel`, `NotificationOutbox`, `PlatformLock`; v4 `BackupRecord`, `FleetRollout`, `ProvisionerSlot` + `ProvisionerState` (global leases, Hetzner backoff), `ServerMetric` (time series, per-sample TTL), `SftpCredential`, `TrialAccount` (free minutes per user), `TrialClaim` (one trial per canonical email), `WsTicket` (TTL); plus Better Auth collections (TTL on sessions and verifications; v4 `apikey` from `@better-auth/api-key`). |
| `packages/auth` | Better Auth + Polar plugin (products from `POLAR_PRODUCTS`, webhooks) + API key plugin (`agc_` prefix, scope in metadata, per-key rate limit). |
| `apps/web` | Next.js: landing, pricing, deploy wizard, dashboard (owned + shared servers), server panel (console via xterm.js, file manager + Monaco editor, players, schedules, mods, settings with plan and members, backups, activity), invite accept page `/invite/[token]`. |
| `apps/native` | Expo app: server list (owned + shared, "Shared" badge, free-trial hours chip, "Wakes on join"; recommended plan per game when empty), power, live console, players (kick), recent provisioning jobs (`JobSummaryDto`, never the log), low-disk banner (`disk` WS frame, stats fallback for old agents), free-trial banner, outdated-agent hint (`agentOutdated`), public status page link (`EXPO_PUBLIC_WEB_URL` + `/s/<label>`), plans in price order with the recommended plan (owners), complete payment; controls hidden without the matching permission. Unknown WS frames (e.g. `backupRecord`) are dropped. v4 helpers live in `lib/server-extras.ts`. |
| `apps/extension` | WXT browser extension: popup with server status, "Shared" badge, free-trial hours chip, quick power actions (with `power`), "Wakes on join" footer, latest job summary of changing or failed servers, recommended plan per game with a deploy-wizard link when empty, complete payment. No zod in the popup: catalog, job and trial bodies are validated by hand. |
| `apps/fumadocs` | User + operator docs (panel guides incl. worlds, versions, SFTP, domains, extra ports, public status, metrics; free trial; security; offsite backup bucket setup; operations incl. fleet rollouts; disaster recovery) and the generated API reference (`content/docs/api/reference/*`, one page per `API_ROUTES` tag; do not edit by hand). |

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

## v4 features

**Compatibility rules.** New agent abilities are negotiated through
`hello.features` (`offsite-backups`, `worlds`, `sftp`, `agent-health`,
`agent-requests`); the control plane only calls a gated RPC after
`hasAgentFeature` (else `409 agent_outdated`), and agent→control requests
(`request`/`response` frames, today only `sftp.auth`) are only sent when
`welcome.controlFeatures` lists `agent-requests`. DTOs that old clients parse
strictly get no new enum values: the free trial runs on plan `spark` with
`GameServerDto.trial`, and DNS/firewall/port changes are `redeploy` jobs with
`scope: "network"` (the VM keeps its running state).

**Offsite backups (F2).** `BACKUP_S3_*` on the API. The control plane creates the
multipart upload and presigns 64 MiB part URLs (6 h); the agent PUTs byte ranges
(`backup.upload`, ≤ 100 parts per call, 4 in parallel) and returns ETags; the
control plane completes and records a `BackupRecord` (sha256, location
local/remote/both, plan `backupSlots`/`backupRetentionDays`). `GET /backups` merges
agent and DB records and works while hibernated. Remote-only restores use
`backup.fetch` with a presigned GET whose host must be the bucket
(`isAllowedBackupUrl`); downloads 302 to a 15-minute presigned GET. A nightly
sweep (03:00 UTC, platform lock) expires copies, removes deleted servers' copies
after 7 days and aborts stale multipart uploads.

**API keys and OpenAPI (F3).** `@better-auth/api-key` keys (`agc_…`, hashed) carry
a scope `{serverIds, permissions, ownerKey}` in metadata; each request's access is
`apiKeyAccess(liveAccess, scope)`, so a key never exceeds its user's current
access. `auth: "session"` routes refuse keys (`session_required`). Browser sockets
can use single-use 30 s `wst_` tickets. `@alchemy/shared/openapi` lists every route
(`API_ROUTES`) and builds the document served at `/api/openapi.json`; a server
test checks the registry matches the mounted Hono routes, and
`scripts/generate-api-reference.ts` renders the docs reference from it.

**Fleet (F4).** `hello` persists `GameServer.agent` (build id, features, egress
status); agents whose `buildId` differs from the current bundle are outdated.
Operators (`ADMIN_EMAILS`, verified) get `/admin` and `/api/admin/fleet/*`
(also `/internal/admin/v1/fleet/*` with `ADMIN_TOKEN`): canary + batched
redeploys with a failure threshold, halt/resume/cancel. Jobs are claimed by
`{priority, runAfter, createdAt}` (interactive < background < fleet), at most
`PROVISIONER_GLOBAL_CONCURRENCY` across instances (`provisioner_slots` leases),
and a Hetzner 429 pauses claiming platform-wide.

**Domains (F5).** One vanity label per server (`<label>.<GS_DNS_ZONE>`, A/AAAA
plus a `_minecraft._tcp` SRV for Java; the slug record stays). Custom domains are
verified by a TXT record (`_alchemy-verify.<host>`) and a CNAME to the slug
hostname `<slug>.<GS_DNS_ZONE>` (never the vanity label, which can change hands),
or an A record to the Floating IP; the verified one becomes `connectAddress`.

**Content (F6–F8).** Modpacks from Modrinth, CurseForge (`CF_API_KEY`, used only
by the search proxy, never in the container) and FTB are installed by setting the
itzg variables after an automatic backup and reinstalling; preflight compares the
pack's memory and disk needs with the plan. Plugin servers can also install from
Hangar and Spiget (download hosts allowlisted per source; Spiget's 302 resolved on
the control plane). The version switcher proxies Mojang, Paper Fill v3, Purpur,
Fabric, Quilt, Forge and NeoForge (1 h cache, stale on error), compares versions
numerically (`26.x` scheme) and requires confirmation for downgrades. Worlds are
managed by `world.*` agent RPCs (nested-root detection, split/vanilla layout
conversion, `.mcworld` for Bedrock) running as the game uid.

**SFTP (F9).** The agent runs an `ssh2` server (pure-JS crypto under Bun) on
2022 when `GameRuntimeConfig.sftp.enabled`: password auth only, `sftp` subsystem
only. Usernames are `<sftpId>.<slug>`; every password attempt is an `sftp.auth`
agent request that the control plane answers after checking the slug, the
argon2id hash and the user's live `files.read`/`files.write`. Each session's
operations run in a helper dropped to the game uid with the file manager's path
rules. The ed25519 host key lives on the Volume; its fingerprint is reported in
`health` events and shown in the panel. Credential rotation and membership
changes send `sftp.revoke`.

**Free tier (F10).** `TRIAL` in `plans.ts`: Spark, 20 free running hours per user
(`TrialAccount`, decremented by the usage meter), forced 10-minute auto-hibernate, verified email
and optional Turnstile on create, no offsite backups/SFTP/extra ports. At 0 hours
every wake path refuses with `trial_exhausted` (the waker shows
`WAKER_TEXT.trialExhausted`); inactive trial servers are deleted after 30 days
with a 7-day warning. Anti-farming: one trial per canonical email (`TrialClaim`,
unique on the lowercased address with `+tag` stripped and Gmail dots folded;
refusal `email_used`) and at most `TRIAL_MAX_PER_NETWORK` (2) trials per IPv4
address or IPv6 /64 in 30 days (refusal `network_limit`; loopback exempt). Both
refusals are 403 `trial_unavailable` with `details.reason` from
`TrialStatusDto.reason`. Configure Turnstile in production: the limits alone do
not stop scripted sign-ups.

**Metrics (F11).** The control plane folds `stats` events into one sample per
server per minute in the `server_metrics` time-series collection (per-sample
`expireAt` from `plan.metricsRetentionDays`) and serves bucketed series
(`$dateTrunc`) with upgrade and hibernate-schedule insights.

**Public status (F12).** Opt-in per server, keyed by the vanity label:
`/api/public/servers/:label` (+ `badge.svg`, + Turnstile-gated `wake`), cached
20 s and rate limited per IP; unknown and disabled labels give the same 404. The
web page is `/s/[label]`.

**Extra ports (F13).** Up to 5 per server (presets Geyser, Simple Voice Chat,
BlueMap, or custom 1024–32767 outside the reserved list), appended to the runtime
config's ports (so every agent publishes them) and passed to the stack as
`GS_EXTRA_PORTS` for the Firewall.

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

**Network edges.** Mod and plugin installs only download from their source's
host (`cdn.modrinth.com`, `hangarcdn.papermc.io`, `cdn.spiget.org`; checked on
the control plane before the `fs.pull` RPC), and offsite restores only from the
backup bucket's host; pull-from-URL and notification webhooks refuse private,
loopback and link-local destinations. The Hetzner Firewall opens only the game's
public ports, the server's validated extra ports and 2022/tcp while SFTP is
enabled (+ SSH only if `GS_SSH_KEYS` is set); waker firewalls open the catalog's
game ports.

**API keys, SFTP, third parties.** API keys are hashed, scoped and intersected
with live access on every request; they can't manage keys, SFTP credentials or the
account. SFTP logins are verified by the control plane (the agent never holds
hashes), and every SFTP operation runs as the game uid inside the data root. The
CurseForge key and bucket credentials never leave the control plane; agents get
only presigned URLs. Public status pages expose no ids, owners or plan details.

**Operations.** `/health/live` and `/health/ready` (503 when Mongo is down, a loop
missed 3 ticks, or while draining); SIGTERM drains the provisioner
(`PROVISIONER_DRAIN_MS`, default 20 min) before aborting and requeueing jobs.
Control-plane DR: Postgres Alchemy state in production, or restic backups of
`.alchemy` (hourly) and `mongodump` (nightly, unless `MONGO_HAS_PITR=1`) to
`PLATFORM_BACKUP_S3_*`, recorded in `platform_meta.lastBackupAt`. Hetzner Volumes
have no snapshots; customer game data gets an offsite copy through v4 offsite
backups when `BACKUP_S3_*` is configured.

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

After changing a route or schema in `packages/shared/src/openapi.ts` (or the
schemas it references), run `bun scripts/generate-api-reference.ts` and commit the
regenerated `apps/fumadocs/content/docs/api/reference/*`; CI fails otherwise.
