# @alchemy/infra

Alchemy v2 (`alchemy@2.0.0-beta.83`, `alchemy/Hetzner`) stacks for Alchemy Game Cloud.

| Stack | Entrypoint | Stage | Run by |
| --- | --- | --- | --- |
| `GameServer` — one isolated VM per customer server | `packages/infra/src/game-server.ts` | `gs-<slug>` | the API server's provisioner |
| `Platform` — control plane (web + API) | root `alchemy.run.ts` → `packages/infra/src/platform.ts` | e.g. `prod` | an operator / `.github/workflows/platform.yml` |

The alchemy CLI needs Node >= 24.11, so it is always launched **with Bun**
(`bun <cli.js>` makes the CLI run under Bun; the agent bundle is built with
`Bun.build` at plan time and requires it):

```sh
bun packages/infra/node_modules/alchemy/bin/cli.js <deploy|destroy> --config <file> --stage <stage> --yes --no-input
```

Never use `bun x alchemy` from the repo root: the root has no `alchemy`
dependency and `bun x` would download whatever version npm serves.

## Files

| File | Purpose |
| --- | --- |
| `src/game-server.ts` | `GameServer` stack (default export) + `readGameServerInputs`, `gameFirewallRules`. |
| `src/commands.ts` | `buildGameServerCommand`, `stageForSlug` for the provisioner (`@alchemy/infra/commands`). Side-effect free. |
| `src/platform.ts` | `Platform` stack. |
| `src/platform-supervisor.ts` | `Hetzner.Service` on the control VM: git checkout, `bun install`, Caddy, runs + restarts the API. |
| `src/agent-bundle.ts`, `src/agent-entry.ts` | Builds the agent (`runAgent(loadAgentConfigFromEnv())`) into one Bun file at plan time. |
| `src/waker-bundle.ts`, `src/waker-entry.ts` | Same for the waker daemon (`runWaker(loadWakerConfigFromEnv())`, `apps/waker`). |
| `src/bun-bundle.ts` | Shared `Bun.build` helper of both bundles. |
| `src/cloud-init.ts` | First-boot scripts (Docker, Bun, Floating IP, Caddy, …). |
| `src/dns.ts` | Looks up an existing Hetzner DNS zone (apex) for a (sub)domain. |
| `src/state.ts` | State store selection (local or Postgres). |
| `../../apps/agent/src/service.ts` | The agent's `Hetzner.Service` class (launcher). |
| `../../apps/waker/src/service.ts` | The waker's `Hetzner.Service` launcher (`wakerServiceFor(location)`). |

## GameServer stack

### Inputs

Validated with `GameServerStackEnvSchema` (`@alchemy/shared/api`) from
`process.env` at plan time — both `deploy` and `destroy` must get the same
`GS_*` set. Plus `HCLOUD_TOKEN` and `CI=true`.

| Var | |
| --- | --- |
| `GS_SERVER_ID`, `GS_SLUG`, `GS_GAME_ID`, `GS_PLAN_ID`, `GS_LOCATION` | identity, catalog game, plan (→ `hetznerServerType`, `volumeGb`), location |
| `GS_AGENT_TOKEN`, `GS_CONTROL_PLANE_URL` | agent credentials / tunnel base URL |
| `GS_RUNNING` | `"true"` = VM up, `"false"` = hibernated |
| `GS_WAKER_SERVER_ID` | optional, hibernate only: Hetzner id of the waker VM of **this server's location**; the Floating IP is routed to it while hibernated (wake-on-connect, see below). Ignored while running and without a Floating IP. |
| `GS_DNS_ZONE` | optional: creates `A <slug>.<GS_DNS_ZONE>`; may be a subdomain of a Hetzner zone (`play.example.com` in zone `example.com`). The zone must already exist in Hetzner DNS (same project as `HCLOUD_TOKEN`); it is looked up, never created/deleted. |
| `GS_SSH_KEYS` | optional comma/newline separated operator public keys, appended to root's `authorized_keys` by cloud-init (not `Hetzner.SshKey`s: Hetzner keys are unique per fingerprint per project, so per-server stages cannot each own one) |

