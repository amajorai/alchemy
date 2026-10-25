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
| `src/game-server.ts` | `GameServer` stack (default export) + `readGameServerInputs`, `gameFirewallRules`, `gameServerPlan`. |
| `src/game-network.ts` | v4 network knobs (`GS_EXTRA_PORTS`, `GS_SFTP_ENABLED`) and the DNS record plan (`gameDnsRecords`: slug, vanity, SRV, AAAA). Pure. |
| `src/commands.ts` | `buildGameServerCommand`, `stageForSlug` for the provisioner (`@alchemy/infra/commands`). Side-effect free. |
| `src/platform.ts` | `Platform` stack. |
| `src/platform-supervisor.ts` | `Hetzner.Service` on the control VM: git checkout, `bun install`, Caddy, runs + restarts the API. |
| `src/agent-bundle.ts`, `src/agent-entry.ts` | Builds the agent (`runAgent(loadAgentConfigFromEnv())`) into one Bun file at plan time. |
| `src/waker-bundle.ts`, `src/waker-entry.ts` | Same for the waker daemon (`runWaker(loadWakerConfigFromEnv())`, `apps/waker`). |
| `src/bun-bundle.ts` | Shared `Bun.build` helper of both bundles (defines, `ALCHEMY_BUNDLE_CACHE`, native addon stubs). |
| `src/bundle-hash.ts` | Content hash of a bundle's sources; `agentBuildId()` (side-effect free). |
| `src/cloud-init.ts` | First-boot scripts (Docker, Bun, egress policy + SNAT, Floating IP, Caddy, …). |
| `src/platform-paths.ts` | Layout of the control VM's state Volume (releases, `current`, shared state). |
| `src/platform-backup.ts` | Control-plane backup config, systemd timers, `platform_meta` record. |
| `src/migrate-state.ts` | Local → Postgres state copy (run by `scripts/migrate-state.ts`). |
| `src/customer-base.ts` | v5 B4 `CustomerBase` stack: one shared Firewall per catalog game in the customer project (see below). |
| `src/game-firewalls.ts` | Labels of the shared game Firewalls, `fetchGameFirewallIds` (provisioner: `GS_FIREWALL_ID` per game), `GS_GAME_FIREWALL_IDS` parsing. |
| `src/docs-site.ts` | v5 B8 `DocsSite`: `apps/fumadocs` as a Next.js unit on :4000 of the control VM. |
| `src/server-types.ts` | Memory per Hetzner type (`GS_SERVER_TYPE` validation), CPX capacity fallbacks, waker type candidates per location. Pure. |
| `src/hetzner-api.ts` | Minimal read-only Hetzner API client (plan-time lookups and the operator scripts). |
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
| `GS_HOSTNAME_LABEL` | optional (v4 F5), with `GS_DNS_ZONE`: vanity label (`SubdomainSchema`), adds `<label>.<GS_DNS_ZONE>` records next to the slug's; the `hostname` output becomes the vanity name. Removing it removes exactly its records. |
| `GS_EXTRA_PORTS` | optional (v4 F13): `"19132/udp,8100/tcp"` (`formatExtraPortsEnv`), opened on the Firewall from anywhere |
| `GS_SFTP_ENABLED` | optional (v4 F9): `"1"` opens `2022/tcp` (the agent's SFTP server) on the Firewall. The control plane sets it only for agents with the `sftp` feature. |
| `GS_STABLE_IP` | optional (v5 B2): `"false"` = no Floating IP and no `FloatingIpAssignment`; DNS A records point at the VM's own IPv4 and `GS_WAKER_SERVER_ID` is ignored (no wake-on-connect; the address can change on every wake). The control plane sets it per server (`staticIp && !trial`); it wins over a platform-wide passthrough value. |
| `GS_FIREWALL_ID` | optional (v5 B4): the game's shared CustomerBase Firewall. The VM references it by id (never owned by the stage, so destroying a customer stage never deletes it); the stage's own `Firewall` then only holds extra ports/SFTP and is deleted when there are none. |
| `GS_SERVER_TYPE` | optional (v5 B3): VM type instead of the plan's, for a capacity fallback wake; must be a known type with at least the plan's memory. |
| `GS_IMAGE` | optional (v5 H2): VM image (golden snapshot id/name), default `ubuntu-24.04`. |
| `GS_SSH_KEYS` | optional comma/newline separated operator public keys, appended to root's `authorized_keys` by cloud-init (not `Hetzner.SshKey`s: Hetzner keys are unique per fingerprint per project, so per-server stages cannot each own one) |

Optional, additive knobs (not part of the shared contract; the provisioner's
`buildGameServerCommand` forwards the platform-wide ones from its own env):

| Var | Default | |
| --- | --- | --- |
| `GS_SSH_ALLOWED_CIDRS` | `0.0.0.0/0,::/0` | sources for tcp/22. The Platform stack sets it to the control VM's `/32`. |
| `GS_VOLUME_GB` | – | volume size floor (see "Volume size"). |
| `GS_RETAIN_VOLUME` | `false` | `true`: `alchemy destroy` forgets the Volume instead of deleting it. |
| `GS_NETWORK_ONLY` | `false` | `true` (set by the provisioner for `scope: "network"` jobs): a running server whose `GS_STABLE_IP` differs from the deployed stack (Floating IP labelled with its server id present or not) fails at plan time instead of replacing the VM live (the Floating IP is part of the VM's cloud-init). |
| `GS_DNS_ZONE_ID` | – | pin the zone id instead of looking it up. |
| `ALCHEMY_STATE`, `ALCHEMY_STATE_URL` | `local` | state store, see below. |

### Resources

Always declared (they survive hibernation):

- `Firewall` — inbound only: every `public` port of the game (tcp/udp from the
  catalog, deduplicated), the `GS_EXTRA_PORTS`, `2022/tcp` with
  `GS_SFTP_ENABLED=1`, ICMP, and tcp/22. **SSH is always open (to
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
- `RecordSet "Srv"` (Minecraft Java only) — `SRV _minecraft._tcp.<slug>` =
  `0 5 25565 <slug>.<zone>.`.
- With `GS_HOSTNAME_LABEL` (v4 F5): `RecordSet "VanityDns"` (`A <label>`, same
  target as `Dns`), `"VanitySrv"` (Minecraft Java) and, only while running,
  `"VanityDnsV6"` (`AAAA <label>` → the VM's `<IPv6 /64>::1`; it changes on
  every wake and the waker only answers on the Floating IPv4). Every record
  is declared by `gameDnsRecords` (`src/game-network.ts`).

Only when `GS_RUNNING=true`:

- `Server "Vm"` — `plan.hetznerServerType`, `ubuntu-24.04`, `GS_LOCATION`,
  labels `alchemy-game-cloud/{server-id,game,plan,slug}`, the Firewall, the SSH
  keys, the Volume, and cloud-init (`src/cloud-init.ts`): sshd hardening,
  `curl tar zip unzip jq`, Docker (see "Host hardening"), the container
  egress policy (with SNAT to the Floating IP, v6 H1), Bun (pinned zip), UDP
  buffer sysctls, the Floating IP on the primary interface (`ip addr replace`
  at once, plus a netplan file for later boots: v6 M2, below), and a
  detached `systemd-run` pre-pull of the
  game image (pinned by digest). Changing user data replaces the VM
  (harmless — data lives on the Volume).
- `Agent` Service (`apps/agent/src/service.ts`) — systemd unit `agent-…` with
  env `AGENT_SERVER_ID`, `AGENT_TOKEN`, `AGENT_CONTROL_PLANE_URL`,
  `AGENT_DATA_DIR=/mnt/gamevol/data`, `AGENT_BACKUP_DIR=/mnt/gamevol/backups`,
  `AGENT_RUNTIME=docker`, `AGENT_STATE_DIR=/var/lib/alchemy-agent`,
  `AGENT_LOG_LEVEL=info` (`agentUnitEnv`).

Depending on the mode:

- `FloatingIpAssignment "IpAssignment"` — routes the Floating IP to the VM
  while running, to the waker (`{ serverId: GS_WAKER_SERVER_ID }` stub)
  while hibernated with a waker, and is absent (IP unassigned) while
  hibernated without one. It is the same logical id in every mode, so
  hibernate and wake retarget it **in place** (Alchemy unassigns, then
  assigns) instead of deleting and recreating it.

### Network-only redeploys (v4)

A change of `GS_EXTRA_PORTS`, `GS_SFTP_ENABLED` or `GS_HOSTNAME_LABEL` is a
`redeploy` job with `scope: "network"` that keeps `GS_RUNNING` as it is. None
of these variables reaches the Server's props (server type, image, labels,
user data), the agent unit env or the Volume: `gameServerPlan()` in
`src/game-server.ts` lists the props of every resource, the program declares
exactly those, and `test/v4-infra.test.ts` asserts that only the Firewall
rules (and the RecordSets) differ. The Server references the Firewall by id,
which stays stable while its rules are updated in place.

### Why a Floating IP

- `PrimaryIp` in this provider version cannot be assigned to a Server (no
  assignee prop on `PrimaryIp`, no `primaryIp` prop on `Server`; "assignee
  wiring is a later resource").
- `FloatingIp` + `FloatingIpAssignment` work today; the only OS work is adding
  the address to the interface, done by cloud-init. Docker's published ports
  (DNAT + conntrack) answer from the address the client used, so the game is
  reachable on the Floating IP. v6 H1: outbound game traffic is source-NATed
  to the Floating IP too (see "Host hardening"), so Steam and master servers
  see the stable address.
- v6 M2: cloud-init adds the address with `ip addr replace <ip>/32 dev
  <iface>` (live, idempotent) and writes `/etc/netplan/60-alchemy-floating-ip.yaml`
  (`renderer: networkd`) followed by `netplan generate` only. Applying netplan
  on a booted system restarts systemd-networkd and drops every connection,
  the agent tunnel included, so it is never done.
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
- **Disabled servers** (v4 F10): an assignment with `state: "disabled"` is
  answered as sleeping but never woken. With `disabledReason` the player
  sees why: `WAKER_TEXT.trialExhausted` for `trial_exhausted`, else
  `WAKER_TEXT.wakeDisabled` (Java Disconnect and the second MOTD line,
  Bedrock MOTD, Source connect reject); without a reason (older control
  planes) the v2 texts stay. A wake rejected with a `reason` marks the IP
  disabled locally until the next poll. Extra ports (F13) and SFTP never
  wake a server: the waker only listens on catalog game ports.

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

v6 M11: `test/boot-contract.test.ts` renders the VM's cloud-init and the
agent's env file (Alchemy's `renderEnvFile`) for every game × plan × Static
IP case and parses the env with the agent's own `parseAgentConfig`, so a
drift between this stack and `apps/agent` fails CI instead of a VM boot.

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

Persistent agent state (v4 F9): the state dir stays on the root disk (a
fresh VM must take its runtime config from the control plane, never from a
stale `state.json`), but the files in `PERSISTENT_STATE_FILES` (the SFTP host
key `sftp_host_ed25519`) must survive hibernation and VM replacement. Under
systemd the launcher waits (up to 120 s) for the Volume, restores them from
`/mnt/gamevol/.alchemy-agent/` (root-only, outside the game data dir) before
the agent starts, and mirrors a newly generated file there every 15 s
(`syncPersistentState`). The Volume copy is the identity: it is never
overwritten by a differing local file, and symlinks are never followed.

Logs: `ssh root@<ip> journalctl -u <unitName> -f`.

### Host hardening (v3 H2 / H4 / H5)

Nothing on a VM is installed by piping the network into a shell:

- **Docker** comes from `download.docker.com`'s apt repository; its signing
  key is installed only when it is exactly the pinned primary key
  (`APT_KEY_FINGERPRINTS.docker`), otherwise Ubuntu's `docker.io` is used.
  `/etc/docker/daemon.json` is written before the engine starts:
  `no-new-privileges`, `icc: false`, json-file rotation, `live-restore`, and
  `userns-remap: default` only with `GS_USERNS_REMAP=1` (phase 2, off).
- **Bun** (`BUN_VERSION`) comes from the release zip, checked against the
  pinned `BUN_SHA256`, by `/usr/local/sbin/alchemy-install-bun` (also the
  launchers' fallback when Bun is missing). Caddy (control VM) uses its apt
  repository with a pinned key.
- **Images** are pinned by digest in the catalog (`image: repo@sha256:…`);
  `scripts/resolve-image-digests.ts` and the weekly
  `.github/workflows/image-digests.yml` job bump them through a PR.
- **Egress** (`alchemy-egress.service`, re-applied every 5 min by its
  timer): for traffic entering from `docker0` and the `alchemy` network's
  bridge (`alchemy0`, created with inter-container traffic off if the agent
  has not created it yet) the DOCKER-USER chain drops 169.254.0.0/16 (the
  metadata service), SMTP (25/465/587) unless `GS_ALLOW_SMTP=1`, and new
  connections above 200/s (burst 1000) per container; INPUT only accepts
  replies to connections the host opened, so containers cannot reach the
  host's addresses (bridge gateway, public IPv4/IPv6, Floating IP, sshd).
  Drops are logged with the prefix `alchemy-egress drop:`.
- **SNAT** (v6 H1, Static IP only): cloud-init writes
  `ALCHEMY_SNAT_IPV4=<Floating IP>` to `/etc/alchemy/egress.env`, and
  `alchemy-egress` rebuilds the `nat` chain `ALCHEMY-SNAT`
  (`-s 172.30.0.0/16 ! -d 172.30.0.0/16 -j SNAT --to-source <ip>`, one
  `iptables-restore` transaction) and keeps exactly one jump to it as the
  first `POSTROUTING` rule, ahead of Docker's MASQUERADE. Without the key it
  removes the chain and the jump. SNAT needs the Floating IP on an interface;
  when it is not (or the rule fails) SNAT stays off without failing the
  unit, and the agent reports `snat: "missing"` (`off` without the key).

`GS_ALLOW_SMTP` and `GS_USERNS_REMAP` come from the stack env contract; the
provisioner also forwards platform-wide defaults of both from its own env
(a value in the server's stack env wins).

### Agent bundle cache and build id (v3 F4)

`buildAgentBundle` defines `process.env.AGENT_BUILD_ID` in the bundle as
`agentBuildId()`: a 16-hex content hash of the agent's sources
(`AGENT_BUNDLE_SOURCES`: the agent, the shared contract, the entry, the
lockfile) and the Bun version — not the git SHA, so an unrelated commit does
not restart every agent or mark it outdated. The API can compute the current
id without building (`@alchemy/infra/bundle-hash`). With
`ALCHEMY_BUNDLE_CACHE` set (the Platform sets
`/mnt/platform/shared/bundle-cache`), identical inputs are bundled once and
shared by every provisioner job: a miss builds into a temp directory inside
the cache and renames it into place atomically. Hibernate deploys
(`GS_RUNNING=false`) never bundle.

Native addons (v4 F9): `ssh2` (the agent's SFTP server) requires
`sshcrypto.node` and `cpu-features` inside `try`/`catch`; Bun cannot load
them and would emit them as hashed assets next to `agent.js`. The
`nativeAddonStubPlugin` of `buildBunBundle` resolves every `*.node` import to
a module that throws when required, so ssh2 falls back to pure JS and the
bundle stays one deterministic file; any other emitted asset fails the build.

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

## CustomerBase stack (v5 B4)

```sh
HCLOUD_TOKEN=$PROVISIONER_HCLOUD_TOKEN PLATFORM_HCLOUD_TOKEN=$HCLOUD_TOKEN \
  bun packages/infra/node_modules/alchemy/bin/cli.js deploy \
  --config packages/infra/src/customer-base.ts --stage prod --yes --no-input
```

One `Firewall "GameFirewall-<game>"` per catalog game in the customer
project (labels `alchemy-game-cloud/role=game-firewall`,
`alchemy-game-cloud/game=<id>`; rules = `gameFirewallRules`: public game
ports, SFTP tcp/2022 (nothing listens unless the agent enables SFTP), ICMP,
tcp/22 from `GS_SSH_ALLOWED_CIDRS`, else the control plane's `/32` found
with `PLATFORM_HCLOUD_TOKEN`, else anywhere with a warning). Output:
`firewallIds: { <game>: <id> }` and `wakers` (below). The platform workflow
deploys it after every Platform deploy; Hetzner's 50-Firewall limit (account
wide: the platform project's Firewalls count too) then only grows with
servers that have extra ports.

It also declares the wakers (see "Wakers") whenever its project
(`HCLOUD_TOKEN`) is not the platform's (`PLATFORM_HCLOUD_TOKEN`): a Floating
IP can only be assigned to a server of its own project.

Safety (alchemy 2.0.0-beta.83 semantics):

- Game server stages pass `{ id: GS_FIREWALL_ID }` to `Server.firewalls`, a
  stub, not a resource: destroying or hibernating a stage never deletes it.
- alchemy's Firewall reconcile detaches every server not in `applyTo`, so the
  stack declares, at plan time, the servers each Firewall is applied to that
  still exist plus every server labelled `alchemy-game-cloud/game=<id>`
  (`fetchGameFirewallTargets`; it fails rather than deploy without them). A
  server created between that read and the reconcile can still be detached:
  the workflow retries a failed CustomerBase deploy once and then runs
  `scripts/heal-game-firewalls.ts`, which re-applies each shared Firewall to
  every labelled server without it.
- The Firewalls are retained on delete (`alchemy destroy` or a game leaving
  the catalog only forgets them); `CUSTOMER_BASE_DELETE_FIREWALLS=true`
  allows real deletion once no server uses them.

Migration of an existing server: the provisioner sets `GS_FIREWALL_ID` on
its next deploy. A server with extra ports keeps its `Firewall`
resource with only those rules (in-place update); one without (SFTP alone
included) has its old
per-server Firewall deleted after the VM switched (orphan delete runs after
the Server update). VM, Volume and Floating IP are untouched.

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
and `A` records `app`/`api` (and `docs`) when `PLATFORM_DNS_ZONE` is set.

v5 B8 production wiring: with `PLATFORM_DOCS_HOST` (e.g. `docs.example.com`)
the docs site (`apps/fumadocs`, `DocsSite "Docs"`, unit on :4000) is
deployed, Caddy serves the host, and the web gets
`NEXT_PUBLIC_DOCS_URL=https://<docs host>` unless it is set explicitly.
`RESEND_API_KEY`, `EMAIL_FROM`, `SUPPORT_EMAIL`, `SUPPORT_DISCORD_URL`,
`STATUS_PAGE_URL`, `LEGAL_*` and `HETZNER_LIMIT_*` pass through to the API;
`NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_DOCS_URL` and `LEGAL_*` to the web
build. `SECURITY_CONTACT_EMAIL` and `SUPPORT_EMAIL` also reach the web (v6
OPS-2): `/.well-known/security.txt` lists `SECURITY_CONTACT_EMAIL`, falling
back to `SUPPORT_EMAIL`, then the API catalog's support email. The plan warns while `RESEND_API_KEY`/`EMAIL_FROM` or the docs are
missing, and refuses `E2E_*` / `NOTIFY_ALLOW_PRIVATE_HOSTS` on the API. It
also checks that `GS_DNS_ZONE` exists in the customer project.

v6 observability: `LOG_DRAIN` (comma list of `otlp`, `axiom`, `sentry`),
the drain variables (`OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`, `AXIOM_TOKEN`,
`AXIOM_DATASET`, `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE`),
`METRICS_TOKEN` and `OPS_ALERT_WEBHOOK_URL` pass through to the API. The
plan fails on an unknown drain or a drain without its required variables
(the production API would refuse to boot), and warns while no drain, no
metrics token, or no alert receiver (`OPS_ALERT_WEBHOOK_URL` or
`ADMIN_EMAILS`) is set. `WAKER_LOCATIONS` (the locations whose waker the
watchdog expects to poll) is derived from `PLATFORM_WAKER_LOCATIONS`
whichever stack deploys the wakers; an explicit `WAKER_LOCATIONS` wins.

The supervisor (Node unit) on every (re)start:

1. writes a runtime drop-in with `TimeoutStopSec = PROVISIONER_DRAIN_MS/1000 + 60`
   (default 1260 s) and `KillMode=mixed`: a stop SIGTERMs only the
   supervisor, which forwards it to the API and waits while the API drains
   its provisioner jobs (`alchemy deploy` is never killed mid-apply); the
   API is SIGKILLed 15 s before the timeout;
2. writes `/etc/caddy/Caddyfile` (`app.<domain>` → :3000, `api.<domain>` →
   :3001, automatic HTTPS) and reloads Caddy. v6 OBS-2: on the API host
   `/internal/metrics` is answered with 404 by Caddy itself unless the
   request carries `Authorization: Bearer …` (the API then checks
   `METRICS_TOKEN`, and answers 404 while it is unset);
3. fetches `PLATFORM_REPO_URL@PLATFORM_REPO_REF` into `/mnt/platform/repo`,
   exports that commit to `/mnt/platform/releases/<sha>` (`git archive`),
   links `.alchemy` and `.alchemy-local` to `/mnt/platform/shared/`, runs
   `bun install`, then atomically points `/mnt/platform/current` at it and
   keeps the newest 3 releases. State a pre-v3 supervisor kept in
   `/mnt/platform/repo/.alchemy*` is moved to `shared/` once;
4. installs (or removes) the backup timers (below);
5. runs the API (`bun run src/index.ts` in `apps/server`, override with
   `PLATFORM_API_COMMAND`/`PLATFORM_API_DIR`) from the release directory
   (`ALCHEMY_REPO_ROOT=<release>`, so a draining API keeps its own code) and
   restarts it with backoff.

The unit is redeployed whenever its env changes; `PLATFORM_RELEASE`
(default `GITHUB_SHA`, else the deploy time) makes every deploy pull. A
redeploy's `systemctl restart` waits for the drain, so a deploy can take up
to the drain window. Plan time warns when `PROVISIONER_HCLOUD_TOKEN` is
missing or equal to `HCLOUD_TOKEN` (customer VMs must live in their own
Hetzner project), and when state is local without backups.

#### Control-plane backups (v3 H13)

With `PLATFORM_BACKUP_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY_ID`,
`_SECRET_ACCESS_KEY` (optional `_REGION`, `_PREFIX`) and
`PLATFORM_BACKUP_PASSWORD` (restic password, ≥ 16 chars — keep a copy
offline) the supervisor installs restic (and mongodb-database-tools from
MongoDB's apt repo, key pinned), writes `/etc/alchemy/platform-backup.env`
(0600) and enables:

| Timer | When | What |
| --- | --- | --- |
| `alchemy-backup-state.timer` | hourly | `restic backup shared/.alchemy shared/.alchemy-local` |
| `alchemy-backup-mongo.timer` | 03:17 daily | `mongodump --archive --gzip \| restic backup --stdin` (not with `MONGO_HAS_PITR=1`) |

Both keep 7 daily + 4 weekly snapshots and, on success, set
`platform_meta {_id: "backups"}.lastBackupAt.{state,mongo}` in Mongo (read by
`/health/ready`). Run one by hand with `systemctl start
alchemy-backup-state.service`; verify restores quarterly with
`bun scripts/platform-restore-drill.ts` (restores the newest state snapshot
into a temp dir, `mongorestore --dryRun` or `--mongo-target-uri <scratch>`,
checks RPO 2 h / 26 h). `scripts/migrate-state.ts` copies local state into
Postgres (`ALCHEMY_STATE_URL=… bun scripts/migrate-state.ts --dir
/mnt/platform/shared --dry-run`, then without `--dry-run`; stop the
provisioner first).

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
| `PLATFORM_WAKER_LOCATIONS` | – (none) | comma list of locations, zones (`eu-central` = nbg1) or `<zone>:<n>` (n wakers on n locations of the zone) that get a waker VM (wake-on-connect), e.g. `eu-central:2,ash` |
| `PLATFORM_WAKER_SERVER_TYPE` | `cx23` in fsn1/nbg1/hel1, `cpx11` elsewhere | one type for all wakers (`cpx22`) or per location (`fsn1=cx23,ash=cpx21`) |
| `PROVISIONER_DRAIN_MS` | `1200000` | API drain window on stop; the supervisor's `TimeoutStopSec` is this + 60 s |
| `PLATFORM_BACKUP_S3_*`, `PLATFORM_BACKUP_PASSWORD`, `MONGO_HAS_PITR` | – (off) | control-plane backups, see below |
| `WAKER_TOKEN` | required with wakers | ≥ 32 chars master secret; passed through to the API. Each waker only gets its derived token (`wakerNodeToken(master, location, serverId)`) |
| `BACKUP_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` (+ `_PREFIX`, `_FORCE_PATH_STYLE`) | – (off) | v4 F2 offsite game backups (Hetzner Object Storage, R2, MinIO). A partial set fails the deploy at plan time. **The operator creates the bucket** (Hetzner Object Storage has no API in the provider yet); give the key access to that bucket only and add a lifecycle rule that aborts incomplete multipart uploads. |
| `CF_API_KEY` | – (off) | v4 F6 CurseForge search proxy; API only, never written to a game container |
| `TURNSTILE_SECRET_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | – (off) | v4 F10/F12 Cloudflare Turnstile; the site key also goes to the web build |
| `ADMIN_EMAILS`, `ADMIN_TOKEN` | – (off) | v4 F4 operator `/admin` page and internal fleet routes |
| `TRIAL_ENABLED` | on | v4 F10: `0` stops offering free trials |
| `PROVISIONER_GLOBAL_CONCURRENCY` | `4` | v4 F4 platform-wide provisioner slots (via the `PROVISIONER_*` prefix) |
| `AGENT_BUILD_ID` | computed | override of the current agent build id the API compares agents against |
| `GS_DNS_ZONE` | – (off) | game-server DNS zone (via the `GS_*` prefix): slug, vanity and SRV records |

API process env: computed defaults (`BETTER_AUTH_URL`, `CONTROL_PLANE_URL`,
`PUBLIC_API_URL` = `https://api.<d>`; `CORS_ORIGIN`, `PUBLIC_WEB_URL` =
`https://app.<d>`; `POLAR_SUCCESS_URL`; `PROVISIONER_DRIVER=alchemy`;
`GS_SSH_ALLOWED_CIDRS=<control ipv4>/32`), then pass-through from the deploy
env (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `GOOGLE_GENERATIVE_AI_API_KEY`,
`ALCHEMY_STATE*`, `WAKER_TOKEN`, the v4 variables above (`CF_API_KEY`,
`TURNSTILE_SECRET_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `ADMIN_EMAILS`,
`ADMIN_TOKEN`, `TRIAL_ENABLED`, `AGENT_BUILD_ID`), and every `POLAR_*`,
`BETTER_AUTH_*`, `BILLING_*`, `PROVISIONER_*`, `GS_*`, `AI_*`, `EVLOG_*`,
`BACKUP_S3_*` var), then explicit
`PLATFORM_API_ENV_<NAME>=…` overrides, then fixed values: `PORT=3001`,
`NODE_ENV=production`, `HCLOUD_TOKEN`, `ALCHEMY_REPO_ROOT` (the release
directory), plus `ALCHEMY_BUNDLE_CACHE` (default
`/mnt/platform/shared/bundle-cache`). Log shipping uses the passed-through
`EVLOG_*` variables.
The API env is shipped base64-encoded in the supervisor's unit env file
(chmod 600 on start). The web unit gets `NEXT_PUBLIC_SERVER_URL`,
`NODE_ENV` and, only when set, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`
(`collectWebEnv`), so the web build of an existing deploy does not change.

CI: `.github/workflows/platform.yml` typechecks/tests/lints this package on
changes and deploys/destroys the platform on `workflow_dispatch` with
`ALCHEMY_STATE=postgres`.

### Wakers

Where: a Floating IP can only be assigned to a server "within the same
network zone and project" (Hetzner), and the game servers' Floating IPs
live in the customer project. So with a separate customer project
(`PROVISIONER_HCLOUD_TOKEN`, the recommended setup) the **CustomerBase**
stack declares the wakers with the customer token (inputs: the variables
below plus `PLATFORM_DOMAIN`/`PLATFORM_API_HOST`; `PLATFORM_SSH_KEYS` are
written to `authorized_keys`, since Hetzner SSH keys are per project), and
the Platform stack declares them only while both share one project.
Migrating an existing split setup: the next Platform deploy drops its old
wakers (they never worked across projects) and CustomerBase creates new
ones, which register their new Hetzner ids; clear a stale
`WAKER_SERVER_IDS`, and re-hibernate any server still pinned to an old id.

v5 H5: a Floating IP can be routed to any VM of its network zone, so one
waker serves a whole zone, but Hetzner routes at most 20 Floating IPs to
one server. `PLATFORM_WAKER_LOCATIONS` takes locations, zone names
(`eu-central` = nbg1) or `<zone>:<n>` (n wakers, one per location of the
zone, default location first: `eu-central:2` = nbg1 + fsn1); the control
plane spreads hibernated servers over the live wakers of a zone. Launch
with `PLATFORM_WAKER_LOCATIONS=eu-central` only (a waker outside
`LAUNCH_WAKER_NETWORK_ZONES` warns about its fixed cost). An existing waker
keeps the type it runs (a type change would replace the VM), a new one
gets the first in-stock type of `WAKER_SERVER_TYPE_CANDIDATES`;
`PLATFORM_WAKER_SERVER_TYPE` always wins.

For each `PLATFORM_WAKER_LOCATIONS` entry: `Firewall "WakerFirewall-<loc>"`
(every catalog game port from `wakerListenPorts()` from anywhere, ICMP, 22
tcp from `PLATFORM_SSH_ALLOWED_CIDRS`, which must admit the CI runner that
deploys the unit), `Server "Waker-<loc>"`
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
Health: `GET http://127.0.0.1:9180/healthz` on the waker VM (200 while it
polls the control plane, 503 once the last successful poll is older than
3 poll intervals; JSON with the assignment count and poll ages).
`WAKER_HEALTH_HOST` / `WAKER_HEALTH_PORT` (0 = off) move it; the waker
firewall only opens game ports, so open the port yourself for a remote
monitor.

## Operator scripts (`scripts/`)

| Script | |
| --- | --- |
| `scripts/resolve-image-digests.ts` | `--write` pins every catalog image to its tag's current digest, `--check` exits 1 when one is stale, `--list` prints the pinned images |
| `scripts/migrate-state.ts` | copies `.alchemy/state` into Postgres (`ALCHEMY_STATE_URL`); copy-only, reports conflicts, `--dry-run`, `--overwrite` |
| `scripts/platform-backup.ts` | one backup run (`state` or `mongo`), started by the backup timers |
| `scripts/platform-restore-drill.ts` | quarterly restore drill against the newest snapshots |
| `scripts/check-unit-economics.ts` | v5 H4: Hetzner `GET /v1/pricing` (`HCLOUD_TOKEN`, read-only is enough) → cost vs price and margin per plan and the Static IP add-on; exits 1 when any sellable price has < 10% gross margin. `--snapshot` checks the committed `COST_ASSUMPTIONS` offline, `--json`. |
| `scripts/hetzner-preflight.ts` | v5 B3: `GET /v1/server_types` → every sellable plan × launch location without stock (with in-stock CPX wake fallbacks), the EU waker type, memory-table drift. Exits 1 on a plan with no EU stock at all, no waker type or drift (`--strict`: any sold-out pair). |
| `scripts/launch-smoke.ts` | Runbook stage 3: creates ONE REAL server per game through the API (`SMOKE_API_URL`, `SMOKE_API_KEY` of an internal account, `SMOKE_CS2_GSLT`), probes it as a player, hibernates, checks the waker, wakes and deletes it. Refuses to run without `--confirm-real-servers`; never run in CI. |
| `scripts/game-probes.ts` | Player-side status probes (Minecraft SLP, A2S, RakNet) used by the smoke test. |

| `scripts/ops-alert-issue.sh` | v6: `<check> <exit-code> [log]` opens (or comments on) the `ops-alert` issue "ops-alert: <check> failing", or closes it on exit 0; used by `.github/workflows/platform-scheduled.yml` |

`.github/workflows/platform-scheduled.yml` (v6) runs `hetzner-preflight`
daily (04:37 UTC) and the live `check-unit-economics` weekly (Mondays 04:41
UTC) with the `HCLOUD_TOKEN` secret of the `platform` environment (use a
read-only token), plus on demand.

They are type-checked and tested with this package (`tsconfig.json`
includes `../../scripts`).
