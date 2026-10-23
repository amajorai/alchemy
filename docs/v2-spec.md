# Alchemy Game Cloud v2: implementation spec

This spec covers F1 to F7. The contract is already in `packages/shared`. Build
against it; do not redefine its shapes. Everything below is in addition to
`ARCHITECTURE.md`.

**Contract files** (import via subpaths, no barrels):

| File | New in v2 |
| --- | --- |
| `@alchemy/shared/permissions` | `PERMISSIONS`, `GRANTABLE_PERMISSIONS`, `OWNER_ONLY_PERMISSIONS`, `IMPLIED_PERMISSIONS`, `PERMISSION_LABELS`, `ServerAccess`, `OWNER_ACCESS`, `accessFor`, `normalizePermissions`, `hasPermission`, `hasAllPermissions`, `serverAccess(dto)`, `AI_TOOL_PERMISSIONS`, Member/Invite DTOs and inputs, `MAX_MEMBERS_PER_SERVER`, `INVITE_TTL_MS`, `INVITE_TOKEN_BYTES`, `INVITE_WEB_PATH` |
| `@alchemy/shared/schedules` | step union, `ScheduleDto`, `ScheduleRun`, create/update inputs, `isCronSyntax`, `isValidTimeZone`, `renderBackupName`, limits |
| `@alchemy/shared/players` | `Player`, `PlayersSnapshot`, `PlayerAction(Input)`, `PLAYER_ACTIONS`, `PLAYER_LIST_FILES`, `playerActionCommands` (+ `PlayerActionError`) |
| `@alchemy/shared/mods` | `ModTarget`, `modTargetFor`, `modrinthFacets`, search/version/installed DTOs, `isAllowedModDownloadUrl`, `isSafeJarName`, `primaryModFile`, `MODRINTH_API_BASE`, `MAX_MOD_FILE_BYTES` |
| `@alchemy/shared/waker` | waker REST paths/headers, `WakerAssignment(s)`, `WakeRequest/Response`, `WakerEnvSchema`, `WAKER_TEXT`, `wakerListenPorts()`, rate/poll constants |
| `@alchemy/shared/api` | v2 route list in the header comment, `GameServerDto.access?`, `.autoWake?`, `.pendingPlanId?`, `UpdateServerInput.autoWake`, `ChangePlanInput/Response`, `CheckoutResponse`, `ActivityEntryDto` (with `actor`), `PlayerListsResponse`, `MAX_CONCURRENT_UPLOADS_PER_USER`, WS frames `players` / `schedule` / `access`, `GS_WAKER_SERVER_ID` |
| `@alchemy/shared/protocol` | `players.list` RPC, `players` agent event, `hello.features`, `AGENT_FEATURES`, `fs.uploadBegin.streaming`, `fs.uploadEnd.size`, archive and upload-sweep limits, `PLAYERS_POLL_INTERVAL_MS` |
| `@alchemy/shared/plans` | `validatePlanChange` → `PlanChangeCheck` |
| `@alchemy/shared/games` | `GameVariable.group` (`workshop` / `modpack`), CS2 `CS2_HOST_WORKSHOP_MAP` / `CS2_HOST_WORKSHOP_COLLECTION`, TF2 `SRCDS_WORKSHOP_AUTHKEY`, MC Java `TYPE=MODRINTH` + `MODRINTH_MODPACK` / `MODRINTH_VERSION` |

The tests in `packages/shared/src/v2-contract.test.ts` pin the behavior of the
helpers.

**Compatibility rules**

- The new DTO fields are optional so that old clients and old servers keep
  working. v2 servers MUST always fill `access` and `autoWake`, and fill
  `pendingPlanId` with `null` when no change is pending. Clients read access
  through `serverAccess(dto)`.
- New RPCs and agent behaviors depend on a feature. The agent sends
  `hello.features` (a subset of `AGENT_FEATURES`). The hub stores the list on
  `AgentConnection.meta.features`. Routes that need a feature the agent lacks
  answer `409 agent_outdated` ("Redeploy the server to update its agent").
- For now `apps/agent/src/agent.ts` has a count-only `players.list` handler,
  which was needed for the typecheck. It does not advertise `players`. F3/agent
  replaces it.

---

## Cross-cutting: access control (F5 foundation, build first)

Every feature below depends on this, so implement it before the features.

### db (`packages/db`)

- `src/models/server-member.model.ts` → `ServerMember`:
  `{ serverId: ObjectId, userId: string, permissions: string[], invitedBy: string, createdAt, updatedAt }`.
  Indexes: unique `{serverId:1,userId:1}`, `{userId:1}`.
- `src/models/server-invite.model.ts` → `ServerInvite`:
  `{ serverId, email (lowercased), tokenHash (sha256 hex, unique), permissions: string[], invitedBy: string, status: "pending"|"accepted"|"revoked", expiresAt: Date, acceptedBy: string|null, acceptedAt: Date|null, createdAt }`.
  Indexes: `{serverId:1,status:1}`, unique `{tokenHash:1}`, and a TTL index on
  `expiresAt` with `expireAfterSeconds: 30d`, which also prunes expired
  pending invites. "expired" is derived when `expiresAt < now`, never stored.
- `dto.ts`: change `toGameServerDto(server, options)` so that `options` takes
  `access?: ServerAccess` (default `OWNER_ACCESS`). Also emit
  `autoWake: { enabled: server.autoWake?.enabled ?? false }` and
  `pendingPlanId: server.pendingPlanId ?? null`. Add
  `toMemberDto`, `toInviteDto` and `toScheduleDto` (see F2).
- `ActivityLog` stays as it is (`userId` is the actor). `listActivity` joins
  the `user` collection for `actor {id,name,email}` and returns
  `ActivityEntryDto`, under the key `{ activity }`, which the route already
  uses.

### server (`apps/server`)

- `src/services/access.ts` (replaces the `ownership.ts` callers; keep
  `assertOwnership` for the tests):
  ```ts
  export interface ServerContext { server: GameServerDoc; serverId: string; access: ServerAccess }
  export async function loadServerAccess(id: string, userId: string): Promise<ServerContext>   // 404 if neither owner nor member
  export async function requireServerPermission(id: string, userId: string, permission: Permission | "owner"): Promise<ServerContext> // 403 forbidden "You don't have the <label> permission"
  export function accessForUser(server: GameServerFields, membership: ServerMemberFields | null, userId: string): ServerAccess | null
  ```
  The owner is `server.userId === userId`. A member is a `ServerMember` row
  whose permissions go through `accessFor("member", row.permissions)`.
  Deleted servers return 404.
- Every route uses `requireServerPermission` with the permission listed in
  the `api.ts` header. Owner-only routes are members, invites and the
  owner-only parts of PATCH. `DELETE /:id` needs `delete`; `/plan` and
  `/checkout` need `billing`.
- `ServerStore.toDto(server, access)` must pass the access through. Socket
  `init` and `server` frames are sent per socket, so each one carries that
  socket's access. Change `bus` fan-out of `server` frames to call a
  per-socket mapper.
- `GET /api/servers` returns owned servers plus servers where the user has a
  `ServerMember` row. Sort by createdAt desc; each item has its own `access`.
  `maxServersPerUser` counts owned servers only.
- WebSocket (`routes/socket.ts`): authorize on upgrade with
  `loadServerAccess`. Re-check per client frame: `command` needs
  `console.write`, `power` needs `power`. Filter outgoing frames: `console`
  and `init.consoleLines` need `console.read` (otherwise send `[]`); `stats`
  is always sent; `players` needs `players`; `schedule` needs `schedules`;
  `job` and `backup` are always sent. Membership changes publish
  `ServerBus.publishAccess(serverId, userId, access|null)`. The socket sends
  the `access` frame; on `null` it closes with code 4403.
- AI (`routes/ai.ts`): build `tools` by filtering
  `Object.entries(allTools)` with
  `hasPermission(access, AI_TOOL_PERMISSIONS[name])`. Any tool missing from
  the map is dropped. The system prompt names the caller's role and lists any
  disabled capabilities. New tools: `listPlayers` (players), `listSchedules`
  (schedules), `searchMods` (mods, read-only). Mutating tools keep
  `needsApproval`.