Optional, additive knobs (not part of the shared contract; the provisioner's
`buildGameServerCommand` forwards the platform-wide ones from its own env):

| Var | Default | |
| --- | --- | --- |
| `GS_SSH_ALLOWED_CIDRS` | `0.0.0.0/0,::/0` | sources for tcp/22. The Platform stack sets it to the control VM's `/32`. |
| `GS_STABLE_IP` | `true` | `false` skips the Floating IP (cheaper; IPv4 changes on wake — pair with DNS). |
| `GS_VOLUME_GB` | – | volume size floor (see "Volume size"). |
| `GS_RETAIN_VOLUME` | `false` | `true`: `alchemy destroy` forgets the Volume instead of deleting it. |
| `GS_DNS_ZONE_ID` | – | pin the zone id instead of looking it up. |
| `ALCHEMY_STATE`, `ALCHEMY_STATE_URL` | `local` | state store, see below. |

### Resources

Always declared (they survive hibernation):

- `Firewall` — inbound only: every `public` port of the game (tcp/udp from the
  catalog, deduplicated), ICMP, and tcp/22. **SSH is always open (to
  `GS_SSH_ALLOWED_CIDRS`)**, not only when `GS_SSH_KEYS` is set: Alchemy deploys
  and updates the agent unit over SSH with the Server's Alchemy-managed deploy
  key. Password auth is disabled (Hetzner + our sshd drop-in).
- `Volume "Data"` — ext4, `max(plan.volumeGb, GS_VOLUME_GB, 10)` GB, in
  `GS_LOCATION`. While running it declares `server` = the VM (so a Volume
  update never detaches it from the running VM; the Server itself does not
  list `volumes`, so a create-first VM replacement does not try to attach a
  Volume the old VM still holds); while hibernated it is detached. Mounted by
  the agent Service at `/mnt/gamevol` (`MountVolume`, fstab `nofail`). The agent
  keeps game data in `/mnt/gamevol/data` and backups in `/mnt/gamevol/backups`.
- `FloatingIp "Ip"` (IPv4, home location `GS_LOCATION`) — the stable address.
- `RecordSet "Dns"` — `A <slug>[.<prefix>]` → the Floating IP, TTL 60 (only with
  `GS_DNS_ZONE`; without a Floating IP it points at the VM IPv4 and is removed
  while hibernated).

Only when `GS_RUNNING=true`:

- `Server "Vm"` — `plan.hetznerServerType`, `ubuntu-24.04`, `GS_LOCATION`,
  labels `alchemy-game-cloud/{server-id,game,plan,slug}`, the Firewall, the SSH
  keys, the Volume, and cloud-init (`src/cloud-init.ts`): sshd hardening,
  `curl tar zip unzip jq`, Docker (get.docker.com, falls back to `docker.io`;
  json-file log rotation, `live-restore`), Bun, UDP buffer sysctls, the
  Floating IP on the primary interface (netplan), and a detached
  `systemd-run` pre-pull of the game image. Changing user data replaces the VM
  (harmless — data lives on the Volume).
- `Agent` Service (`apps/agent/src/service.ts`) — systemd unit `agent-…` with
  env `AGENT_SERVER_ID`, `AGENT_TOKEN`, `AGENT_CONTROL_PLANE_URL`,
  `AGENT_DATA_DIR=/mnt/gamevol/data`, `AGENT_BACKUP_DIR=/mnt/gamevol/backups`,
  `AGENT_RUNTIME=docker`, `AGENT_STATE_DIR=/var/lib/alchemy-agent`,
  `AGENT_LOG_LEVEL=info`.

Depending on the mode:

- `FloatingIpAssignment "IpAssignment"` — routes the Floating IP to the VM
  while running, to the waker (`{ serverId: GS_WAKER_SERVER_ID }` stub)
  while hibernated with a waker, and is absent (IP unassigned) while
  hibernated without one. It is the same logical id in every mode, so
  hibernate and wake retarget it **in place** (Alchemy unassigns, then
  assigns) instead of deleting and recreating it.

### Why a Floating IP

