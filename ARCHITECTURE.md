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
| `packages/shared` | **The contract.** `games.ts` (catalog, variable groups), `plans.ts` (plans → Hetzner server types, locations, `validatePlanChange`), `protocol.ts` (agent tunnel frames + RPC methods, `hello.features`), `api.ts` (REST/WS DTOs, statuses, every route with its permission, provisioner⇄stack env contract), `permissions.ts` (sub-user permissions), `schedules.ts`, `players.ts`, `mods.ts` (Modrinth targets), `waker.ts` (internal waker API). Import via subpaths: `@alchemy/shared/games`, etc. Do not change shapes without updating every consumer. |
| `packages/infra` | Alchemy stacks. `src/game-server.ts` — per-customer stack driven by `GS_*` env (see `GameServerStackEnvSchema`). `src/platform.ts` (root `alchemy.run.ts`) — the control-plane stack on Hetzner, including one waker VM per `PLATFORM_WAKER_LOCATIONS` entry. |
| `apps/agent` | Daemon on every game VM. `src/main.ts` exports `runAgent(config)` and `loadAgentConfigFromEnv()`. `src/service.ts` is the `Hetzner.Service` wrapper that Alchemy bundles and runs under systemd. Runtimes: `docker` (production) and `process` (local dev/tests: runs a command directly, no Docker). Also reports players (RCON/console `list`, A2S_PLAYER), guards archive extraction against zip bombs, sweeps stale upload temp files and grows the filesystem after a Volume resize. |
| `apps/waker` | Daemon on the per-location waker VM (Bun, launched by `src/service.ts` like the agent). Polls `GET /internal/waker/v1/assignments`, adds the assigned Floating IPs to `eth0` (label `eth0:wk`), answers Minecraft Java Server List Ping / Login, Bedrock RakNet ping and Source A2S as a sleeping server, and calls `POST /internal/waker/v1/wake` on a real join attempt. TCP binds `0.0.0.0` (destination = `localAddress`); UDP binds per Floating IP (`ip_nonlocal_bind`). |
| `apps/server` | Hono API: auth, REST + browser WS, tunnel hub, access control (owner/member permissions on every route, WS frame and AI tool), provisioner (`alchemy` driver for Hetzner, `local` driver that spawns the agent as a child process for development), scheduler, waker API, Modrinth proxy, streaming multipart uploads, Polar webhooks + plan changes + usage metering outbox, AI server-admin assistant. |
| `packages/db` | Mongoose models: `GameServer`, `ProvisionJob`, `ActivityLog`, `UsageRecord`, `ServerMember`, `ServerInvite`, `Schedule`, `InstalledModRecord`, `WakerNode`, plus Better Auth collections. |
| `packages/auth` | Better Auth + Polar plugin (products from `POLAR_PRODUCTS`, webhooks). |
| `apps/web` | Next.js: landing, pricing, deploy wizard, dashboard (owned + shared servers), server panel (console via xterm.js, file manager + Monaco editor, players, schedules, mods, settings with plan and members, backups, activity), invite accept page `/invite/[token]`. |
| `apps/native` | Expo app: server list (owned + shared, "Shared" badge), power, live console, players (kick), complete payment; controls hidden without the matching permission. |
| `apps/extension` | WXT browser extension: popup with server status, "Shared" badge, quick power actions (with `power`), auto-wake hint, complete payment. |
| `apps/fumadocs` | User + operator docs. |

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

## Security model

- Agents never accept inbound management connections; they authenticate to the
  control plane with a per-server random token (control plane stores only its
  sha256) and the server id.
- All file paths are relative to the data root; the agent rejects absolute
  paths, `..` escapes and symlinks that resolve outside the root. Because the
  game container can swap symlinks between that check and the operation, the
  real containment is that every file-manager write runs in a helper process
  that drops to the game's uid/gid first — it can only touch what the game
  itself could. Archives are pre-scanned (entries ≤ 200k, uncompressed size ≤
  min(50 GiB, 90% of free disk)) before extraction.
- Every `/api/servers/:id/*` route checks owner or member permission
  (`@alchemy/shared/permissions`): non-members get 404, members lacking the
  route's permission get 403. `billing` and `delete` are owner-only and never
  grantable. The browser WebSocket re-checks per client frame and filters
  outgoing frames; membership changes push an `access` frame (and close the
  socket with 4403 on removal). The AI assistant is only given the tools the
  caller may use. Invite tokens are stored as sha256 hashes.
- Each waker authenticates with its own token, `HMAC(WAKER_TOKEN,
  "waker:v1|<location>|<serverId>")` (`@alchemy/shared/waker-token`; the
  Platform stack never gives a waker VM the master token), bound to its
  identity headers (constant-time compare). It can only list the assignments
  routed to its id and request wakes for them, which the
  control plane gates (hibernated, autoWake, not suspended, billing ok,
  rate-limited, idempotent). Wakers never reply with more than 1.5× the
  request size on UDP and rate-limit per source IP, so they cannot be used for
  amplification.
- Mod installs only download from `https://cdn.modrinth.com` (checked on the
  control plane before the `fs.pull` RPC).
- Hetzner Firewall opens only the game's public ports (+ SSH only if
  `GS_SSH_KEYS` is set); waker firewalls open the catalog's game ports.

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

The full v2 implementation spec is in `docs/v2-spec.md`.