- Activity: every mutating route passes `userId: user.id`, so members are
  attributed. Members routes log `members.invited`, `members.accepted`,
  `members.updated`, `members.removed` and `members.left`.
- Members routes, in the new `routes/members.ts` (mounted on
  `/api/servers`) plus `routes/invites.ts` (mounted on `/api/invites`):
  - Create invite: enforce `MAX_MEMBERS_PER_SERVER` (members + pending
    invites). The email must not be the owner or an existing member. If a
    pending invite exists for the same email, replace it (revoke the old
    one). Token: `randomBytes(INVITE_TOKEN_BYTES).toString("base64url")`;
    store `sha256Hex(token)` (`lib/tokens.ts` already has sha256 helpers).
    The link is `${PUBLIC_WEB_URL}${INVITE_WEB_PATH}/${token}`. Rate limit:
    20 invites per owner per hour (TokenBucketLimiter).
  - Email (optional): when `RESEND_API_KEY` and `EMAIL_FROM` are set, POST
    `https://api.resend.com/emails` with `fetch` (no SDK) containing the
    link. Without them, the UI shows the link to copy. Add both variables to
    `.env.schema` (sensitive / optional) and pass them through the platform
    with the `PLATFORM_API_ENV_` prefix.
  - `GET /api/invites/:token` returns `InvitePreview` (404 `invite_invalid`
    for an unknown token, 410 for revoked or expired).
  - `POST /api/invites/:token/accept`: in one transaction (or one atomic
    update with `status: "pending"` in the filter), insert the
    `ServerMember` and set the invite to accepted. The session user's email
    must match the invite email case-insensitively and be verified when the
    auth config requires verification. Otherwise answer 403 with the message
    "This invite was sent to a different email". The owner cannot accept.
  - `PATCH /members/:memberId` normalizes the permissions and publishes the
    `access` frame. `DELETE` removes the row and publishes `access: null`; a
    member may delete their own row (leave).
  - Deleting a server removes its members and invites.

### web (`apps/web`)

- `src/app/invite/[token]/page.tsx` + `invite-view.tsx`: preview card
  (server name, game icon, inviter, permission chips), then a sign-in
  redirect (`routes.login(next)`), then Accept → `routes.server(id)`. Show
  the states: wrong email, expired, revoked.
- Settings → new "Members" card (`components/panel/settings/members-card.tsx`)
  for owners only: member list with permission checkboxes (from
  `PERMISSION_LABELS`, grantable only; implied ones are checked and
  disabled), pending invites with revoke, and an invite form (email +
  permission presets "Viewer" = console.read+files.read, "Operator" =
  +console.write+power+players, "Admin" = all grantable). After create,
  show the `inviteUrl` with a `CopyButton`. Members see a "Leave server"
  button.
- `panel-context.tsx` exposes `access` and `can(permission)`. `panel-nav.tsx`
  hides tabs the user cannot use (Console: console.read; Files: files.read;
  Backups: backups; Schedules: schedules; Players: players; Mods: mods;
  Settings: settings or owner; Assistant: always). Every action button
  checks `can(...)`.
- Dashboard (`dashboard-view.tsx`): servers where `access.role === "member"`
  get a "Shared" badge (same style as `Badge variant="secondary"`). Billing
  actions are hidden for members.
- `use-server-socket.ts` handles the `access` frame: on `null`, toast
  "Your access was removed" and route to the dashboard.
- Keep the design: pure black, minimal, X/Vercel style. Reuse the existing
  `@alchemy/ui` components.

### native / extension

- Native: the server list shows the Shared badge and hides power buttons
  without `power`. The console input requires `console.write`. Handle the
  `access` frame.
- Extension: hide power actions without `power`.

---

## F1: wake-on-connect

### Flow

```
hibernate job ── GS_RUNNING=false, GS_WAKER_SERVER_ID=<waker hetzner id>
   └─ stack: FloatingIpAssignment("IpAssignment", { floatingIp, server: { serverId: wakerId } })
waker (polls /assignments every 15s) ── ip addr add <fip>/32 dev eth0 label eth0:wk
player → <fip>:25565 ── routed by Hetzner to the waker
   ├─ status ping → "💤 Sleeping — join to wake"
   └─ login → Disconnect "Server is waking up, retry in ~60s"  +  POST /internal/waker/v1/wake
control plane: hibernated && autoWake.enabled && billing ok → queueWake(deps, server, null)
wake job ── GS_RUNNING=true → same "IpAssignment" updated in place to the new VM
```

### infra (`packages/infra`)

**`game-server.ts`**