- `PrimaryIp` in this provider version cannot be assigned to a Server (no
  assignee prop on `PrimaryIp`, no `primaryIp` prop on `Server`; "assignee
  wiring is a later resource").
- `FloatingIp` + `FloatingIpAssignment` work today; the only OS work is adding
  the address to the interface, done by cloud-init. Docker's published ports
  (DNAT + conntrack) answer from the address the client used, so the game is
  reachable on the Floating IP. Outbound traffic still leaves via the VM's own
  IPv4 (irrelevant for game servers).
- DNS alone would change the IPv4 on every wake (bookmarked IPs break, DNS
  caches lag). With `GS_DNS_ZONE` we get both: a stable name pointing at a
  stable IP whose record never changes across hibernation.
- `GS_STABLE_IP=false` falls back to DNS-only (or raw IPv4) for operators who
  do not want to pay for a Floating IPv4 per server.

### Outputs

`address` (hostname, else IPv4), `hostname` (`<slug>.<GS_DNS_ZONE>` or null),
`ipv4` (Floating IP; the VM IPv4 without one; null when hibernated without
one), `ipv6` (VM `/64`, null when hibernated), `serverId` (Hetzner id or null),
`volumeId`, `volumeGb` (data Volume size; persist it and pass it back as
`volumeGbFloor`, see "Plan changes"), `firewallId`, `floatingIpId`,
`unitName` (null when hibernated), `running`, `wakerServerId` (the waker the
Floating IP points at while hibernated, else null). The list is exported
as `GAME_SERVER_OUTPUT_KEYS` from `@alchemy/infra/commands`.

### Hibernation semantics

- `GS_RUNNING=false` deploy: Alchemy deletes the agent unit (over SSH — the
  agent receives SIGTERM via `systemctl disable --now`), unassigns the Floating
  IP and deletes the VM. Hetzner detaches the Volume. Firewall, SSH keys,
  Volume, Floating IP and DNS record stay. Ask the agent to stop the game
  gracefully (RPC) **before** hibernating; the SIGTERM path is a fallback.
- `GS_RUNNING=true` deploy: a new VM is created (new VM IPv4/IPv6, same
  Floating IP and DNS), cloud-init configures it, the Volume is attached to
  it, then the agent unit is installed and mounts the Volume at
  `/mnt/gamevol`. Data is exactly as it was.
- Redeploying an already-running server is a no-op unless something changed;
  the agent unit restarts only when its env or code hash (service bundle +
  agent Bun bundle, both deterministic) changes.
- **Volume size**: Hetzner Volumes can only grow. A smaller `size` plans a
  REPLACE (new empty Volume, old one deleted). `validatePlanChange` refuses
  shrinking plan changes, and as a second line of defense the provisioner
  passes the current size as `volumeGbFloor` (→ `GS_VOLUME_GB`) on every
  deploy. Growing happens in place and keeps the attachment; the agent grows
  the ext4 filesystem (`resize2fs`) after mounting.
- **Destroy** (`alchemy destroy`): deletes everything, **including the Volume
  and its data** (`RemovalPolicy` = destroy). Set `GS_RETAIN_VOLUME=true` on the
  destroy run to keep the Volume (Alchemy forgets it; delete it manually later).

### Wake-on-connect (F1)

While a server is hibernated its Floating IP can be routed to the shared
**waker** VM of its location (Platform stack, `apps/waker`), which answers
status queries as a sleeping server and asks the control plane to wake it
when a player joins:

```
hibernate job: GS_RUNNING=false GS_WAKER_SERVER_ID=<waker id>  → IpAssignment → waker
waker: polls /internal/waker/v1/assignments, `ip addr add <fip>/32 dev eth0 label eth0:wk`
player joins → POST /internal/waker/v1/wake → wake job: GS_RUNNING=true → IpAssignment → new VM
```

- **Network zone**: a Floating IP can only be assigned to a server in the
  same network zone as its home location; always pass the waker of the
  server's own location (`GS_LOCATION`). Hetzner rejects the assignment
  otherwise and the hibernate deploy fails.
- Re-applying a hibernated stack is cheap and idempotent: deploy again with
  `GS_RUNNING=false` and/or without `GS_WAKER_SERVER_ID` to move the IP to
  or from the waker (e.g. when the owner toggles auto-wake).
- If a waker VM is **replaced** (server type change, rebuild), Hetzner
  unassigns its Floating IPs and its id changes: re-run the hibernate deploy
  for every server whose `wakerServerId` is not the new id.
- Without a Floating IP (`GS_STABLE_IP=false`) there is nothing to route;
  `GS_WAKER_SERVER_ID` is ignored.

### Plan changes (F6)

A plan change always differs in server type (a VM replacement) and may grow
the Volume. Never apply it to a running stack: the VM would be replaced
create-first while the Volume is still attached to the old one. Instead the
control plane runs **hibernate, then wake**:

1. `deploy` with `GS_RUNNING=false` and the **new** `GS_PLAN_ID` (plus
   `volumeGbFloor` = the current `volumeGb`): the agent unit and the old VM
   are removed, the Volume is detached and grown in place to the new
   plan's `volumeGb` (never shrunk), the Floating IP moves to the waker (if
   one is passed) or is unassigned.
