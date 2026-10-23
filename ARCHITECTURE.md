# Alchemy Game Cloud — Architecture

"Vercel for game servers": customers pick a game (Minecraft Java/Bedrock, TF2,
CS2), a plan and a region, pay through Polar, and get an isolated Hetzner Cloud
VM provisioned by **Alchemy** (`alchemy/Hetzner`, Infrastructure-as-Effects),
managed from a full game panel (live console, file manager with uploads and an
editor, power controls, startup variables, backups, stats) — with serverless
style **scale-to-zero hibernation** (the VM is destroyed, the Volume and IP are
kept, and it wakes on demand).

```
 browser / native / extension
        │  HTTPS + WSS (Better Auth session)
        ▼
 apps/server  (Hono on Bun) ── MongoDB (mongoose, packages/db)
   ├─ REST /api/*, WS /api/servers/:id/ws      ── Polar (checkout, webhooks, usage events)
   ├─ Tunnel hub  WS /agent/v1/connect  ◄──────────────┐ agent dials OUT (TLS via control plane)
   └─ Provisioner (job queue in Mongo)                  │
        │ spawns `alchemy deploy|destroy`               │
        ▼                                               │
 packages/infra/src/game-server.ts  (Alchemy Stack, one stage per game server: gs-<slug>)
   Hetzner.Firewall (game ports only) · Hetzner.Volume (game data)
   Hetzner.PrimaryIp/FloatingIp or DNS record (stable address)
   Hetzner.Server (only when GS_RUNNING=true; cloud-init installs Docker)
   Hetzner.Service  ── apps/agent (bundled by Alchemy, systemd unit) ──┘
                         └─ docker container running the game, data bind-mounted from the Volume
```

## Packages

| Path | Owner / purpose |
| --- | --- |
| `packages/shared` | **The contract.** `games.ts` (catalog), `plans.ts` (plans → Hetzner server types, locations), `protocol.ts` (agent tunnel frames + RPC methods), `api.ts` (REST/WS DTOs, statuses, provisioner⇄stack env contract). Import via subpaths: `@alchemy/shared/games`, etc. Do not change shapes without updating every consumer. |
| `packages/infra` | Alchemy stacks. `src/game-server.ts` — per-customer stack driven by `GS_*` env (see `GameServerStackEnvSchema`). Root `alchemy.run.ts` — the platform/control-plane stack on Hetzner. |
| `apps/agent` | Daemon on every game VM. `src/main.ts` exports `runAgent(config)` and `loadAgentConfigFromEnv()`. `src/service.ts` is the `Hetzner.Service` wrapper that Alchemy bundles and runs under systemd. Runtimes: `docker` (production) and `process` (local dev/tests: runs a command directly, no Docker). |
| `apps/server` | Hono API: auth, REST + browser WS, tunnel hub, provisioner (`alchemy` driver for Hetzner, `local` driver that spawns the agent as a child process for development), Polar webhooks + usage metering, AI server-admin assistant. |
| `packages/db` | Mongoose models: `GameServer`, `ProvisionJob`, `ActivityLog`, plus Better Auth collections. |
| `packages/auth` | Better Auth + Polar plugin (products from `POLAR_PRODUCTS`, webhooks). |
| `apps/web` | Next.js: landing, pricing, deploy wizard, dashboard, server panel (console via xterm.js, file manager + Monaco editor, settings, backups, activity). |
| `apps/native` | Expo app: server list, power, live console. |
| `apps/extension` | WXT browser extension: popup with server status + quick power actions. |
| `apps/fumadocs` | User + operator docs. |

## Lifecycle

1. `POST /api/servers` creates a `GameServer` (`pending_payment`) and returns a
   Polar checkout URL (`metadata.serverId`). With `BILLING_MODE=disabled` it is
   `queued` immediately.
2. Polar webhook `order.paid` / `subscription.active` → `queued` → a
   `ProvisionJob{action:"deploy"}`.
3. Provisioner runs `alchemy deploy packages/infra/src/game-server.ts --stage gs-<slug> --yes --no-input`
   (cwd = repo root, env: `GS_*`, `HCLOUD_TOKEN`, `CI=true`). Jobs for one
   server are strictly serialized; logs are streamed into the job document and
   to panel sockets.
4. On first boot the agent (systemd unit) reads its env (`AGENT_SERVER_ID`,
   `AGENT_TOKEN`, `AGENT_CONTROL_PLANE_URL`, `AGENT_DATA_DIR`, …), dials the
   tunnel, sends `hello`, receives `welcome{config}`, pulls the image and starts
   the game. Status → `active`.
5. Panel actions → REST/WS → tunnel RPC → agent. Console and stats stream back
   as agent events and are fanned out to browser sockets.
6. Hibernate (manual, auto after `idle` events, or subscription lapse):
   `ProvisionJob{action:"hibernate"}` → deploy with `GS_RUNNING=false` (Server +
   Service removed, Volume/IP/Firewall kept). Wake → deploy with `GS_RUNNING=true`.
7. Delete → `alchemy destroy` for the stage, then soft delete.

## Security model

- Agents never accept inbound management connections; they authenticate to the
  control plane with a per-server random token (control plane stores only its
  sha256) and the server id.
- All file paths are relative to the data root; the agent rejects absolute
  paths, `..` escapes and symlinks that resolve outside the root. Because the
  game container can swap symlinks between that check and the operation, the
  real containment is that every file-manager write runs in a helper process
  that drops to the game's uid/gid first — it can only touch what the game
  itself could.
- Every `/api/servers/:id/*` route checks the session user owns the server.
- Hetzner Firewall opens only the game's public ports (+ SSH only if
  `GS_SSH_KEYS` is set).

## Local development

```
bun install
cp apps/server/.env.example apps/server/.env   # fill DATABASE_URL etc.
PROVISIONER_DRIVER=local BILLING_MODE=disabled bun run dev
```

The `local` driver starts `apps/agent` as a child process with the `process`
runtime and a data dir under `.alchemy-local/<slug>`, so the whole panel works
without Hetzner, Docker or Polar.