- Read `env.GS_WAKER_SERVER_ID`. Keep **one** logical id `"IpAssignment"`
  in both modes, so that a wake or hibernate is an in-place update (Alchemy
  unassigns and then assigns), not a delete followed by a create:
  ```ts
  const wakerServerId = env.GS_WAKER_SERVER_ID ? Number(env.GS_WAKER_SERVER_ID) : undefined;
  if (floatingIp && (server || wakerServerId !== undefined)) {
    yield* FloatingIpAssignment("IpAssignment", {
      floatingIp,
      server: server ?? { serverId: wakerServerId as number },
    });
  }
  ```
  This works because `FloatingIpAssignmentProps.server` accepts
  `Ref<{ serverId: number }>`, so a plain stub
  (`alchemy/src/Hetzner/FloatingIpAssignment.ts`, "Assign with stub
  identities") is enough. Cross-stack `Ref`s
  (`alchemy/src/Ref.ts`, `ref(id, { stack, stage })`) also exist, but the
  game-server stages are separate CLI runs that would have to read the
  Platform stage's state. The env stub is simpler, and the provisioner
  already owns the value.
- Return `wakerServerId: wakerServerId ?? null` in the outputs.
  The README must document that a Floating IP can only be assigned to a
  server in its network zone. The provisioner only passes the waker of the
  server's own location.
- Add `"GS_WAKER_SERVER_ID"` nowhere else. It is part of the contract
  schema, so `gameServerEnvVars` forwards it.

**`platform.ts`** (Platform stack), new inputs:

| Env | Default | Meaning |
| --- | --- | --- |
| `PLATFORM_WAKER_LOCATIONS` | `""` (none) | comma list of `LocationId`s that get a waker |
| `PLATFORM_WAKER_SERVER_TYPE` | `cx23` in EU, `cpx11` in ash/hil/sin | override per platform |
| `WAKER_TOKEN` | required when locations are set | ≥32 chars; passed through to the API (`isApiPassthrough`: add `"WAKER_TOKEN"` to `API_PASSTHROUGH`) and to every waker |

For each location:
`Firewall("WakerFirewall-<loc>")` opens `wakerListenPorts()` from anywhere,
ICMP, and 22/tcp from `sshAllowedCidrs` (default: anywhere, as for control).
Then:
`Server("Waker-<loc>", { image:"ubuntu-24.04", serverType, location, firewalls:[fw], labels:{ "alchemy-game-cloud/role":"waker", "alchemy-game-cloud/location": loc }, userData: wakerUserData() })`.
Then `WakerService` is provided with
`WakerDeployment { bundleDir: yield* buildWakerBundle, server, env }`, where
`env = { WAKER_CONTROL_PLANE_URL: https://<apiHost>, WAKER_LOCATION: loc, WAKER_TOKEN, WAKER_INTERFACE: "eth0", WAKER_LOG_LEVEL: "info" }`.
Add to the outputs: `wakers: Record<loc, { serverId, ipv4 }>`.

**`cloud-init.ts`**: add `wakerUserData()`. It installs Bun (same snippet as
the game VMs, without Docker) and writes
`/etc/sysctl.d/60-alchemy-waker.conf` with `net.ipv4.ip_nonlocal_bind=1`
(plus `sysctl --system`), so that UDP sockets can bind to a Floating IP
before it is on the interface.

**New files** `src/waker-entry.ts` and `src/waker-bundle.ts`: copies of
`agent-entry.ts` / `agent-bundle.ts`, with entry
`import { loadWakerConfigFromEnv, runWaker } from "@alchemy/waker/main"`,
output `waker.js`, and temp prefix `alchemy-waker-`. Add `"@alchemy/waker":
"workspace:*"` to `packages/infra/package.json`.

Tests (`packages/infra/test/infra.test.ts`):
- `readPlatformInputs` parses the waker locations and rejects an unknown
  location.
- The `GS_WAKER_SERVER_ID` stub path is selected only when hibernated.

### waker (new `apps/waker`, package `@alchemy/waker`)

Layout: `package.json` (same shape as the agent: exports `"."` →
`src/main.ts` and `"./*"`, deps `@alchemy/shared`, `alchemy`, `effect`,
`zod`), `tsconfig.json`, `biome.json` (copy of the agent's).

```
src/main.ts          export interface WakerConfig { controlPlaneUrl; token; location; iface; logLevel; hetznerServerId: number | null }
                     export function loadWakerConfigFromEnv(env = process.env): WakerConfig   // WakerEnvSchema
                     export async function runWaker(config: WakerConfig): Promise<never>
src/service.ts       WakerService (Hetzner.Service launcher, same pattern as apps/agent/src/service.ts:
                     WakerDeployment Context.Service { bundleDir, env, server }, ships waker.js as extraFiles "waker/",
                     launches it with Bun, forwards signals; no MountVolume)
src/metadata.ts      hetznerServerId(): GET http://169.254.169.254/hetzner/v1/metadata/instance-id (2s timeout, cache)
src/control.ts       ControlClient { assignments(): Promise<WakerAssignmentsResponse>; wake(req: WakeRequest): Promise<WakeResponse> }
                     headers: Authorization Bearer, WAKER_HEADERS.{location,serverId,version}; 10s timeout; retries w/ jitter
src/addresses.ts     reconcileAddresses(iface, ips: string[]): `ip -4 -o addr show dev <if> label <if>:wk` → add/del `<ip>/32`
src/registry.ts      AssignmentRegistry: Map<ip, WakerAssignment>; byIp(ip); onChange listeners; debounce per ip (WAKER_WAKE_DEBOUNCE_MS)
src/listeners/tcp.ts     Bun.listen({ hostname: "0.0.0.0", port }) per TCP port in wakerListenPorts(); socket.localAddress → assignment
src/listeners/udp.ts     per assignment ip × UDP port: Bun.udpSocket({ hostname: ip, port }) (requires ip_nonlocal_bind); reconciled on change
src/protocols/minecraft-java.ts
src/protocols/source.ts
src/protocols/raknet.ts
src/dev.ts           local dev: WAKER_DEV_ASSIGNMENTS (JSON) instead of the control plane, binds 127.0.0.x
test/*.test.ts       byte-level protocol tests (construct client packets, assert replies), registry debounce, address diff
```

Why UDP sockets are bound per IP: Bun's `udpSocket` cannot report a
datagram's *destination* address (no `IP_PKTINFO`). TCP can bind
`0.0.0.0` and read `socket.localAddress`, which Bun provides. UDP sockets
are opened per Floating IP instead, and the bound `hostname` identifies the
assignment. When an assignment disappears, close its sockets. The CS2 and
TF2 game port is the same (27015/udp), so the gameId comes from the
assignment, never from the port.

Loop:
1. Fetch assignments every `pollIntervalSeconds` (default 15) and right
   after any wake.
2. Reconcile the addresses and the UDP sockets.
3. On a control-plane failure, keep the last good list.
4. When an ip has no assignment, drop TCP connections to it (destroy the
   socket immediately) and ignore its UDP datagrams.

Per-connection limits:
- Read at most 2 KiB before deciding.
- TCP idle timeout of 5 s.
- At most 64 concurrent TCP sockets per IP.
- Per-source-IP token bucket (20 packets/s) on UDP replies, so the waker
  cannot be used for amplification. A reply is never larger than 1.5× the
  request, except the MC status, which is TCP.

`wake()` is called at most once per IP per `WAKER_WAKE_DEBOUNCE_MS`, and
never for `state !== "hibernated"`. A `disabled` assignment still answers
as sleeping. For Java login with `state: "disabled"`, send the disconnect
"This server is asleep. Ask the owner to start it."

#### Wire protocols (researched)

All the multi-byte integers below are noted with their byte order.

**Minecraft Java Edition (TCP)**

All packets are `VarInt length | VarInt packetId | payload`. Strings are
`VarInt byteLength + UTF-8`. Reuse the VarInt helpers from
`apps/agent/src/query/minecraft.ts` by copying them; do not import
agent internals.

| Dir | State | Id | Name | Payload |
| --- | --- | --- | --- | --- |
| C→S | handshake | `0x00` | Handshake | VarInt protocolVersion, String(255) serverAddress, UShort port (BE), VarInt nextState (1 = status, 2 = login, 3 = transfer) |
| C→S | status | `0x00` | Status Request | (empty) |
| S→C | status | `0x00` | Status Response | String JSON |
| C→S | status | `0x01` | Ping Request | Long (8 bytes BE) |
| S→C | status | `0x01` | Pong Response | the same Long |
| C→S | login | `0x00` | Login Start | String(16) name, UUID (16 bytes; 1.20.2+; older clients send nothing or an optional UUID, so parse the name only) |
| S→C | login | `0x00` | Disconnect (login) | String JSON text component, e.g. `{"text":"Server is waking up, retry in ~60s"}` (still JSON in the login state on 1.20.3+; NBT is only used in configuration/play) |

- Status JSON:
  `{"version":{"name":"Waking…","protocol":-1},"players":{"max":<maxPlayers>,"online":0,"sample":[]},"description":{"text":"💤 Sleeping — join to wake"},"enforcesSecureChat":false}`.
  `protocol: -1` makes vanilla clients show `version.name` ("Waking…") in
  place of the player count.
- After the Pong, close the socket.
- On Login Start, send the Disconnect, close, and call
  `wake({ reason: "minecraft_login", username })`.
- Legacy ping (first byte `0xFE`, from clients before 1.7): reply with
  `0xFF` + UTF-16BE string `§1\0127\0<version>\0<motd>\00\0<max>` (length
  prefix as UShort BE char count), then close. Do not wake.
- If the next state is 3 (transfer), treat it like login.

**Source engine (TF2 / CS2), connectionless UDP** (all start with `FF FF FF FF`)

| Dir | Byte | Name | Payload |
| --- | --- | --- | --- |
| C→S | `0x54` 'T' | A2S_INFO | `"Source Engine Query\0"` [+ int32 LE challenge] |
| S→C | `0x41` 'A' | S2C_CHALLENGE | int32 LE challenge |
| S→C | `0x49` 'I' | S2A_INFO | byte protocol (17), str name, str map, str folder, str game, short LE appId, byte players, byte max, byte bots, byte type ('d'), byte env ('l'), byte visibility, byte vac, str version, byte EDF [+ EDF fields] |
| C→S | `0x55` 'U' | A2S_PLAYER | int32 LE challenge (`FF FF FF FF` = request one) |
| S→C | `0x44` 'D' | S2A_PLAYER | byte count, then per player: byte index, str name, int32 LE score, float32 LE duration |
| C→S | `0x56` 'V' | A2S_RULES | int32 LE challenge |
| S→C | `0x45` 'E' | S2A_RULES | short LE count, pairs of str |
| C→S | `0x57` 'W' | A2S_SERVERQUERY_GETCHALLENGE (deprecated) | reply S2C_CHALLENGE |
| C→S | `0x71` 'q' | A2S_GETCHALLENGE (client connect step 1, TF2) | int32 LE clientChallenge, then `"0000000000\0"` |
| S→C | `0x39` '9' | S2C_CONNREJECT | int32 LE clientChallenge, str reason (the client shows "Disconnected: <reason>") |
| C→S | `0x6B` 'k' | C2S_CONNECT (step 2, only after a real challenge) | (not reached) |

Multi-packet split replies (needed by the agent, and by the waker if you
add A2S_RULES):

- Header `FE FF FF FF` (int32 LE −2).
- int32 LE id. If bit 31 is set, the payload is bzip2: the first packet
  then carries int32 decompressed size + uint32 CRC32. The agent may reject
  compressed replies as `null`.
- byte total.
- byte number (0-based).
- short LE max packet size (Source engine only; absent on GoldSrc).
- payload.

Reassemble by id. Order the parts by number. The concatenated payload
starts with `FF FF FF FF` + type. Use a 2 s reassembly timeout and at most
16 parts.

Waker behavior:
- **A2S_INFO** without a valid challenge → S2C_CHALLENGE. The challenge is
  a per-source-ip random int32 kept 30 s.
- **A2S_INFO** with a valid challenge → S2A_INFO with:
  - name `WAKER_TEXT.sourceNamePrefix + assignment.name` (truncated to 63
    bytes);
  - map `"sleeping"`;
  - folder `tf` for TF2 and `csgo` for CS2;
  - game `"Team Fortress"` or `"Counter-Strike 2"`;
  - appId 440 or 730;
  - players 0, max `maxPlayers`, bots 0, `'d'`, `'l'`, visibility 0, vac 0;
  - version `"1.0.0.0"`;
  - EDF `0x80` + short LE game port.
- **A2S_PLAYER** → challenge, then `D` with count 0.
- **A2S_RULES** → challenge, then `E` with count 0.
- None of the above wakes the server, because server browsers and master
  crawlers send them constantly.
- **`q`** (TF2 connect) → `S2C_CONNREJECT` with the client's challenge and
  `WAKER_TEXT.sourceReject`. Then `wake({ reason: "source_connect" })`.
- **CS2** connects through Steam Networking Sockets
  (`steamdatagram`/GNS), not the legacy `q`/`k` handshake. Its packets do
  not start with `FF FF FF FF`. Therefore any datagram on the game port
  that is **not** connectionless (first 4 bytes ≠ `FF FF FF FF`) and is at
  least 16 bytes long counts as a connect attempt:
  `wake({ reason: "source_connect" })`. Send no reply. The client times
  out and retries; the MOTD-style name in the server browser explains why.
- Port 27020/udp (SourceTV) receives no replies. Port 27015/tcp (RCON) is
  accepted and closed.

**Bedrock / RakNet (UDP 19132)**

MAGIC (16 bytes): `00 FF FF 00 FE FE FE FE FD FD FD FD 12 34 56 78`.

| Dir | Id | Name | Payload |
| --- | --- | --- | --- |
| C→S | `0x01` | Unconnected Ping | int64 BE time, MAGIC, int64 BE clientGuid |
| C→S | `0x02` | Unconnected Ping (open connections) | same |
| S→C | `0x1C` | Unconnected Pong | int64 BE time (echo), int64 BE serverGuid, MAGIC, uint16 BE length + string |
| C→S | `0x05` | Open Connection Request 1 | MAGIC, byte RakNet protocol (11), zero padding up to the MTU |
| S→C | `0x06` | Open Connection Reply 1 | (not sent) |

The Pong string is
`MCPE;<motd>;<protocol>;<versionName>;<online>;<max>;<serverGuid>;<subMotd>;<gamemode>;<gamemodeNum>;<portV4>;<portV6>;`.
Use these values:
- motd: `WAKER_TEXT.bedrockMotd`
- protocol: `0`
- versionName: `"Waking"`
- online: `0`
- max: `maxPlayers`
- subMotd: the server name
- gamemode: `Survival`
- gamemodeNum: `1`
- ports: `19132;19133`

`serverGuid` is a stable random int64 per IP.

On Open Connection Request 1, check MAGIC, send nothing, and call
`wake({ reason: "raknet_connect" })`. The client shows "Unable to connect"
and the player retries after the wake.

### server (`apps/server`)

**Env** (`.env.schema` + `config.ts`):
- `WAKER_TOKEN` (sensitive, optional; the waker routes answer 503 when it
  is unset).
- `WAKER_SERVER_IDS` (optional JSON `{"fsn1":"123"}`, an operator
  override).
- `AppConfig.wakerToken` and `AppConfig.wakerServerIds`.

**db**:
- `GameServerFields.autoWake { enabled: boolean }` (default **true** for
  new servers; `false` for existing documents until a migration sets it,
  so that the DTO default `false` matches).
- `GameServerHetzner.floatingIpId: string | null` (take it from the stack
  output `floatingIpId`).
- `GameServerFields.wakerServerId: string | null` (set by a successful
  hibernate job when a waker id was passed; cleared on wake or delete).
- New model `WakerNode`
  `{ location (unique), hetznerServerId: string, version: string, lastSeenAt: Date, remoteIp: string }`.

**Routes** (`src/routes/waker.ts`, mounted at `WAKER_API_PREFIX` *before*
the session middleware, like the tunnel):
- Auth: `Authorization: Bearer` compared with `timingSafeEqual` against
  `config.wakerToken`. Reject with 401. Validate the headers with zod (the
  location must be a `LocationId`; the serverId must match `^\d+$`). Every
  call upserts `WakerNode`.
- `GET /assignments` → servers with
  `location = header location, wakerServerId = header serverId, status ∈ {hibernated, waking, hibernating, suspended}, ipv4 != null, deletedAt = null`,
  each mapped to a `WakerAssignment`:
  - `ports`: public ports of the game;
  - `name`: `server.name`;
  - `maxPlayers`: from the variables (`MAX_PLAYERS`, `CS2_MAXPLAYERS`,
    `SRCDS_MAXPLAYERS`) or the catalog default;
  - `state`: `waking`/`hibernating` → "waking";
    `suspended`/`!autoWake.enabled`/billing pending → "disabled";
    otherwise "hibernated".
  - `pollIntervalSeconds: WAKER_POLL_INTERVAL_SECONDS`.
- `POST /wake` (`WakeRequestSchema`):
  1. Look the server up by `ipv4 = ip` with the same location filter.
  2. Unknown → `rejected`.
  3. Status not in {hibernated} → `running` or `already_waking`.
  4. Gates: `autoWake.enabled`, not suspended, and billing ok
     (`billing.mode !== "subscription"` or `currentPeriodEnd > now`, or
     `BillingService.canRun(server)`, a new helper factored from the
     existing suspend logic). A failed gate → `rejected`.
  5. Rate limit with `TokenBucketLimiter({capacity: WAKE_REQUESTS_PER_MINUTE, refillPerSecond: WAKE_REQUESTS_PER_MINUTE/60})`
     keyed by serverId → `rate_limited` with `retryAfterSeconds`.
  6. `queueWake(deps, server, null)` → `queued`.
  7. `logActivity({ type: "server.autowake", message: "Woken by <username ?? 'a player'> connecting (<reason>)", userId: null, metadata: { reason, remote } })`.

  Idempotency: if `queue.hasPendingJob(serverId, ["wake","deploy","redeploy"])`,
  answer `already_waking` without enqueuing.

**Provisioner** (`drivers/alchemy.ts` `stackEnv`): when `ctx.action ===
"hibernate"`, resolve the waker id. Order: `config.wakerServerIds[location]`,
else `WakerNode` for the location with
`lastSeenAt > now - WAKER_STALE_AFTER_MS`, else none. Set
`GS_WAKER_SERVER_ID` only when `server.autoWake.enabled` and no
`GS_STABLE_IP=false`. Pass the resolver into `AlchemyDriverOptions` as
`resolveWakerServerId(location): Promise<string | null>`. On success, persist
`wakerServerId` (`DriverResult.wakerServerId?: string | null`, a new field).
The local driver ignores wakers, but `apps/waker/src/dev.ts` can be run
manually.

**PATCH /:id `autoWake`** (settings):
- Store the value.
- If the server is hibernated and the flag flipped, queue a `hibernate`
  job, which re-applies the hibernated stack and moves the IP to or from
  the waker. The job is cheap and idempotent.

### web

Settings → "Auto-hibernate" card gains an "Auto-wake on connect" switch with
help text: "While hibernated, players see 'Sleeping — join to wake'.
Joining starts the server (~60s)." Hide it when the location has no waker:
`CatalogResponse.wakerLocations: LocationId[]`. This is a new optional
field: add it to the catalog route response and the web type. It is read
from the fresh `WakerNode` rows. The overview of a hibernated server shows
"Wakes automatically when a player joins" when the setting is on.

### docs

`apps/fumadocs/content/docs/hibernation.mdx`: wake-on-connect section.
`self-hosting/`: the `PLATFORM_WAKER_LOCATIONS` and `WAKER_TOKEN` setup,
the network-zone caveat, and costs (one small VM per location).

---

## F2: scheduled tasks

### db

`src/models/schedule.model.ts` → `Schedule`:

```
serverId ObjectId, userId (creator), name, cron, timezone, enabled, onlyWhenEmpty,
steps Mixed[] (validated by ScheduleStepSchema on write),
nextRunAt Date|null, lockedBy string|null, lockedUntil Date|null,
lastRun { trigger, status, startedAt, finishedAt, log } | null, createdAt, updatedAt
```

Indexes: `{enabled:1,nextRunAt:1}` and `{serverId:1}`. Add
`toScheduleDto` in `dto.ts`.

### server

Add the dependency `"croner": "^10.0.1"` (`apps/server/package.json`).

**`src/scheduler/cron.ts`**:
- `nextRun(cron, timezone, after: Date): Date | null`, via
  `new Cron(cron, { timezone, paused: true }).nextRun(after)`.
- `validateCron(cron, timezone): string | null`: an error message when
  croner throws, or when two consecutive runs are less than
  `MIN_SCHEDULE_INTERVAL_MS` apart (check the next 5 runs).

**`src/scheduler/scheduler.ts`**:

```ts
export class Scheduler {
  constructor(deps: Pick<AppDeps, "hub" | "queue" | "store" | "bus">, options?: { instanceId?: string; tickMs?: number /*15_000*/ })
  start(): void; stop(): Promise<void>        // stop waits for running runs to finish their current step
  runNow(scheduleId: string, userId: string): Promise<ScheduleDoc>   // manual trigger, same lock
}
```

Each tick claims due schedules atomically, in a loop until null:
`Schedule.findOneAndUpdate({ enabled:true, nextRunAt:{$lte:now}, $or:[{lockedUntil:null},{lockedUntil:{$lt:now}}] }, { $set:{ lockedBy:instanceId, lockedUntil: now+lease, nextRunAt: nextRun(after now), "lastRun": {trigger:"schedule",status:"running",startedAt:now,finishedAt:null,log:""} } }, { sort:{nextRunAt:1}, new:true })`.

- The lease is 2 min. A heartbeat extends `lockedUntil` while the run is
  active.
- `nextRunAt` advances when the schedule is claimed, so a crash never
  re-runs the same slot. Missed slots while down are not replayed; only
  the next future slot runs.
- On completion, `$set lastRun.status/finishedAt/log` and unlock with the
  filter `lockedBy: instanceId`.
- Publish a `schedule` WS frame on every status change and every 10 log
  lines.

Executor (`src/scheduler/steps.ts`): `runSteps(ctx, schedule)` runs steps in
order and appends `"[i/n] <type>: <message>"` lines (capped at
`SCHEDULE_LOG_MAX_CHARS`).

- `onlyWhenEmpty`: before step 1, get the players via
  `hub.call("players.list")` if the feature is available, else from
  `status.get().stats.players.online`. If online > 0, the run is
  `skipped` ("3 players online"). If the server is hibernated it counts as
  empty.
- `power`: `performPower(deps, server, action, userId=null)`.
  `start` on a hibernated server queues a wake (existing behavior), and the
  executor then waits for the agent to connect (up to 10 min, by polling
  `hub.isConnected`).
- `command`: `hub.call(serverId,"console.command",{command})`. It needs the
  game to be running, else it fails with "Server is not running".
- `backup`: `hub.call("backup.create", { name: renderBackupName(...) })`,
  then wait for the `backup` event to reach `ready`/`failed` (subscribe to
  the bus, timeout 30 min).
- `hibernate` / `wake`: the same services as the routes (`queue.enqueue`
  hibernate with the existing guards / `queueWake`). Wait for the job to
  finish (poll `ProvisionJob` every 5 s, timeout 20 min).
- `wait`: sleep with abort on `stop()`.
- Activity: `schedule.run` with
  `metadata { scheduleId, status, trigger }` and `userId: null`
  (`metadata.createdBy = schedule.userId`).
- Wire it in `services.ts` / `index.ts` (start after the DB connects; stop
  on shutdown before the hub).

Routes (`src/routes/schedules.ts`, permission `schedules`):
- Enforce `MAX_SCHEDULES_PER_SERVER`.
- Validate with the shared schemas, then `validateCron`.
- On create/update, recompute `nextRunAt`; it is null when disabled.
- Delete is refused while a run holds the lock (409 `busy`).
- `POST .../run` does a claim with the same lock filter, minus the
  `nextRunAt` condition. It responds immediately with
  `lastRun.status = "running"` and executes in the background.
- Server delete removes its schedules.

Tests (`apps/server/test/scheduler.test.ts`, using the existing
in-memory/mongo helpers):
- Claim exclusivity: two Scheduler instances, one run.
- `nextRunAt` advance.
- `onlyWhenEmpty` skip.
- Step failure stops the run.
- DST: `0 2 * * *` Europe/Berlin across the March change is croner-defined;
  assert no exception and a monotonic order.

### web

`src/app/servers/[id]/schedules/page.tsx` +
`components/panel/schedules/schedules-tab.tsx`, plus a nav tab
(`CalendarClock` icon) gated by `schedules`.

- The list shows name, a human cron summary (presets: "Every day at 04:00",
  "Every hour", "Every Monday …"; other expressions are shown raw), next
  run in the schedule's timezone, last run badge and log (collapsible
  `<pre>`), an enable switch, "Run now", edit and delete.
- The editor dialog has: name; cron (presets dropdown + raw field validated
  with `isCronSyntax`); timezone (default
  `Intl.DateTimeFormat().resolvedOptions().timeZone`, searchable select from
  `Intl.supportedValuesOf("timeZone")`); an "Only when no players are
  online" checkbox; and a steps list (add / remove / reorder with up/down
  buttons, keyboard accessible) with a per-type form.