2. `deploy` with `GS_RUNNING=true` and the new `GS_PLAN_ID`: a VM of the new
   server type is created, the Volume is attached and mounted, and the agent
   grows the filesystem with `resize2fs` before starting the game.

For a server that is already hibernated, step 1 alone applies the Volume
growth (only needed when the Volume grows), and the next wake uses the new
server type. A failure in either step leaves the data Volume intact; retry
the same deploy. The plan must be available in `GS_LOCATION`
(`readGameServerInputs` refuses otherwise).

### The agent unit

`Hetzner.Service` units run under **Node 26** (`/usr/bin/env node`). The agent
uses Bun APIs, so `apps/agent/src/service.ts` is a launcher: at plan time
`src/agent-bundle.ts` bundles `src/agent-entry.ts`
(`runAgent(loadAgentConfigFromEnv(process.env))`) with `Bun.build` into
`agent.js`, which is shipped as `extraFiles` to `/opt/<unit>/agent/agent.js`;
at runtime the launcher spawns `bun agent/agent.js` with the unit env and
exits with the agent's exit code so systemd restarts it (5 s).

Stopping: under systemd (`INVOCATION_ID` set) the launcher does **not** forward
SIGTERM/SIGINT/SIGHUP — `KillMode=control-group` already signals the agent, and
a second SIGTERM would make it skip its graceful game stop (~60 s). Outside
systemd it forwards them. Either way it SIGKILLs the agent 90 s after the first
signal. Alchemy's rendered unit file (`renderUnit` in
`alchemy/src/Hetzner/hosted.ts`) has no `TimeoutStopSec` and `Hetzner.Service`
has no prop for it, so systemd's default (90 s) would apply; the launcher
instead writes a runtime drop-in
`/run/systemd/system/<unit>.service.d/50-alchemy-stop-timeout.conf` with
`TimeoutStopSec=120` and runs `systemctl daemon-reload` on every start
(best-effort, logged; `/run` is cleared on reboot and rewritten on the next
start). Check with `systemctl show -p TimeoutStopUSec <unitName>`. The Service class is declared once at module scope; its
props are an Effect over the optional `AgentDeployment` service, which the
stack provides — inside the bundle it is absent, so the runtime needs no
`GS_*` env and contains none of the infra code. The token is written to the
unit env file as a plain string (Alchemy's Service env file does not unwrap
`Redacted`).

Logs: `ssh root@<ip> journalctl -u <unitName> -f`.

### State

`src/state.ts`: `Alchemy.localState()` by default — files under
`<cwd>/.alchemy/state/` (the provisioner runs with cwd = repo root, so
`<repo>/.alchemy/`; on the control plane that directory is on the state
Volume). `ALCHEMY_STATE=postgres` + `ALCHEMY_STATE_URL=postgres://…` uses
`alchemy/State/PostgresState` (tables `alchemy_resource_state`,
`alchemy_stack_output`, advisory lock per stack/stage, `@effect/sql-pg`
installed in this package) so the control plane can be stateless.

