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
optional: unset, its feature is hidden (`CatalogFeatures`). v5 is launch
readiness: a repriced lineup that covers Hetzner's costs (checked by a script),
the Floating IP as an opt-in **Static IP + wake-on-connect** add-on, live
Hetzner availability with sold-out and waitlist states, shared per-game
Firewalls, a capacity gauge, versioned legal consent, explicit Minecraft EULA
acceptance, and account deletion and data export. v6 hardens the launch:
password reset, two-factor authentication, a sessions list and an account audit
log; Slack notifications; a public platform status page; log drains, error
tracking, Prometheus metrics and watchdog alerts for operators; a clean
`host.prepareShutdown` before a VM is deleted; and game egress through the
Floating IP (SNAT).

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
   ├─ Notifier (outbox → Discord, Slack, webhook,   │    │
   │   email)                                       │    │
   ├─ Health  /health/live, /health/ready           │    │
   ├─ Watchdog (alerts → ADMIN_EMAILS, ops webhook) │    │
   ├─ /internal/metrics (Prometheus, bearer)        │    │
   ├─ Platform status /api/status (public)          │    │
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
   the game's shared Firewall (GS_FIREWALL_ID, CustomerBase stack)
     + a per-server Hetzner.Firewall only for GS_EXTRA_PORTS / 2022/tcp with SFTP
   Hetzner.Volume (game data, only grows)
   Hetzner.FloatingIp (Static IP add-on only: GS_STABLE_IP=true) + optional DNS records
     (<slug>, vanity <label> via GS_HOSTNAME_LABEL, _minecraft._tcp SRV for Java)
   Hetzner.FloatingIpAssignment "IpAssignment" → the VM while running,
                                               → the zone's waker while hibernated (GS_WAKER_SERVER_ID)
   Hetzner.Server (only when GS_RUNNING=true; GS_IMAGE golden snapshot or ubuntu-24.04,
                   GS_SERVER_TYPE capacity fallback or the plan's type)
   Hetzner.Service  ── apps/agent (bundled by Alchemy, systemd unit) ──────────────┘
                         ├─ docker container running the game, data bind-mounted from the Volume
                         └─ SFTP server :2022 (ssh2, sftp subsystem only; logins checked
                            by the control plane over the tunnel via `sftp.auth`)
                                                    │
 packages/infra/src/platform.ts  (Platform stack: control VM, web, API supervisor, docs;
                                  wakers only while platform and customers share one project)
 packages/infra/src/customer-base.ts  (CustomerBase stack, customer project: one Firewall per game, wakers)
   per PLATFORM_WAKER_LOCATIONS entry (<loc>, <zone> or <zone>:<n> = n wakers on n
   locations of the zone; launch: eu-central only):
   Hetzner.Firewall "WakerFirewall-<loc>" (every catalog game port)
   Hetzner.Server   "Waker-<loc>" (cx23 / cpx11)    │
   Hetzner.Service  ── apps/waker ──────────────────┘
                         └─ holds hibernated servers' Floating IPs (eth0:wk), answers
                            MC SLP / RakNet ping / A2S as "sleeping", wakes on a join attempt
```

## Packages

| Path | Owner / purpose |
| --- | --- |
| `packages/shared` | **The contract.** `games.ts` (catalog, variable groups, generated secrets, container limits, digest-pinned images, `recommendedPlan`), `plans.ts` (plans → Hetzner server types sorted by price, locations, `validatePlanChange`), `protocol.ts` (agent tunnel frames + RPC methods, `hello.features` + `hasAgentFeature`, tunnel limits, disk events), `api.ts` (REST/WS DTOs, job summary/detail, health, notification DTOs, statuses, every route with its permission, provisioner⇄stack env contract), `permissions.ts` (sub-user permissions), `schedules.ts`, `players.ts`, `mods.ts` (Modrinth targets), `notifications.ts` (events, channel inputs, webhook signing), `waker.ts` (internal waker API); v4 adds `backups-offsite.ts`, `api-keys.ts`, `domains.ts`, `modpacks.ts`, `versions.ts`, `worlds.ts`, `sftp.ts`, `ports.ts`, `metrics.ts`, `public-status.ts`, `turnstile.ts`, `fleet.ts` and `openapi.ts` (route registry behind `/api/openapi.json`); v5 adds `economics.ts` (cost model, margins, live-pricing conversion), `availability.ts` (Hetzner stock, availability DTO, waitlist, capacity gauge), `legal.ts` (documents, placeholders, banner rule, consent versions) and `account-deletion.ts` (deletion flow and DTOs), and extends `plans.ts` (`sellable`, `SELLABLE_PLAN_LIST`, Colossus, `STATIC_IP_ADDON`, launch and coming-soon locations, network zones, v5 `TRIAL`, whole-hour metering), `games.ts` (`eula`, `requiredForPublicPlay`, `firstBootMinutes`) and `api.ts` (`staticIp`, `eula`, client capabilities and `dtoForClient`, export DTO, new stack env); v6 adds `account-security.ts` (password reset paths and schemas, TOTP/backup-code schemas, sessions DTOs and `describeUserAgent`, audit query/DTOs and `auditCsv`) and `observability.ts` (log drains, `PLATFORM_METRICS` + `renderPrometheus`, watchdog alerts, public platform status), and extends `protocol.ts` (`prepare-shutdown` feature, `host.prepareShutdown`/`host.cancelShutdown`, `hello.snat`/`health.snat`), `fleet.ts` (`SnatStatus`, SNAT env/chain names), `notifications.ts` (Slack: `slackMessageFromPayload`), `api.ts` (`AccountDto.security`, activity `ip`/`userAgent`) and `openapi.ts` (`V6_ROUTES`). Import via subpaths: `@alchemy/shared/games`, etc. Do not change shapes without updating every consumer; new fields are optional or defaulted so older agents and clients keep parsing. |
| `scripts` | Operator and CI scripts: `resolve-image-digests.ts` (weekly digest bumps), `platform-backup.ts` / `platform-restore-drill.ts`, `migrate-state.ts`, `generate-api-reference.ts` (writes the docs' API reference from `@alchemy/shared/openapi`; `--check` runs in `.github/workflows/docs.yml`); v5 adds `check-unit-economics.ts` (live Hetzner prices vs plan prices, fails below the margin gate), `hetzner-preflight.ts` (stock per sellable plan × launch location, waker candidates), `heal-game-firewalls.ts` (re-attaches the shared game Firewalls to servers that lost theirs; the platform workflow runs it after every CustomerBase deploy) and `launch-smoke.ts` + `game-probes.ts` (runbook stage 3 against real servers, never in CI). v6 schedules the preflight (daily) and the live unit-economics check (weekly) in `.github/workflows/platform-scheduled.yml`, which opens or closes one `ops-alert` issue per check (`ops-alert-issue.sh`). |
| `packages/infra` | Alchemy stacks. `src/game-server.ts` — per-customer stack driven by `GS_*` env (see `GameServerStackEnvSchema`). `src/customer-base.ts` — v5 shared resources of the customer project (one Firewall per catalog game, and the waker VMs of `PLATFORM_WAKER_LOCATIONS`: `<loc>`, `<zone>` or `<zone>:<n>`). `src/platform.ts` (root `alchemy.run.ts`) — the control-plane stack on Hetzner, including the docs site (and the wakers only while platform and customers share one project). v6: cloud-init adds the Floating IP with `ip addr replace` + `netplan generate` (no `netplan apply` blip) and writes `ALCHEMY_SNAT_IPV4` for the egress SNAT; the Platform stack passes the observability env and `WAKER_LOCATIONS` to the API and keeps `/internal/metrics` behind a bearer; `test/boot-contract.test.ts` renders every game × plan × static-IP cloud-init and parses the agent config it writes. |
| `apps/agent` | Daemon on every game VM. `src/main.ts` exports `runAgent(config)` and `loadAgentConfigFromEnv()`. `src/service.ts` is the `Hetzner.Service` wrapper that Alchemy bundles and runs under systemd. Runtimes: `docker` (production) and `process` (local dev/tests: runs a command directly, no Docker). Also reports players (RCON/console `list`, A2S_PLAYER), guards archive extraction against zip bombs, sweeps stale upload temp files and grows the filesystem after a Volume resize. v6: `host.prepareShutdown` / `host.cancelShutdown` (feature `prepare-shutdown`), the SNAT status in `hello`/`health`, and `fs.pull` pinned to the vetted address on every redirect hop with the VM's own addresses blocked. |
| `apps/waker` | Daemon on the per-network-zone waker VM (Bun, launched by `src/service.ts` like the agent). Polls `GET /internal/waker/v1/assignments`, adds the assigned Floating IPs to `eth0` (label `eth0:wk`), answers Minecraft Java Server List Ping / Login, Bedrock RakNet ping and Source A2S as a sleeping server, and calls `POST /internal/waker/v1/wake` on a real join attempt. TCP binds `0.0.0.0` (destination = `localAddress`); UDP binds per Floating IP (`ip_nonlocal_bind`). |
| `apps/server` | Hono API: auth, REST + browser WS, tunnel hub, access control (owner/member permissions on every route, WS frame and AI tool), provisioner (`alchemy` driver for Hetzner, `local` driver that spawns the agent as a child process for development; redacted job logs, graceful drain), scheduler, notifier, health probes, waker API, Modrinth proxy, streaming multipart uploads, Polar webhooks + plan changes + lease-guarded usage metering outbox, AI server-admin assistant. v5: plans availability and waitlist, capacity gauge, shared game Firewalls, Static IP add-on billing and restarts, legal consent, Minecraft EULA gate, account deletion (grace period + purge) and export, usage monthly minimum. v6: sessions, audit (JSON/CSV) and status routes (`V6_ROUTES`), password-reset mail and 2FA through Better Auth, activity IP/UA with a 90-day sweep, Slack delivery, `host.prepareShutdown` before VM deletes, log drains (`LOG_DRAIN`), `/internal/metrics` and the platform watchdog. |
| `packages/db` | Mongoose models: `GameServer` (v4: `agent` info, `subdomain`, `customDomains`, `extraPorts`, `publicStatus`, `sftpEnabled`, trial fields), `ProvisionJob` (TTL: 30 d after success/cancel, 90 d after failure; v4 `priority`, `runAfter`, `scope`), `ActivityLog` (v4 `actorType`, `keyId`), `UsageRecord`, `ServerMember`, `ServerInvite`, `Schedule`, `InstalledModRecord` (v4 `source`), `WakerNode`, `NotificationChannel`, `NotificationOutbox`, `PlatformLock`; v4 `BackupRecord`, `FleetRollout`, `ProvisionerSlot` + `ProvisionerState` (global leases, Hetzner backoff), `ServerMetric` (time series, per-sample TTL), `SftpCredential`, `TrialAccount` (free minutes per user), `TrialClaim` (one trial per canonical email), `WsTicket` (TTL); v5 `AccountDeletion`, `WaitlistEntry`, `UsageMinimum`; v6 `PlatformStatusSample` (TTL) and `ActivityLog` `ip`/`userAgent` plus a nullable `serverId` for account events; plus Better Auth collections (TTL on sessions and verifications; v4 `apikey` from `@better-auth/api-key`; v6 `twoFactor`). |
| `packages/auth` | Better Auth + Polar plugin (products from `POLAR_PRODUCTS`, webhooks) + API key plugin (`agc_` prefix, scope in metadata, per-key rate limit). v6: `sendResetPassword` (1 h tokens, revokes every session, 3 requests / 15 min per IP) and the `twoFactor` plugin (TOTP, 10 backup codes, 30-day trusted devices). |
| `apps/web` | Next.js: landing, pricing, deploy wizard, dashboard (owned + shared servers), server panel (console via xterm.js, file manager + Monaco editor, players, schedules, mods, settings with plan and members, backups, activity), invite accept page `/invite/[token]`. v4: account API keys and SFTP, domains, extra ports, public status pages `/s/[label]`, metrics, operator `/admin`. v5: availability-aware pricing and wizard with waitlists, Static IP add-on, legal pages and consent banner, EULA prompt, `/support`, account data export and deletion. v6: "Forgot password?" (`/forgot-password`, `/reset-password`), the 2FA sign-in step `/sign-in/two-factor`, `/account/security` (Two-factor authentication and Sessions cards) and `/account/audit` (Download CSV), Slack channels, the `/status` page and footer link, and `/.well-known/security.txt`. Components come from `packages/ui`. |
| `apps/native` | Expo app: server list (owned + shared, "Shared" badge, free-trial hours chip, "Wakes on join"; recommended plan per game when empty), power, live console, players (kick), recent provisioning jobs (`JobSummaryDto`, never the log), low-disk banner (`disk` WS frame, stats fallback for old agents), free-trial banner, outdated-agent hint (`agentOutdated`), public status page link (`EXPO_PUBLIC_WEB_URL` + `/s/<label>`), plans in price order with the recommended plan (owners), complete payment; controls hidden without the matching permission. Unknown WS frames (e.g. `backupRecord`) are dropped. v4 helpers live in `lib/server-extras.ts`. v5 (`lib/v5.ts`): sends the `plans-v5` capability (REST header, WS `?caps=`), offers only sellable plans (retired ones only as the current plan), "address may change on wake" without a static IP, an EULA notice that opens the web panel, legal links and a consent notice on sign-up, and **Export my data** (share sheet) and **Delete account** (Apple requirement) on the Account screen. v6 (`lib/two-factor.ts`, `components/two-factor-prompt.tsx`): sign-in answers a `twoFactorRedirect` with a TOTP / backup-code modal ("Trust this device"), and "Forgot password?" opens `<web>/forgot-password`. |
| `apps/extension` | WXT browser extension: popup with server status, "Shared" badge, free-trial hours chip, quick power actions (with `power`), "Wakes on join" footer, latest job summary of changing or failed servers, recommended plan per game with a deploy-wizard link when empty, complete payment. No zod in the popup: catalog, job and trial bodies are validated by hand. v5: sends the `plans-v5` capability header, filters `sellable: false` plans out of offers, shows "address may change on wake" without a static IP, and links a pending Minecraft EULA to the web panel. It has no sign-in form (signed-out users go to the web `/login`), so 2FA and password reset need nothing here; v6 `test/auth.test.ts` pins that. |
| `apps/fumadocs` | User + operator docs (panel guides incl. worlds, versions, SFTP, domains, extra ports, public status, metrics; plans and billing, Static IP, regions, free trial, account, legal and Minecraft EULA; troubleshooting per game; security; shared firewalls, Hetzner limits, unit economics, launch runbook; offsite backup bucket setup; operations incl. fleet rollouts; disaster recovery). Plan, port, variable, location and backup-slot tables are generated from `@alchemy/shared` at build time (`src/components/catalog.tsx`), plus the generated API reference (`content/docs/api/reference/*`, one page per `API_ROUTES` tag; do not edit by hand). v6 adds account security, Slack notifications, platform status and self-hosting observability; the metric, alert, log-drain, status-component and audit-CSV tables are generated from `@alchemy/shared` (`src/components/observability.tsx`). |
| `packages/ui` | Shared shadcn/ui component library (Base UI primitives, Tailwind v4 `globals.css`, hooks) used by `apps/web`; imported via `@alchemy/ui/components/*`, `@alchemy/ui/lib/*`, `@alchemy/ui/hooks/*`. |
| `packages/e2e` | Playwright end-to-end suites (`tests/core`, `tests/v5`, `tests/v6`) against a local stack (API with the `local` driver, production web build, mail sink and test seams); `bun run e2e`, run by `.github/workflows/e2e.yml`. See `docs/testing.md`. |
| `packages/config` | Shared TypeScript configuration (`tsconfig.base.json`) extended by the workspaces. |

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
   subscription lapse): `ProvisionJob{action:"hibernate"}` → `host.prepareShutdown`
   (v6, agents with the feature) → deploy with
   `GS_RUNNING=false` (Server + Service removed, Volume/IP/Firewall kept). When
   the server has auto-wake and its network zone has a live waker (a fresh
   `WakerNode` or a `WAKER_SERVER_IDS` override) with fewer than
   `MAX_IPS_PER_WAKER` (18) Floating IPs, the provisioner passes the
   least-loaded one as `GS_WAKER_SERVER_ID` and the Floating IP is assigned
   to it; with every waker full the hibernate goes ahead without
   wake-on-connect and operators are alerted.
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
9. Delete → `host.prepareShutdown` (v6) → `alchemy destroy` for the stage, then soft delete (members,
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

## v5 launch readiness

**Compatibility.** Every v5 field is optional. `colossus` is a new `PlanId` that
pre-v5 native and extension builds would reject in strictly parsed WS frames, so
clients announce `plans-v5` (`X-Alchemy-Client-Capabilities` on REST, `?caps=` on
WS) and the server passes every `GameServerDto` through `dtoForClient`, which
maps `colossus` → `titan` for clients without it. New error codes reach old
clients only as `ApiError` bodies they display as text.

**Plans (B1).** `SELLABLE_PLAN_LIST` (Spark, Ember, Blaze, Colossus) is what
pricing, the wizard, checkout, plan-change targets and the clients offer.
Inferno and Titan stay in `PLAN_LIST` for existing servers (`sellable: false`,
`successorPlanId` for a free move that keeps the larger Volume; `volumeFloorGb`
never shrinks an existing Volume).

**Static IP add-on (B2).** `GameServer.staticIp` (true for pre-v5 servers, false
for new ones and always for trials) becomes `GS_STABLE_IP`. Without it the stack
has no Floating IP, DNS follows the VM's IPv4 and the address may change on
wake; auto-wake requires it. Billing: a second Polar product (`static-ip`) in
subscription mode, the `static_ip` meter state in usage mode. The Floating IP
is part of the VM's boot config, so turning the add-on on or off (PATCH, the
add-on checkout, a lapsed add-on) restarts a running server: hibernate, then
wake (`applyStaticIpToStack`; the DTO's `statusMessage` is
`STATIC_IP_RESTART_MESSAGE` and the activity says so). A hibernated stack only
gets a network redeploy. Network jobs of a running VM run with
`GS_NETWORK_ONLY=true` and keep the deployed setting (`GS_STABLE_IP` from a
recorded `floatingIpId`), so they never replace the VM.

**Availability and capacity (B3, B5, M5).** `GET /api/plans/availability` from
Hetzner's `GET /v1/server_types` (10-minute cache); checkout and create answer
`409 capacity_unavailable` (sold out, region closed, account limit) before any
Polar call. Wakes retry 5/15/60 minutes, then may use a same-memory CPX type
(`GS_SERVER_TYPE`) for existing servers only. Launch locations are fsn1, nbg1
and hel1; ash, hil and sin are coming soon with a waitlist. The capacity gauge
counts resources against `HETZNER_LIMIT_*`: alert at 80%, refuse creates at
90%. Hetzner limits span the whole account, so the gauge adds the platform
project's usage (`PLATFORM_HCLOUD_TOKEN` on the API, read-only is enough) to
the customer project's; it also lists the Floating IPs routed to each live
waker.

**Shared firewalls (B4).** The CustomerBase stack declares one Firewall per
game (SFTP included); stages reference it by `GS_FIREWALL_ID`, keeping the
account far below Hetzner's Firewall limit. Only a server's first extra ports
add a per-server Firewall, so that PATCH is refused (`capacity_unavailable`)
when one more Firewall would reach 90%.

**Legal and EULA (B6, B7, H7).** Versioned consent (`LEGAL_VERSION`) at sign-up
and on change; templates with `{{COMPANY_NAME}}`-style placeholders and a
"review with counsel" banner. Minecraft servers need explicit EULA acceptance
before `EULA=TRUE` reaches the container (existing servers are asked before
their next user-initiated restart or redeploy). Account deletion destroys owned
servers and cancels subscriptions at once and purges after a 14-day grace
period; `GET /api/account/export` returns the account as JSON.

## v6 launch hardening

**Compatibility.** As before, everything is optional or feature-gated: the agent
advertises `prepare-shutdown` in `hello.features`, `hello.snat`/`health.snat` are
optional, `AccountDto.security` and activity `ip`/`userAgent` are optional, and
Slack only became creatable (the kind already existed in DTOs). Older agents are
simply not asked to prepare a shutdown; older clients ignore the new fields.

**prepareShutdown (M1).** Before any job that deletes the VM (hibernate, destroy,
plan change, full redeploy; not a network-only redeploy) the provisioner calls
`host.prepareShutdown { reason, unmount }` when the agent is connected and
advertises the feature (otherwise it logs the skip). The agent enters a
`shuttingDown` state (mutating RPCs answer `busy`, read-only ones keep working),
stops crash restarts and its timers and the SFTP listener, stops the game like
`power.stop`, runs `sync` and unmounts the Volume's mount (never `umount -l`),
returning `{ stoppedGame, synced, unmounted, durationMs }`. The call is
idempotent and best effort: an error or timeout (`PREPARE_SHUTDOWN_TIMEOUT_MS`,
3 min) is logged on the job and the delete goes ahead. If the job fails before
the VM is deleted, `host.cancelShutdown` remounts and restarts the timers (the
game stays stopped). This replaces deleting a VM with ext4 still mounted and the
game still writing.

**SNAT (H1) and the Floating IP (M2).** With the Static IP add-on, cloud-init
adds the Floating IP with `ip addr replace` and persists it with a netplan file
plus `netplan generate` (no `netplan apply`, which dropped every connection,
the agent tunnel included). It writes `ALCHEMY_SNAT_IPV4` to
`/etc/alchemy/egress.env`; `alchemy-egress` then installs the `nat` chain
`ALCHEMY-SNAT` (`-s <game subnet> ! -d <game subnet> -j SNAT --to-source <floating
ip>`) jumped from the top of `POSTROUTING`, ahead of Docker's MASQUERADE, so
Steam and master servers see the address players connect to. Without the key the
chain is removed. A failed SNAT install never stops the server: it runs with
egress from the VM address and the agent reports `missing`. The agent reports `snat: active | missing | off | unknown`,
stored with the egress status in `GameServer.agent`.

**Observability (OBS-1/2/3, L13).** `LOG_DRAIN` (`otlp`, `axiom`, `sentry`, from
`parseLogDrains`) ships evlog events off the control VM next to the journal;
production refuses to boot with an unknown drain or a missing drain variable;
Sentry gets error-level events only. `GET /internal/metrics` (only with
`METRICS_TOKEN`, constant-time bearer; 404 otherwise; Caddy answers 404 to
requests without the bearer) renders `PLATFORM_METRICS`: readiness gauges, capacity
ratios, open alerts, per-instance HTTP / job / notification counters and the
`alchemy_wake_to_ready_seconds` histogram (wake request → agent reports
`running`, by location and `WakeSource`). The **watchdog** runs every minute under
a `platform_locks` lease: `platformAlertsFromHealth(readiness(), {
expectedWakerLocations: WAKER_LOCATIONS })` is diffed against the open set in
`platform_meta`; opening, every 6 h while open, and resolving mail `ADMIN_EMAILS`
and post to `OPS_ALERT_WEBHOOK_URL` (Discord or Slack by URL). Alerts:
`mongo_down`, `not_ready`, `waker_stale` (per location, including expected ones
that never polled), `provisioner_backlog`, `usage_backlog`, `state_backup_stale`.
External monitoring of `/health/ready` stays an ops task. Deploy inputs (in
`platform.yml`): secrets `OTEL_EXPORTER_OTLP_HEADERS`, `AXIOM_TOKEN`, `SENTRY_DSN`,
`METRICS_TOKEN`, `OPS_ALERT_WEBHOOK_URL`; vars `LOG_DRAIN`,
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `AXIOM_DATASET`,
`SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` (default: the deployed commit) and
`WAKER_LOCATIONS`. `platform-scheduled.yml` needs a `platform` GitHub environment
with a read-only `HCLOUD_TOKEN` and no required reviewers; a failing check opens
or comments on one `ops-alert: <check> failing` issue (label `ops-alert`), closed
by the next green run.

**Platform status (L12/M16).** `GET /api/status` (public, cached 30 s) is
`platformStatusFromHealth(readiness())`: components `api`, `provisioning` and
`wake`, never counts or locations. Each watchdog tick stores a sample in
`platform_status_samples` (TTL 90 days), folded into daily `uptimePct` / `worst`
history. The web app renders `/status`; the footer links `STATUS_PAGE_URL` when
set, else `/status`.

**Account security (U6, L8).** Better Auth endpoints under `/api/auth/*`:
`request-password-reset` (always 200, rate limited 3 / 15 min per IP; the mailed
link redirects to the web `/reset-password?token=` or `?error=INVALID_TOKEN`),
`reset-password` (revokes every session), and the `twoFactor` plugin (TOTP with
issuer "Alchemy Game Cloud", 10 backup codes, 30-day trusted devices). A sign-in
of a 2FA user answers `{ twoFactorRedirect: true }` plus a signed, 10-minute
two-factor cookie; web (`/sign-in/two-factor`) and native (modal) then call
`verify-totp` or `verify-backup-code`. The extension has no sign-in and reuses the
web session. API keys bypass 2FA by design (they are created inside a 2FA session
and cannot manage the account). Own routes, session only (`session_required` for
keys): `GET /api/account/sessions` (no tokens; device from `describeUserAgent`),
`DELETE /api/account/sessions/:id` (404 for other users' ids), `POST
/api/account/sessions/revoke-others`, and `GET /api/account/audit` (own actions,
everything on owned servers and `account.*` events; `format=csv` streams
`auditCsv`, RFC 4180 with formula-injection guards, at most 10 000 rows). Activity
entries carry the client IP (same trusted-proxy logic as the rate limiter) and
user agent (≤ 512 chars), visible only to the actor and the server owner and
unset after `ACTIVITY_IP_RETENTION_DAYS` (90) by a daily, lease-guarded sweep.

## v7 product polish and platform trust

**Compatibility.** Everything is additive: the agent advertises `crash-report`
and `fs-search` in `hello.features`; `GameServerDto.lastCrash` and
`FleetAgentDto.hostKeyFingerprint` are optional; the `state` event's
`crashReport` is optional; schedule templates are client-only data over the
existing schedule routes. Older agents never get `fs.search` (the route answers
`409 agent_outdated`) and send crash events without a report; older clients
ignore the new fields. The contract is pinned by
`packages/shared/src/v7-contract.test.ts`.

**Crash incidents (P1).** On the transition to `crashed` (and on giving up in a
crash loop) an agent with `crash-report` looks for the newest
`crash-reports/crash-*.txt` or `hs_err_pid*.log` written in the last 5 minutes,
reads at most 64 KiB as the game uid without following symlinks out of the data
dir (bounded by a 2 s timeout so the state event is never delayed) and attaches
`crashReport { path, excerpt, truncated }`. `tunnel/agent-hooks.ts` stores a
`CrashIncident` (`packages/db`; TTL 30 days, at most 20 per server): the last
200 console lines from the ring and the excerpt, both through `redactSecrets`,
and `matchCrashSignatures(...)` over them (`CRASH_SIGNATURES` in
`@alchemy/shared/crashes`: out of memory, Java version, missing mod dependency,
mod load failure, port in use, corrupted world, EULA, disk full, Steam
validation; ids are never reused). A crash within 10 minutes with the same
signature set folds into the previous incident (`occurrences`+1, state
`crash_loop`). `server.crashed`/`server.crash_loop` notifications append
`crashCauseSuffix(ids)`. Clients get `lastCrash` (a `CrashSummaryDto`, only with
`console.read`) and `GET /api/servers/:id/crashes`; the web panel shows a banner
for 6 h with an action button per signature (`plan`, `version`, `mods`, `ports`,
`files`, `settings`), a crashes list on the Activity tab and "Explain with
assistant", which prefills `explainCrashPrompt(id)` for the AI tool
`readCrashIncident`. The native app shows the summary read-only.

**File search (P7).** `fs.search` (feature `fs-search`) walks breadth-first
from `root` as the game uid with `lstat` only, skipping `FILE_SEARCH_SKIP_DIRS`;
names match with `fileNameMatcher` (substring, or an anchored `*`/`?` glob),
content is a literal line match in text files up to `maxFileBytes` (binary sniff
of the first 8 KiB, `isContentSearchSkipped` extensions), at most 5 matches per
file with `searchPreview`. It stops at `maxResults`, 20 000 entries or 5 s with
`truncated: true`, and is allowed while the agent is shutting down (read-only).
`GET /api/servers/:id/files/search` [files.read] charges the `files` limiter and
uses a 20 s RPC timeout; the AI tool `searchFiles` uses the same RPC.

**Schedule templates (P2) and console tools (P5).** `SCHEDULE_TEMPLATES` turns
a server context (game, time zone, trial, offsite availability) into
`CreateScheduleInput` drafts that the web editor prefills; the user reviews and
saves through the normal route, so the server is unchanged.
`scheduleTemplatePermissions` greys out templates whose steps the caller cannot
run. The quick commands and the templates share `broadcastCommand` /
`saveWorldCommand`. The web console adds xterm search, per-game level filters
over a stripped-ANSI copy of the buffer, a one-time 5000-line history load and a
log download; the native console has a plain text filter.

**Native backups (P6).** The app parses `GET /backups` with the shared
`BackupRecordDtoSchema` (tolerating the v3 shape without locations), and offers
back up now, copy offsite (`CatalogFeatures.offsiteBackups` plus a free slot),
download (the authenticated 302 is resolved by aborting the request as soon as
the redirect's headers arrive, and the presigned URL opens in the browser, so the
archive never passes through the app), restore and delete. `backupRecord` frames
(and status changes on `backup` frames) trigger a refetch.

**Host-key pinning (L5).** With `INFRA_HOST_KEYS=1` (platform, wakers, docs) or
`GS_HOST_KEYS=1` (game stacks; the provisioner sets it when the API has
`INFRA_HOST_KEYS=1`), each stack derives an ed25519 host key from a persisted
32-byte `Random` seed (`packages/infra/src/host-keys.ts`) and wraps the boot
script in a `#cloud-config` that installs it (`ssh_deletekeys`, `ssh_keys`, the
old script run from `/var/lib/alchemy/boot.sh`); disabled, the user data is
byte-for-byte the previous one. A pinned-version patch of Alchemy
(`patches/alchemy@2.0.0-beta.83.patch`, upstream PR pending) adds
`hostPublicKey` to its SSH client: a one-line `known_hosts`,
`StrictHostKeyChecking=yes`, and a `host_key_mismatch:` error on a different key.
The provisioner stores the `hostKeyFingerprint` output, never retries a
mismatch (job fails as `internal`) and sends an ops alert.

**Secret rotation (L3).** `BETTER_AUTH_SECRETS` (`"2:new,1:old"`, current
first) is passed to Better Auth as `secrets`; `lib/secret-box.ts` seals
`v2.<keyVersion>.<iv>.<tag>.<ct>` with the current key, opens with the named
version (v1 payloads try every key), and the notifier re-seals lazily
(`apps/server/src/cli/rotate-platform-secret.ts --dry-run|--reseal` does it in
bulk). Generated runtime fallbacks derive from the oldest key (or
`RUNTIME_SECRET_VERSION`) so they survive a rotation. Better Auth signs and
verifies session cookies with the current key only, so a rotation signs every
user out. `WAKER_TOKEN_PREVIOUS` is accepted next to `WAKER_TOKEN` (timing-safe),
answered with `x-waker-token-stale` and counted in
`alchemy_waker_auth_previous_total{location}`, never as an auth failure; wakers
log one warning. The runbook is in the operations docs.

**Bus eviction (L14).** The console `RingBuffer` is a fixed circular buffer
(O(lines) push) with a 1 MiB byte cap. `bus.evict(serverId)` drops stats,
players and disk caches (and the console tail unless someone is subscribed)
when a hibernate job succeeds; the maintenance tick also drops caches of
servers with no subscribers and no output for 30 minutes.

**Local dev stack (M17).** `bun run setup` (Bun version check, `.env` files
from `.env.example` with generated `BETTER_AUTH_SECRET` and `WAKER_TOKEN`, the
mongod binary, `env:generate`), `bun run dev:stack` (persistent mongod in
`.dev/mongo` or `DEV_MONGO_URL`, mail sink with an HTML inbox on 3999, API on
3000 with the local driver and billing off, `next dev` on 3001, `--with-native`
for Expo) and `bun run seed` (idempotent demo accounts, a shared server, a
notification channel, a waitlist entry, all through the product's API). The code
is `packages/e2e/src/dev/`, reusing the e2e stack's process and mongo helpers;
test routes stay off. With GitHub Actions unavailable, `bun run coverage`
(`packages/e2e/src/ci/coverage-run.ts`) runs every unit suite locally against
committed coverage floors.

## Unit economics

Defined in `packages/shared/src/economics.ts`; all amounts in USD cents
excluding VAT.

- **Cost of a running hour** = the server type's hourly price + its primary
  IPv4 + the plan's Volume (GB-month ÷ 730). **A hibernated hour** = the Volume
  only. **The Static IP add-on** costs one Floating IPv4 per month for as long as
  the server exists. A month at duty cycle _d_ caps the server at its monthly
  price.
- **Gross margin** = (price − cost) ÷ price. **Net margin** subtracts Polar's
  fee (`POLAR_FEE`, 7% + 50¢ per invoice) from the price first.
- **Gate:** every sellable price (monthly, running/h, hibernated/h, both add-on
  prices) needs `MIN_SELLABLE_MARGIN` (10%) gross margin. Unit tests also keep a
  5% net margin running all month and every usage rate ≥ 1.15 × cost.
- **Hour rounding.** Hetzner bills each VM per started hour and every wake
  creates a VM, so usage bills each VM's running time in whole hours
  (`billedRunningMinutes`, ≥ 60) and idle auto-hibernate fires 5 minutes before
  a paid hour ends (`idleHibernateAtMinutes`).
- **Current prices only.** Hetzner keeps old prices only for existing servers;
  wakes, plan changes and some redeploys create new VMs at today's price.
- **FX.** Live EUR prices are converted at `EUR_TO_USD_BUFFERED` (1.19); a
  stronger euro erodes margins.
- **Polar.** Usage meters price per minute (`pricePerMinuteCents`); usage
  invoices have a $3.00 monthly minimum (`USAGE_MINIMUM_MONTHLY_CENTS`).
- **Check:** `HCLOUD_TOKEN=… bun scripts/check-unit-economics.ts` reads
  `GET /v1/pricing`, prints cost vs price per plan and exits 1 when any sellable
  price is below the gate (`--snapshot` uses `COST_ASSUMPTIONS` offline). Run it
  before any Polar price change and on Hetzner price announcements; it also runs
  weekly against live prices in `.github/workflows/platform-scheduled.yml` (next
  to the daily `hetzner-preflight`), which opens an `ops-alert` issue when it
  fails.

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

Per-server `NotificationChannel`s (at most 10; `discord`, `slack` (v6), `webhook`,
`email`) subscribe to the v1 events
in `NOTIFICATION_EVENTS`: `server.crashed`, `server.crash_loop` (4 crashes in 10
min), `server.woke`, `server.hibernated`, `backup.failed`, `schedule.failed`,
`disk.low` and `billing.payment_failed`.

```
bus / lifecycle hooks ─► Notifier ─► notification_outbox (one entry per channel × event)
                                        │ worker tick (lease, up to 8 attempts,
                                        │ backoff 30 s … 1 h, Retry-After on 429)
                                        ▼
        Discord embed · Slack incoming webhook · signed webhook POST · Resend email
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
- Slack (v6): `https://hooks.slack.com/services/…` targets only; the body is
  `slackMessageFromPayload` (user text escaped, so no `<!channel>` injection).
  Only HTTP 200 counts as delivered; `404 no_service` and `410` count toward
  auto-disable at once.
- Routes: CRUD `/api/servers/:id/notifications` and `POST …/:nid/test` [settings].

## Security model

**Tenancy.** Every game server is its own Hetzner VM. Customer VMs live in a
separate Hetzner project (`PROVISIONER_HCLOUD_TOKEN`), so an abuse lock on one
tenant can't take down the control plane; the Platform stack warns when the
provisioner and platform tokens are missing or equal. Floating IPs only move
within one project, so the wakers are declared by the **CustomerBase** stack
in the customer project (the Platform stack declares them only while both
share one project). `PLATFORM_WAKER_LOCATIONS` takes `<zone>:<n>` to shard a
zone over n wakers (one per location of the zone, e.g. `eu-central:2` = nbg1 +
fsn1), because Hetzner routes at most 20 Floating IPs to one server; the
control plane picks the least-loaded live waker of the zone for every
hibernate. Migrating from Platform-declared wakers: once the CustomerBase
wakers register, every server pinned to an old waker id is re-hibernated onto
a live one (the zone pass of the waker API, at most as many as there are free
slots), and a `WAKER_SERVER_IDS` entry contradicted by a registered waker of
its location is ignored (logged; remove it).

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
  connections at 200/s (burst 1000) per source; drops are logged. Hetzner itself
  blocks outbound 25 and 465 for every cloud server regardless of
  `GS_ALLOW_SMTP`; only 587 can be opened. v6: with a Floating IP, game egress is
  SNATed to it (`ALCHEMY-SNAT`).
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
  only outside production). v6: password reset (revokes all sessions), optional
  TOTP 2FA with backup codes, user-visible sessions with revoke, and an account
  audit log with IP/UA (see v6 launch hardening).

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
loopback and link-local destinations. v6: `fs.pull` connects to the address that
passed the check (no DNS-rebinding window), re-vets every redirect hop and also
refuses the VM's own addresses, its Floating IP and the game subnet. The Hetzner Firewall opens only the game's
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
`PLATFORM_BACKUP_S3_*`, recorded in `platform_meta.lastBackupAt` (the v6 watchdog
alerts when it is older than 26 h). Hetzner Volumes
have no snapshots; customer game data gets an offsite copy through v4 offsite
backups when `BACKUP_S3_*` is configured.

## Local development

```
bun install && bun run setup
bun run dev:stack        # MongoDB, mail inbox, API, web; keeps running
bun run seed             # second terminal: demo accounts and a server
```

Or by hand: fill `apps/server/.env` and run
`PROVISIONER_DRIVER=local BILLING_MODE=disabled bun run dev`.

The `local` driver starts `apps/agent` as a child process with the `process`
runtime and a data dir under `<LOCAL_DATA_ROOT>/<slug>` (default
`.alchemy-local`, `.dev/data` in the dev stack), so the whole panel works
without Hetzner, Docker or Polar. To try wake-on-connect locally, set
`WAKER_TOKEN` on the API and run `bun run dev` in `apps/waker` against it
(`WAKER_CONTROL_PLANE_URL`, `WAKER_LOCATION`, `WAKER_SERVER_ID`, the derived
`WAKER_TOKEN`, `WAKER_DEV_PORT_OFFSET=10000`): once that waker has polled, a
local hibernate with auto-wake routes a per-server loopback address
(`127.a.b.c`, listed in the waker's assignments) to it, and a Minecraft join
on that address, port 35565, wakes the server. `WAKER_DEV_ASSIGNMENTS` serves static
assignments without a control plane.

The full v2 implementation spec is in `docs/v2-spec.md`; the v4 contract, research and per-component tasks are in `docs/v4-spec.md`; the v5 launch backlog, staged launch runbook and contract are in `docs/v5-backlog.md`; the v6 plan, lane tasks and contract are in `docs/v6-plan.md`; the v7 plan is in `docs/v7-plan.md`. How to run every test suite is in `docs/testing.md`. Security reports: see `SECURITY.md`.

After changing a route or schema in `packages/shared/src/openapi.ts` (or the
schemas it references), run `bun scripts/generate-api-reference.ts` and commit the
regenerated `apps/fumadocs/content/docs/api/reference/*`; CI fails otherwise.