- Live updates come from the `schedule` WS frame.

### docs

`panel/schedules.mdx`: examples for a nightly restart with a warning
command, a backup before restart, and hibernating at night.

---

## F3: players

### agent

- New `src/players.ts`:
  `class PlayerTracker { constructor(opts: { game: GameManager; runtime: RuntimeDriver; config: () => GameRuntimeConfig | null; emit: (snapshot: PlayersSnapshot) => void }); list(): Promise<PlayersSnapshot>; start(): void; stop(): void }`.
  - `minecraft-java`:
    - docker runtime: `runtime.exec(["rcon-cli", "list", "uuids"])`. Add
      `exec(args: string[], opts?: { timeoutMs }): Promise<{ code, stdout, stderr }>`
      to `RuntimeDriver` (`runtime/types.ts`), implemented by docker as
      `docker exec <container> …`. The process runtime returns
      `unsupported`.
    - process runtime: write `list uuids` to the console and capture the
      first matching line within 3 s.
    - Parse
      `There are (\d+) of a max of (\d+) players online: (.*)`. Entries
      are `Name (uuid)` or `Name`. Paper may prefix the output with
      `[HH:MM:SS INFO]:`, so match anywhere in the line. Strip `§x` color
      codes.
  - `minecraft-bedrock`: console `list`. The reply is
    `There are N/M players online:` and then the next line is a
    comma-separated list of names. Use a 3 s capture window (add
    `ConsoleBuffer.waitForLines(predicate, timeoutMs)` in `console.ts`).
  - `tf2`/`cs2`: extend `query/a2s.ts`:
    - `queryA2sPlayers(host, port, timeoutMs)`: A2S_PLAYER with a challenge
      round trip.
    - Add multi-packet (`FE FF FF FF`) reassembly to the shared receive
      path (used by INFO too; F7d).
    - Then console `status` capture (2 s). Parse the
      `# <userid> <slot?> "<name>" <steamid> <time> <ping> <loss> <state>`
      rows (both the TF2 and CS2 formats; write regexes and tests from
      sample outputs in `test/fixtures/status-*.txt`) and merge them by name
      to fill `userId`/`steamId`/`pingMs`.
  - Return `supported: false, source: "none"` when the game is not
    running. Cache results for 5 s.
  - Poll every `PLAYERS_POLL_INTERVAL_MS` while `running`. Only emit the
    `players` event when the set of names changes (or the counts change).