### Provisioner helper (`@alchemy/infra/commands`)

```ts
import { buildGameServerCommand, stageForSlug } from "@alchemy/infra/commands";

const { cmd, cwd, env } = buildGameServerCommand("deploy", {
  repoRoot,                    // absolute monorepo root
  stage: stageForSlug(slug),   // "gs-<slug>", sanitized to [a-z0-9]+([-_a-z0-9]+)*
  env: stackEnv,               // GameServerStackEnv
  hcloudToken,
  extraEnv,                    // optional, merged last
});
// cmd = ["bun", "<repo>/…/alchemy/bin/cli.js", "deploy", "--config", "<repo>/packages/infra/src/game-server.ts",
//        "--stage", "gs-<slug>", "--yes", "--no-input"]
const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
```

`env` is complete (PATH/HOME/proxy vars, `ALCHEMY_STATE*`, platform-wide `GS_*`
knobs forwarded from the caller's env, the stack env, `CI=true`,
`HCLOUD_TOKEN`, `NO_COLOR=1`); pass it as-is rather than merging the parent
environment. Exit code 0 = success.

## Platform stack (root `alchemy.run.ts`)

(Waker VMs: see "Wakers" below.)

```sh
export HCLOUD_TOKEN=… PLATFORM_DOMAIN=example.com PLATFORM_REPO_URL=https://github.com/you/alchemy.git \
       DATABASE_URL=… BETTER_AUTH_SECRET=… POLAR_ACCESS_TOKEN=… POLAR_WEBHOOK_SECRET=… POLAR_PRODUCTS='{…}'
bun packages/infra/node_modules/alchemy/bin/cli.js deploy --config alchemy.run.ts --stage prod --yes
```

Resources: `Firewall "ControlFirewall"` (80/443 tcp, 443 udp, ICMP, 22 tcp from
`PLATFORM_SSH_ALLOWED_CIDRS`), `Volume "State"` (ext4, mounted at
`/mnt/platform`, **retained on destroy** unless `PLATFORM_DESTROY_STATE=true`),
`Server "control"` (`PLATFORM_SERVER_TYPE`=cpx32, delete protection on,
cloud-init installs git, build tools, Bun and Caddy), `Website.Nextjs "Web"`
(`apps/web`, `next build` on the deploying machine, unit on :3000 with
`NEXT_PUBLIC_SERVER_URL=https://api.<domain>`), `PlatformSupervisor` Service,
and `A` records `app`/`api` when `PLATFORM_DNS_ZONE` is set.

The supervisor (Node unit) on every (re)start: writes `/etc/caddy/Caddyfile`
(`app.<domain>` → :3000, `api.<domain>` → :3001, automatic HTTPS) and reloads
Caddy; clones/fetches `PLATFORM_REPO_URL@PLATFORM_REPO_REF` into
`/mnt/platform/repo` (on the Volume — so `.alchemy/` game-server state and
`.alchemy-local/` survive VM replacement; untracked files are never cleaned);
`bun install`; then runs the API (`bun run src/index.ts` in `apps/server`,
override with `PLATFORM_API_COMMAND`/`PLATFORM_API_DIR`) and restarts it with
backoff. The unit is redeployed whenever its env changes; `PLATFORM_RELEASE`
(default `GITHUB_SHA`, else the deploy time) makes every deploy pull.