- Wire `"players.list": () => players.list()` in `agent.ts` (replacing the
  baseline). Add `features: ["players", …]` to `hello` (`tunnel.ts`).
- `dev/fake-game.ts`: support `list` / `list uuids` (vanilla output format,
  2 fake players after a `join <name>` debug command) so that the
  integration tests cover the console path.
- Tests: parsers (`test/players.test.ts`), A2S_PLAYER and multi-packet
  byte fixtures (`test/query.test.ts`), and fake-game `list`.

### server

- `src/routes/players.ts` (permission `players`):
  - `GET /:id/players` → `hub.call("players.list")` (feature-gated; when
    the agent is offline answer `{supported:false, …}` with 200 rather
    than an error).
  - `POST /:id/players/action` → `playerActionCommands(server.gameId,
    input)`. A `PlayerActionError` maps to 400 `invalid_params`. Then send
    each command with `console.command`, sequentially. This consumes the
    `limits.commands` bucket. Log the activity as `players.<action>`
    (`metadata { name, steamId, userId }`).
  - `GET /:id/players/lists` → `fs.readText` for each `PLAYER_LIST_FILES`
    entry (a missing file means an empty list):
    - MC JSON arrays: `{name, uuid, level?, reason?, expires?}`, mapped to
      `detail` "op level 4" or "reason · expires".
    - Bedrock `allowlist.json` `{name, xuid}` and `permissions.json`
      `{permission, xuid}`.
    - Source `banned_user.cfg` lines `banid 0 STEAM_…`.
    - Never error on parse failure; return `entries: []` and log a warning.
- `tunnel/agent-hooks.ts`: on the `players` event, publish a `players` WS
  frame and update the idle tracking with `online`.

### web

`src/app/servers/[id]/players/page.tsx` + `components/panel/players/*`, plus
a nav tab (`Users` icon).

- Online table: name, avatar for MC (`https://mc-heads.net/avatar/<uuid|name>/24`
  via `<img>` with alt text, following the existing patterns, or a plain
  initial when Next `<Image>` is not configured for that host), score/time
  for Source, ping.
- Row actions are a dropdown of the game's `PLAYER_ACTIONS`. Destructive
  ones (kick, ban) open a reason dialog.
- Add-player form for whitelist/op by name (MC).
- Lists section with tabs from `PLAYER_LIST_FILES`, each entry with the
  inverse action (pardon, deop, whitelist remove).
- Live updates come from the WS `players` frame, plus a refetch every 30 s.

### docs

`panel/players.mdx`.

---

## F4: mods and plugins

### server

`src/services/modrinth.ts`:

```ts
export class ModrinthClient {
  constructor(options?: { baseUrl?: string /*MODRINTH_API_BASE*/; userAgent?: string; fetch?: typeof fetch })
  search(target: ModTarget, q: ModSearchQuery): Promise<Omit<ModSearchResponse, "target">>
  versions(projectIdOrSlug: string, target: ModTarget): Promise<ModVersion[]>
  version(versionId: string): Promise<ModVersion>
  project(projectIdOrSlug: string): Promise<{ id: string; slug: string; title: string; projectTypes: string[] }>
  latestRelease(): Promise<string | null>     // cached 1h
  versionsByHash(sha1s: string[]): Promise<Record<string, ModVersion>>
}
```

Modrinth API v2 calls, verified with `curl` on 2026-10-23:

- `User-Agent: alchemy-game-cloud/<version> (<PUBLIC_WEB_URL>)` is required
  by Modrinth (requests without one may be blocked). Rate limit:
  300 req/min per IP. Cache GETs in memory (LRU, 60 s for search, 10 min for
  versions).
- `GET /v2/search?query=<q>&facets=<json>&index=<relevance|downloads|follows|newest|updated>&offset=<n>&limit=<n≤100>`.
  - Facets: JSON `string[][]`, an AND of OR-groups. Build them with
    `modrinthFacets(target)`, e.g.
    `[["categories:paper","categories:spigot","categories:bukkit"],["project_type:plugin"],["server_side:required","server_side:optional"],["versions:1.21.4"]]`.
  - Response:
    `{ hits: [{ project_id, project_type, slug, author, title, description, categories, display_categories, versions, downloads, follows, icon_url, date_created, date_modified, latest_version, license, client_side, server_side, … }], offset, limit, total_hits }`.
  - Map `project_id`→`projectId`, `icon_url`→`iconUrl` (`""` becomes
    null), `date_modified`→`dateModified`.
  - Note that dual mod/plugin projects (WorldEdit) report
    `project_type: "mod"` with `all_project_types: ["mod","plugin"]`. The
    `project_type:plugin` facet still matches them.
- `GET /v2/project/{id|slug}/version?loaders=<json string[]>&game_versions=<json string[]>&include_changelog=false`.
  - Response: an array of
    `{ id, project_id, name, version_number, version_type, game_versions, loaders, date_published, downloads, files: [{ url, filename, primary, size, hashes: { sha1, sha512 } }], dependencies: [{ project_id, version_id, dependency_type }] }`.
  - Files are served from `https://cdn.modrinth.com/data/<projectId>/versions/<versionId>/<filename>`.
  - Pass `loaders = target.loaders`, and `game_versions = [gameVersion]`
    when it is set.
- `GET /v2/version/{id}`: the same shape as a single version.
- `POST /v2/version_files` `{ hashes: [sha1…], algorithm: "sha1" }` →
  `{ <sha1>: version }`. Use it to identify installed jars.
- `GET /v2/tag/game_version` → `[{ version, version_type, date, major }]`.
  `latestRelease` is the first entry with `version_type === "release"`.

Routes (`src/routes/mods.ts`, permission `mods`, Minecraft Java only;
otherwise 409 `mods_unsupported`):

- **Target**: `modTargetFor(gameId, effectiveVariables, await modrinth.latestRelease())`,
  where the effective variables are the catalog defaults merged with the
  overrides. A null target means 409 `mods_unsupported`, with the reason
  "Vanilla servers can't load plugins. Switch Server type to Paper or
  Fabric." / "Mods are managed by the Modrinth modpack."
- **Search / versions**: pass through.
- **Install**:
  1. Resolve the version (given, or the newest compatible one: `versions()`
     sorted with release before beta before alpha, then by date).
  2. Take `primaryModFile`. Require `isAllowedModDownloadUrl(file.url)`,
     `isSafeJarName(file.filename)` and `file.size <= MAX_MOD_FILE_BYTES`.
  3. `hub.call("fs.pull", { url, path: \`${target.directory}/${filename}\` })`
     with `rpcTimeoutFor("fs.pull")`.
  4. Store an `InstalledModRecord` (db model `installed-mod.model.ts`:
     `{ serverId, path, sha1, projectId, versionId, versionNumber, title, installedBy, createdAt }`,
     unique `{serverId, path}`).
  5. Do not auto-install dependencies. Return the required
     `dependencies` in the response and let the UI offer "Install
     dependency" buttons.
  6. Log the activity as `mods.install`.
- **List**:
  1. `fs.list(target.directory)`, then keep `*.jar` and `*.jar.disabled`.
  2. Join with the `InstalledModRecord`s by path.
  3. For unmatched jars ≤ 50 MB, optionally identify them: read the sha1
     via `fs.readChunk` streaming, at most 10 per request, and call
     `versionsByHash`. This is best-effort; skip it on any error.
- **Remove**: `fs.delete([\`${directory}/${fileName}\`])`, delete the
  record, and log the activity as `mods.remove`.
- `fs.pull` on the agent already enforces redirects, size and ownership.
  Keep the host allowlist check on the **server**, before the RPC.

Workshop and modpacks need no new routes. The variables carry `group`;
PATCH `variables` is reused (permission `settings` **or** `mods` for keys
whose group is `workshop`/`modpack`: when the caller lacks `settings`,
check that every changed key is one of those).

### web

`src/app/servers/[id]/mods/page.tsx` + `components/panel/mods/*`, plus a nav
tab (`Puzzle` icon) gated by `mods`, shown for every game.