| Var | Default | |
| --- | --- | --- |
| `PLATFORM_DOMAIN` | required | `app.<d>` / `api.<d>` (override with `PLATFORM_APP_HOST`/`PLATFORM_API_HOST`) |
| `PLATFORM_REPO_URL`, `PLATFORM_REPO_REF` | required, `main` | what the API runs (use a commit SHA in CI) |
| `PLATFORM_GIT_TOKEN` | – | for private https repos |
| `PLATFORM_LOCATION`, `PLATFORM_SERVER_TYPE`, `PLATFORM_STATE_VOLUME_GB` | `nbg1`, `cpx32`, `20` | |
| `PLATFORM_SSH_KEYS`, `PLATFORM_SSH_ALLOWED_CIDRS` | –, anywhere | |
| `PLATFORM_DNS_ZONE`, `PLATFORM_DNS_ZONE_ID` | – | existing Hetzner zone for `app`/`api` records |
| `PLATFORM_ACME_EMAIL` | – | Let's Encrypt account email |
| `HCLOUD_TOKEN` | required | deploys the platform; also the provisioner's token unless `PROVISIONER_HCLOUD_TOKEN` is set |
| `PLATFORM_WAKER_LOCATIONS` | – (none) | comma list of locations that get a waker VM (wake-on-connect), e.g. `fsn1,nbg1,ash` |
| `PLATFORM_WAKER_SERVER_TYPE` | `cx23` in fsn1/nbg1/hel1, `cpx11` elsewhere | one type for all wakers (`cpx22`) or per location (`fsn1=cx23,ash=cpx21`) |
| `WAKER_TOKEN` | required with wakers | ≥ 32 chars master secret; passed through to the API. Each waker only gets its derived token (`wakerNodeToken(master, location, serverId)`) |

API process env: computed defaults (`BETTER_AUTH_URL`, `CONTROL_PLANE_URL`,
`PUBLIC_API_URL` = `https://api.<d>`; `CORS_ORIGIN`, `PUBLIC_WEB_URL` =
`https://app.<d>`; `POLAR_SUCCESS_URL`; `PROVISIONER_DRIVER=alchemy`;
`GS_SSH_ALLOWED_CIDRS=<control ipv4>/32`), then pass-through from the deploy
env (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `GOOGLE_GENERATIVE_AI_API_KEY`,
`ALCHEMY_STATE*`, `WAKER_TOKEN`, and every `POLAR_*`, `BETTER_AUTH_*`, `BILLING_*`,
`PROVISIONER_*`, `GS_*`, `AI_*`, `EVLOG_*` var), then explicit
`PLATFORM_API_ENV_<NAME>=…` overrides, then fixed values: `PORT=3001`,
`NODE_ENV=production`, `HCLOUD_TOKEN`, `ALCHEMY_REPO_ROOT=/mnt/platform/repo`.
The API env is shipped base64-encoded in the supervisor's unit env file
(chmod 600 on start).

CI: `.github/workflows/platform.yml` typechecks/tests/lints this package on
changes and deploys/destroys the platform on `workflow_dispatch` with
`ALCHEMY_STATE=postgres`.

### Wakers

For each `PLATFORM_WAKER_LOCATIONS` entry: `Firewall "WakerFirewall-<loc>"`
(every catalog game port from `wakerListenPorts()` from anywhere, ICMP, 22
tcp from `PLATFORM_SSH_ALLOWED_CIDRS`), `Server "Waker-<loc>"`
(`ubuntu-24.04`, labels `alchemy-game-cloud/role=waker` +
`alchemy-game-cloud/location=<loc>`, the operator SSH keys, cloud-init
`wakerUserData()`: Bun + `net.ipv4.ip_nonlocal_bind=1`), and the
`WakerService-<loc>` Service (`apps/waker/src/service.ts`, a Node launcher that
runs the Bun bundle `waker/waker.js`) with env `WAKER_CONTROL_PLANE_URL`
(`https://api.<d>`), `WAKER_LOCATION`, `WAKER_TOKEN` (its derived token, never the master), `WAKER_INTERFACE=eth0`,
`WAKER_LOG_LEVEL=info` and `WAKER_SERVER_ID` (its own Hetzner id). Output:
`wakers: { <loc>: { serverId, ipv4 } }`.

The waker runs as root (it adds and removes the Floating IPs on `eth0` with
the label `eth0:wk`; nothing else on the interface is touched). It listens
on TCP `0.0.0.0:<port>` (destination address → assignment) and binds one UDP
socket per Floating IP and port (Bun cannot read a datagram's destination
address). Cost: one small VM per location (cx23 ≈ €3–4/month).
Logs: `ssh root@<waker ipv4> journalctl -u <unit> -f`.