- Minecraft Java with a target:
  - search box with sort and pagination;
  - results grid (icon, title, author, downloads, categories);
  - version picker dialog;
  - Install button → toast + "Restart required" banner with a Restart
    button (permission `power`);
  - installed list with Remove and an "update available" badge (when the
    newest compatible versionId differs from the record).
- Modpack section (Minecraft Java): a `TYPE=MODRINTH` explainer, and the
  `MODRINTH_MODPACK` / `MODRINTH_VERSION` variables edited inline, with a
  warning that switching the type rebuilds the server files.
- CS2/TF2: the `workshop` group variables (CS2 map ID / collection ID; TF2
  API key + hint to set the start map to `workshop/<id>`), with links to
  `https://steamcommunity.com/app/730/workshop/` and
  `https://steamcommunity.com/app/440/workshop/`.
- The Settings variables card filters out `group` variables, so they are
  not duplicated.

Research notes:
- itzg's env var for modpacks is `MODRINTH_MODPACK`, not
  `MODRINTH_PROJECT` (docs: `docs/types-and-platforms/mod-platforms/modrinth-modpacks.md`).
  `MODRINTH_VERSION` pins the pack version, and `MODRINTH_LOADER` narrows
  the loader.
- joedwards32/cs2 README, section "Steam Workshop", marked experimental:
  `CS2_HOST_WORKSHOP_MAP` (a map id loaded on start) and
  `CS2_HOST_WORKSHOP_COLLECTION` (a collection id, then
  `ds_workshop_listmaps` / `ds_workshop_changelevel <map>` via RCON).
  `CS2_STARTMAP`/`CS2_MAPGROUP` are ignored when workshop maps are set.
- cm2network/tf2: `SRCDS_WORKSHOP_AUTHKEY` (a Steam Web API key) is
  required for workshop maps, which are then loaded with
  `SRCDS_STARTMAP=workshop/<id>`.

### docs

`panel/mods.mdx` (plugins vs mods by server type, modpacks, Workshop).

---

## F5: sub-users

The model, routes, enforcement and UI are covered in the
*Cross-cutting: access control* section above. Remaining items:

- `apps/web/src/lib/routes.ts`: add `invite: (token) => \`/invite/${token}\``
  and make `safeNextPath` accept it (it already accepts any relative path).
- `apps/web/src/proxy.ts`: `/invite/*` must be reachable signed-out. The
  page handles sign-in.
- Server tests: `apps/server/test/members.test.ts`:
  - invite → accept → member access;
  - wrong email → 403;
  - an expired invite;
  - a member without `files.write` gets 403 on PUT `files/content`;
  - a member without access gets 404;
  - AI tool filtering (unit-test the tool-set builder);
  - WS `command` rejected without `console.write`;
  - removal sends `access: null` and closes the socket.
- Docs: `panel/members.mdx`.

---

## F6: plan resize

### server

`POST /api/servers/:id/plan` (permission `billing`, `ChangePlanInputSchema`):

1. The server must be in one of `active | installing | hibernated | unreachable | error`,
   with no pending `deploy|redeploy|wake|hibernate|destroy` job. Otherwise
   answer 409 `invalid_state`.
2. Run `validatePlanChange({ current: PLANS[server.planId], currentVolumeGb: server.hetzner.volumeGb ?? undefined, game, location, target })`.
   On failure, answer 400 `plan_change_invalid` with
   `details: { code }`. Add `hetzner.volumeGb` (a new db field from the
   stack's Volume size, which the stack should also output as
   `volumeGb: volumeSize`).
3. Billing:
   - `subscription` mode:
     `polar.subscriptions.update({ id: server.billing.subscriptionId, subscriptionUpdate: { productId: products[target.polarSlug] } })`
     (`SubscriptionUpdateProduct { productId, prorationBehavior? }`; omit
     `prorationBehavior` to use the organization's default proration).
     Missing product mapping → 503. A Polar error → 502
     `billing_failed`, with no state changed.
   - `usage` / `free` / disabled: no billing call.
   - Put this in `BillingService.changePlan(server, target): Promise<{ updated: boolean }>`.
   - The `subscription.updated` webhook must accept a product that matches
     `pendingPlanId` or `planId` without treating it as a new subscription.
4. Persist `planId = target.id`, `pendingPlanId = target.id`. Log the
   activity `server.plan_changed` with `{ from, to }`.
5. Apply:
   - **Hibernated/suspended** → `apply: "immediate"`. If
     `check.volumeGrows`, enqueue `hibernate` (re-applies the hibernated
     stack, so the Volume grows while detached). The next wake uses the
     new server type.
   - **Running** → `apply: "hibernate_then_redeploy"`. Enqueue `hibernate`
     and then `wake` (jobs are serialized per server; add
     `ProvisionJob.context: { reason: "plan_change", from, to }`, a new
     optional Mixed field, shown in the jobs timeline). This avoids
     replacing the VM create-first while the Volume is attached (see the
     comments in `game-server.ts`), and resizes the Volume while it is
     detached. Before the hibernate job, warn the players by sending
     `say Server is restarting to change plan` through the console when
     the game is running (best-effort).
   - `redeploy` stays in the enum for future in-place changes. It is not
     used now, because every plan pair differs in server type.
6. Clear `pendingPlanId` on success of the last job (`worker.ts`, when the
   job context is `plan_change`). On a failure, keep `pendingPlanId` and
   the status `error`. The new `planId` stays (billing already changed),
   and the user can retry with Redeploy or Wake.

**Usage mode**: the current hour's `UsageRecord` keeps the old `planId`
(`$setOnInsert`). That is accepted: up to 1 h is billed at the old rate.
Document it.

### agent (filesystem growth)

`volume.ts`: after `waitForVolume`, when the mounted ext4 filesystem is
smaller than the block device, run `resize2fs <device>`. This is an online
grow. It is idempotent, and on failure the agent logs a warning and does
not crash. Find the device from `/proc/self/mounts` for
`VOLUME_MOUNT_PATH`. Skip it in the process runtime (dev). Add a unit test
for the mount-table parser.

### web

Settings → "Plan" card (owner only; `billing`):

- Show the current plan, and a picker of the `PLAN_LIST` entries filtered
  with `validatePlanChange` (invalid entries are disabled, with the reason
  as a tooltip).
- Show a diff table (vCPU, RAM, disk, Volume, price per month or per hour
  depending on the billing mode) with arrows ↑↓.
- Confirmation dialog: "Your server will hibernate and restart on <new
  plan> (about 2–4 minutes). Billing is prorated by Polar." It changes to
  "applies on next wake" when hibernated.
- While `pendingPlanId` is set, show a "Changing plan…" banner.

### docs

`billing.mdx`: plan changes and proration; volumes can only grow.

---

## F7: hardening

### (a) Streaming multipart upload (server + agent)

- server `routes/files.ts` upload: replace `collectUploads` (full
  buffering) with `@fastify/busboy` (`"@fastify/busboy": "^3.2.4"`),
  driven from `Readable.fromWeb(c.req.raw.body)`.
  - Limits: `files: 100`, `fileSize: MAX_UPLOAD_BYTES`, `fields: 0`,
    `parts: 101`.
  - For each `file` part:
    1. `sanitizeUploadName` + `joinUploadPath`.
    2. `fs.uploadBegin({ path, size: MAX_UPLOAD_BYTES, streaming: true })`.
    3. Accumulate stream data into a `FILE_CHUNK_BYTES` buffer. When it is
       full, **pause** the part stream, `await hub.call("fs.uploadChunk",
       …)`, and resume. This gives real backpressure: at most one chunk in
       flight per upload.
    4. On end, flush and call `fs.uploadEnd({ uploadId, size })`.
    5. On any error, client abort (`c.req.raw.signal`) or busboy `limit`,
       call `fs.uploadAbort` and reject.
  - Requires the agent feature `streaming-upload`. Without it, fall back to
    buffering **one file part at a time** to a temp file on the API host
    (`os.tmpdir()`), to learn the size, then the old exact-size path.
  - Per-user concurrency: `UploadSlots` (`lib/upload-slots.ts`, a
    `Map<userId, number>`) with `MAX_CONCURRENT_UPLOADS_PER_USER`. Beyond
    the cap, answer 429 `upload_limit`. Release in `finally`.
- agent `uploads.ts`:
  - `begin(path, size, streaming)`: streaming means no preallocation;
    `size` is the cap.
  - `chunk` keeps the bound check against the cap.
  - `end(id, size?)`: for streaming, require `size` and check that the
    written ranges cover `[0,size)` contiguously. Then
    `handle.truncate(size)` and the atomic rename. A non-streaming upload
    with a provided size that does not match is `invalid_params`.
  - Add `"streaming-upload"` to `hello.features`.
- Tests: an agent unit test for a streaming begin/chunk/end, plus a
  truncation test. A server integration test that uploads 3 files (one of
  2.5 MiB) and checks the chunk RPC ordering and the 429 on the fourth
  concurrent upload.

### (b) Polar usage ingest outbox (server + db)

- `usage-record.model.ts`: add
  - `status: "pending" | "sent"` (default "pending"; set "pending" on
    every `$inc`);
  - `attempts: number`;
  - `nextAttemptAt: Date | null`;
  - `lastError: string | null`;
  - index `{status:1,nextAttemptAt:1}`.
- `UsageMeter.report()`:
  - Select `status:"pending"` and (`nextAttemptAt` null or ≤ now) within
    `REPORT_WINDOW_MS`.
  - On ingest success, set `status:"sent"` with the reported counters only
    if they did not change in between. Use a filter on the current
    `minutesRunning`/`minutesHibernated`; otherwise leave it pending.
  - On failure, `$inc attempts` and set `nextAttemptAt = now + min(5min·2^attempts, 6h)`
    and `lastError`. A 4xx validation error (`HTTPValidationError` / 422)
    on one batch should fall back to per-record ingest, to isolate a poison
    record. A record failing alone with a 4xx 10 times is marked
    `status:"sent"` with `lastError` and logged at error (dead-letter), so
    that it never blocks the queue.
- The idempotent `externalId` is unchanged
  (`${serverId}:${bucket}:${state}:${total}`), so Polar deduplicates resends.
- Migration: existing documents with reported == minutes become `sent`.
  Run it in the `markLegacyRecordsReported` step.
- Tests: extend `apps/server/test/billing.test.ts` with ingest failure →
  backoff, then success → sent; a poison record; and a concurrent increment
  that stays pending.

### (c) Reopen checkout (server + web)

- `POST /api/servers/:id/checkout` (`billing`): only for
  `status === "pending_payment"`, else 409.
  - If `billing.checkoutId` is set, `polar.checkouts.get({id})`. If its
    status is `open` and it has not expired, return its `url`.
  - Otherwise `billing.createCheckout(server, user)` (existing), store the
    new `checkoutId`, and return `CheckoutResponse`.
  - Rate limit: 10 per hour per user.
  - With billing disabled, answer 409.
- Web: the dashboard card and the panel `state-screens.tsx` pending-payment
  screen get a "Complete payment" button that calls it and does
  `window.location.assign(checkoutUrl)`. Native: open it with
  `WebBrowser.openBrowserAsync`.

### (d) Agent hardening

- **Zip-bomb guard** (`archive.ts`, `extractArchive`). Before extracting,
  list the archive:
  - zip: `unzip -Z -t` / `unzip -l`. Parse the totals line
    `"<n> files, <bytes> bytes uncompressed"`. Prefer reading the central
    directory directly: parse the End Of Central Directory record (find
    `PK\x05\x06` in the last 64 KiB plus the comment; ZIP64 locator
    `PK\x06\x07` → `PK\x06\x06`), then sum the uncompressed sizes of the
    central directory entries (`PK\x01\x02`, uint32 at offset 24; ZIP64
    extra field id `0x0001`). Do this in pure TS, so `unzip`'s formats do
    not matter.
  - tar/tgz: stream `tar -tvzf` (or `-tvf`) and sum the size column. Abort
    early once over the limit.
  - Reject with `too_large` if `entries > ARCHIVE_MAX_ENTRIES` or
    `total > min(ARCHIVE_MAX_UNCOMPRESSED_BYTES, freeBytes(destination) * ARCHIVE_FREE_DISK_RATIO)`.
    Use `statfs` for the free bytes.
  - The existing `isUnsafeMemberName` check stays.
  - Add `"extract-guard"` to the features.
  - Tests: a crafted zip whose central directory claims 60 GiB (built
    in-test with a manual EOCD), a zip with too many entries, a valid
    small zip, and a tgz.
- **Stale temp sweep** (`uploads.ts`): on startup and every
  `UPLOAD_TEMP_SWEEP_INTERVAL_MS`, walk the data root (skip symlinks; at
  most depth 32 and 500k entries, yielding every 1k) and unlink
  `*.alchemy-upload-*` files older than `UPLOAD_TEMP_MAX_AGE_MS` that are
  not active uploads. Do this through the owned-file helper, so it runs as
  the game uid. Log the count. Test it with mtime manipulation (`utimes`).
- **A2S multi-packet** (`query/a2s.ts`): see the F3 wire table. Reassemble
  `FE FF FF FF` packets for INFO, PLAYER and RULES. Test it with fixture
  bytes split into 3 packets out of order.

### (e) Web unsaved-changes guard

`file-editor.tsx` already guards `beforeunload` and close. Add guarding for
panel tab switches and in-app navigation:

- `panel-context.tsx`: `registerNavigationGuard(id, () => boolean /*dirty*/)`
  and `confirmNavigation(): Promise<boolean>`.
- `panel-nav.tsx`: tab `<Link onClick>` calls `confirmNavigation()`. When
  something is dirty, it `preventDefault`s, shows an AlertDialog ("Discard
  unsaved changes to <file>?" with the actions Discard / Keep editing), and
  then calls `router.push(href)`.
- The editor registers while `dirty`.
- Also cover the browser back/forward buttons with a `popstate` listener
  that re-pushes the current URL when the user cancels.
- Add a unit test of the guard registry in `panel-helpers.test.ts`.

---

## Clients and docs checklist

- **native** (`apps/native`): Shared badge; permission-gated controls; the
  `access` frame; a Players list (read-only + kick) using
  `GET /players` + the WS `players` frame; complete payment (F7c);
  `pendingPlanId` banner.
- **extension** (`apps/extension`): Shared badge; hide power controls
  without `power`; auto-wake indicator on hibernated servers.
- **fumadocs**:
  - `hibernation.mdx` (F1);
  - `panel/schedules.mdx` (F2), `panel/players.mdx` (F3),
    `panel/mods.mdx` (F4), `panel/members.mdx` (F5);
  - `billing.mdx` (F6, F7c);
  - `self-hosting/*`: `WAKER_TOKEN`, `PLATFORM_WAKER_LOCATIONS`,
    `RESEND_API_KEY`, `EMAIL_FROM`, `WAKER_SERVER_IDS`;
  - `api/*`: regenerate from the `api.ts` header (every v2 route, with its
    permission).
- **ARCHITECTURE.md**: add `apps/waker` to the diagram and the packages
  table; add the new models (`ServerMember`, `ServerInvite`, `Schedule`,
  `InstalledModRecord`, `WakerNode`); change the security model to "Every
  `/api/servers/:id/*` route checks owner or member permission".

## Suggested build order

1. Access control (F5 core): db models, `services/access.ts`, route
   migration, DTO `access`, WS/AI filtering.
2. F7 (a)(b)(c)(d)(e): independent and small; they unblock reliability.
3. F3 agent and server, then the web Players tab (needed by
   `onlyWhenEmpty`).
4. F2 scheduler.
5. F4 mods.
6. F6 plan change (needs `hetzner.volumeGb`, the stack output, and the
   agent `resize2fs`).
7. F1 waker: the stack change, the `apps/waker` package, the platform
   stack, then the control-plane routes and provisioner wiring.
8. Clients and docs.

Each step must end lint-clean (`bunx biome check <dir>`), typecheck-clean
(`bunx tsc --noEmit` in every package that imports shared) and test-green
(`bun test` in `packages/shared`, `apps/agent`, `apps/server`,
`packages/infra` and `apps/web`).
