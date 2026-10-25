# v7: Product polish, test depth and platform trust

v7 starts from `main` at 3dd5ca6 (v1 through v6 merged). GitHub Actions
is blocked by the account's billing problem, so **all verification in
this round is local**. The round is one parallel pass by six lanes. The
shared contract has already landed in `packages/shared`; everything in it
is additive or optional. This document records:

- the items chosen and why;
- what is deferred and why;
- the exact task list for each lane;
- the interfaces between lanes, the new env vars and the tests expected.

**Rules for every lane:**
- Run no git commands that change state. The orchestrator commits.
- Edit only the files your lane owns (section 4, including the v7
  exceptions). If you need a change in another lane's file, write it in
  your hand-off notes. Do not make it.
- A PostToolUse hook runs `ultracite fix` after each Write/Edit. Keep
  `bunx ultracite check`, the typecheck of every package and every unit
  suite green (server with `REQUIRE_MONGO=1`).
- Do not change the v7 contract. If it is wrong, say so in your notes and
  work around it locally.
- No new fixed sleeps in tests. Poll with a deadline or use fake timers.

## 1. Chosen items

16 items in three groups.

### 1.1 Product features (user-visible)

| # | Item | Why now | Lanes |
|---|---|---|---|
| 1 | **P1** Crash incidents: signature detection, crash banner, "Explain with assistant" | Crashes are the main reason players open a ticket. All the pieces exist (agent `crashed` state, `server.crashed` notifications, console ring, AI). Signature matching works without an AI key. | shared (done), agent, server, web, clients-docs, e2e-ci |
| 2 | **P2** Schedule task templates (restart with warnings, nightly backup, sleep overnight, save world, weekly backup + restart) | Schedules are powerful but few users assemble steps. Makes scale-to-zero (hibernate/wake steps) one click. Client-only over the existing contract. | shared (done), web, clients-docs |
| 3 | **P5** Console search, level filter and log download | Every competitor has it; debugging a modded server without it is painful. Web only (plus a tiny native filter). | web, clients-docs |
| 4 | **P6** Backups in the native app (V4-D2) | The phone is where owners hear something broke. All routes exist; client only. | clients-docs |
| 5 | **P7** File search in the file manager (name and content) | Modded servers have thousands of configs. Also gives the assistant a precise `searchFiles` tool. Gives the agent lane real product work. | shared (done), agent, server, web |

### 1.2 Quality and tests

| # | Item | Why now | Lanes |
|---|---|---|---|
| 6 | **H11-authz-matrix** Registry-driven authorization matrix for every `/api/servers/{id}` route | `API_ROUTES` declares `auth`/`access` for 79 server routes but enforcement is hand-written. Drift ships straight into OpenAPI and docs. It also pins the v7 routes the moment they mount. | server |
| 7 | **M12-money-scheduler** Cover `reportUsageMinimums`, scheduler steps and the maintenance loop | Money code (`usage-minimum.ts` 66.9%) and unattended cron code (`steps.ts` 58.5%, `maintenance.ts` 54%) are the riskiest coverage gaps. | server |
| 8 | **M14** `scripts/check-env-docs.ts` | Real drift today (3 undocumented, 6 stale names). v6 env vars have settled. | infra, clients-docs, e2e-ci |
| 9 | **M9** Replace remaining fixed sleeps with fake timers / deadlines, plus a sleep-count guard | 36 sleeps left; the agent suite pays 5.1 s for one of them. Without CI, a fast, deterministic local suite matters more. | agent, server, infra, e2e-ci |
| 10 | **M12-coverage-ratchet** Coverage floors with exclusions + `bun run coverage` locally, plus the `TokenBucketLimiter.prune` test | The v6 coverage job cannot run (Actions blocked); a local command with floors and honest exclusions is the useful half. | e2e-ci, server, clients-docs (root script) |
| 11 | **L14** Evict per-server bus caches on hibernate; RingBuffer as a true circular buffer | Memory grows with hibernated servers (up to ~16 MB each); `splice` is O(capacity) per console event. Small and contained. | server |

### 1.3 Platform, security and DX

| # | Item | Why now | Lanes |
|---|---|---|---|
| 12 | **L5a** Deterministic per-VM SSH host keys via cloud-config | v6-plan §2 names L5 first in line. Every SSH from Alchemy runs with `StrictHostKeyChecking=no`; an on-path attacker gets the agent bundle and token. | infra (+ server for outputs) |
| 13 | **L5b** Enforce host-key pinning in Alchemy's SSH (bun patch + upstream PR) | L5a is useless unless the client checks. | infra, server, clients-docs |
| 14 | **L3a** Non-destructive platform secret rotation (`BETTER_AUTH_SECRETS`, versioned SecretBox keyring) | Today nobody can rotate `BETTER_AUTH_SECRET` after a leak without breaking every sealed channel secret and RCON fallback. better-auth 1.7.10 already supports versioned secrets. | server, clients-docs |
| 15 | **L3b** Zero-downtime `WAKER_TOKEN` rotation (`WAKER_TOKEN_PREVIOUS`) + rotation runbook | Rotating today 401s every waker and trips the auth-failure limiter for whole zones. | shared (done), server, infra (waker log), clients-docs |
| 16 | **M17** One-command local dev: `bun run setup`, `bun run dev:stack`, `bun run seed` | With CI blocked, a local stack is the only end-to-end check, and new contributors hand-write `.env` today. The machinery exists in `packages/e2e/src/stack`. | e2e-ci, clients-docs, web |

## 2. Deferred (not in v7)

| Item | Why deferred |
|---|---|
| **M12-route-handler-coverage** (files/players/AI routes) | Server lane capacity. The authz matrix (item 6) already covers the permission choice of every files/players/AI route, which is the highest-risk half. Do the wiring tests (RPC params, activity rows, Content-Disposition, pull URL refinement, AI MockLanguageModel) in v8 on top of `test/helpers/route-fixtures.ts`. |
| **H11-response-contract** + OpenAPI snapshot | L effort. It needs the seeding and `MINIMAL_BODIES` fixtures that item 6 creates (`test/helpers/route-fixtures.ts`). Doing both in one pass in one lane is too much; v8 reuses the fixtures. A snapshot now would also churn when the server lane appends `V7_ROUTES`. |
| **H11-agent-hub-contract** | Medium value, cross-lane (agent process spawned by a server test). Better after M9 removes the slow agent sleeps and M10 testkit exists. |
| **L16** permission risk labels + `players.op` | Changes `PERMISSIONS`/`GRANTABLE_PERMISSIONS` and needs a migration. Land it after the authz matrix exists, so the new permission is covered automatically and the matrix is not written against a moving permission set. First in line for v8. |
| **N-mail-templates** + **N-waitlist-notifier** | Not needed until a region or plan reopens; they ship together (the notifier needs the template system). Server lane capacity went to L3a/L3b. |
| **F1-push-server** / **F1-push-native** | Native half needs EAS projectId, FCM and APNs credentials (ops). Ship both halves together in v8 once the ops prerequisites exist. |
| **P3** clone / server templates | M, five lanes, `CreateServerInput` contract change and a first-boot restore step in the provisioner. Too much provisioner churn alongside L5. |
| **P4** Discord bot | M, new public signed endpoint, new secrets, link model and `actorType`. v8 candidate. |
| **P8** game switcher | M with infra changes; high risk of data loss paths. After P3 (shares the backup-first flow). |
| **P9** latency probe | Low value while only EU is sold. |
| **P10** CS2 match mode | L, CS2 owners only. |
| **M10/M7** testkit + chaos | Low/L. M9 and M12-ratchet give most of the local-test value this round. |

## 3. The v7 contract (landed)

Import through subpaths only (`@alchemy/shared/<module>`).
`packages/shared/src/v7-contract.test.ts` pins all of it (36 tests; the
shared suite is 190 tests in 7 files).

**`crashes.ts`** (new; P1)
- Constants: `CRASH_INCIDENT_TTL_DAYS` 30, `MAX_CRASH_INCIDENTS_PER_SERVER` 20,
  `CRASH_CONSOLE_TAIL_LINES` 200, `CRASH_REPORT_MAX_BYTES` 64 KiB,
  `CRASH_REPORT_MAX_AGE_MS` 5 min, `CRASH_REPORT_DIRS` (`crash-reports`, `.`),
  `CRASH_REPORT_FILE_PATTERN` (`crash-*.txt`, `hs_err_pid*.log`),
  `CRASH_DEDUP_WINDOW_MS` 10 min, `CRASH_BANNER_WINDOW_MS` 6 h.
- `CRASH_ACTIONS` / `CrashActionSchema`: `plan`, `version`, `mods`, `ports`, `files`, `settings`.
- `CRASH_SIGNATURES` (9, most specific first): `out-of-memory`,
  `java-version`, `missing-mod-dependency`, `mod-load-failure`,
  `port-in-use`, `world-corrupted`, `eula-not-accepted`, `disk-full`,
  `steam-validation`. Each has a real-log fixture in the contract test;
  ids are never reused or renamed.
- `matchCrashSignatures(lines, gameId?)` (ANSI stripped, ordered),
  `crashReportPathFromLines(lines)` (older agents),
  `crashSignatureMatches(ids)`, `crashCauseSuffix(ids)` (notification
  text), `explainCrashPrompt(incidentId)` (assistant prefill),
  `getCrashSignature(id)`.
- `CrashReportSchema { path, excerpt, truncated }` (agent → control),
  `CrashIncidentDtoSchema { id, serverId, at, lastAt, occurrences, state, signatures: CrashSignatureMatchDto[], consoleTail, crashReport, crashReportPath }`,
  `CrashIncidentsResponseSchema { incidents }`,
  `CrashSummaryDtoSchema { id, at, lastAt, state, titles, action? }`.

**`file-search.ts`** (new; P7)
- `FsSearchParamsSchema { root="/", name?, content?, caseSensitive=false, includeSkipped=false, maxResults=200 (≤500), maxFileBytes=1 MiB (≤5 MiB) }`, refined to need `name` or `content`.
- `FsSearchResultSchema { matches: {path, size, line?, preview?}[], truncated, scanned }`.
- `FileSearchQuerySchema` (HTTP: `root`, `name`, `content`, `caseSensitive=true|false`, `limit`).
- Limits: `FILE_SEARCH_MAX_ENTRIES` 20 000, `FILE_SEARCH_TIME_BUDGET_MS` 5 s,
  `FILE_SEARCH_RPC_TIMEOUT_MS` 20 s, `FILE_SEARCH_MAX_MATCHES_PER_FILE` 5,
  `FILE_SEARCH_PREVIEW_MAX_CHARS` 200, `FILE_SEARCH_BINARY_SNIFF_BYTES` 8 KiB,
  `FILE_SEARCH_SKIP_DIRS`, `FILE_SEARCH_SKIP_EXTENSIONS`.
- Helpers shared by agent and web: `fileNameMatcher(pattern)` (substring,
  or anchored glob with `*`/`?`; case-insensitive), `isContentSearchSkipped(name)`,
  `searchPreview(line, needle, caseSensitive?)`.

**`schedule-templates.ts`** (new; P2)
- `SCHEDULE_TEMPLATES` / `SCHEDULE_TEMPLATE_IDS`: `daily-restart-warnings`,
  `nightly-backup`, `sleep-overnight` (two schedules; hidden for trials),
  `save-world` (Minecraft Java), `weekly-backup-restart`.
- `ScheduleTemplateContext { gameId, timezone, trial, offsiteBackups, backupSlots }`;
  each template's `schedules(ctx)` returns `ScheduleDraft[]` that parse as
  `CreateScheduleInput`.
- `scheduleTemplatesFor(ctx)`, `scheduleTemplatePermissions(template, ctx)`,
  `broadcastCommand(gameId, message)`, `saveWorldCommand(gameId)`.

**`protocol.ts`**
- `AGENT_FEATURES` += `"crash-report"`, `"fs-search"`.
- RPC `fs.search` (params/result above), gated by `fs-search` in
  `RPC_METHOD_FEATURES` (so it is optional in the agent's `RpcHandlers`).
- `state` event: optional `crashReport: CrashReport` (only on the
  transition to `crashed`, agents with `crash-report`).

**`api.ts`**
- `GameServerDto.lastCrash?: CrashSummaryDto | null` (only for callers with `console.read`).
- `GameServerStackEnvSchema.GS_HOST_KEYS?: "0" | "1"` (L5).
- A v7 section in the route header.

**`openapi.ts`**
- `since` accepts `"v7"`.
- `V7_ROUTES`: `GET /api/servers/{id}/crashes` [console.read] and
  `GET /api/servers/{id}/files/search` [files.read]. **Not** in
  `API_ROUTES` yet; the server lane appends them when it mounts them.

**`permissions.ts`**: `AI_TOOL_PERMISSIONS` += `readCrashIncident`
(console.read), `searchFiles` (files.read). (Consumer fix:
`apps/server/test/permissions.test.ts` expectations.)

**`fleet.ts`** (L5): `INFRA_HOST_KEYS_ENV`, `HOST_KEY_FINGERPRINT_OUTPUT`
(`"hostKeyFingerprint"`), `HOST_KEY_PUBLIC_OUTPUT` (`"hostKeyPublic"`),
`HostKeyFingerprintSchema` (`SHA256:` + 43 base64 chars),
`HOST_KEY_MISMATCH_CODE` (`"host_key_mismatch"`),
`FleetAgentDto.hostKeyFingerprint?` (nullable).

**`waker.ts`** (L3b): `WAKER_TOKEN_STALE_HEADER` (`x-waker-token-stale`),
`WAKER_TOKEN_PREVIOUS_ENV`.

**`observability.ts`** (L3b): metric `alchemy_waker_auth_previous_total{location}` (counter).

**Regenerated:** `apps/fumadocs/content/docs/api/reference/{account,billing,operator,power,servers}.mdx`
(component schemas picked up `lastCrash` and `hostKeyFingerprint`).

## 4. Lane task lists

File ownership is the v6 one:
- **agent**: `apps/agent` except `src/service.ts`.
- **infra**: `packages/infra`, `apps/waker`, `apps/agent/src/service.ts`, `alchemy.run.ts`, `scripts/**`, `.github/workflows/platform*.yml`, `image-digests.yml`, `docs.yml`.
- **server**: `apps/server`, `packages/db`, `packages/auth`.
- **web**: `apps/web`, `packages/ui`.
- **clients-docs**: `apps/native`, `apps/extension`, `apps/fumadocs` (not the generated reference), `ARCHITECTURE.md`, `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, and the **root `package.json` `scripts`** block.
- **e2e-ci**: `packages/e2e`, `.github/workflows/ci.yml`, `e2e.yml`, `.github/dependabot.yml`, `.github/ISSUE_TEMPLATE/**`, `.github/pull_request_template.md`, `docs/testing.md`.

**v7 exceptions** (to avoid cross-lane edits):
- infra also owns `patches/**` and the `patchedDependencies` key of the root `package.json` (L5b). clients-docs owns only the `scripts` key; the orchestrator merges the two.
- The server lane may append `...V7_ROUTES` to `API_ROUTES` in `packages/shared/src/openapi.ts` (one line) and run `bun scripts/generate-api-reference.ts`.
- web owns the new `apps/web/.env.example` (M17).
- All M17 code lives under `packages/e2e/src/dev/` (e2e-ci); the root scripts only call it.

### 4.1 Agent (`apps/agent`, not `src/service.ts`)

1. **P1 crash report** (feature `crash-report`).
   - On the transition to `crashed` (and on giving up with a crash loop),
     look for the newest file in `CRASH_REPORT_DIRS` matching
     `CRASH_REPORT_FILE_PATTERN` with an mtime within
     `CRASH_REPORT_MAX_AGE_MS` before now. Read at most
     `CRASH_REPORT_MAX_BYTES` from the head **as the game uid** (the
     owned-reads helper), never following symlinks out of the data dir.
   - Attach it to the `state` event as `crashReport { path (relative to the data dir), excerpt, truncated }`.
     No file: send the event without it. Read errors never delay or drop
     the state event (bounded by a 2 s timeout).
   - Add `"crash-report"` to `ADVERTISED_FEATURES`.
   - Tests: newest file wins; old file ignored; 64 KiB cap with
     `truncated`; symlink out of the data root refused; no file → no field;
     process runtime.
2. **P7 `fs.search`** (feature `fs-search`), in `src/fs.ts` or a new `src/search.ts`.
   - Validate `root` with the same path rules as `fs.list`. Walk
     breadth-first as the game uid, `lstat` only (never follow symlinks),
     skipping `FILE_SEARCH_SKIP_DIRS` unless `includeSkipped`.
   - Name filter: `fileNameMatcher(name)` on the base name. Content:
     skip files over `maxFileBytes`, `isContentSearchSkipped(name)`, and
     files with a NUL in the first `FILE_SEARCH_BINARY_SNIFF_BYTES`.
     Stream line by line; literal match (case-insensitive unless
     `caseSensitive`); up to `FILE_SEARCH_MAX_MATCHES_PER_FILE` matches per
     file with `line` and `searchPreview(...)`. With both `name` and
     `content`, a file must match both.
   - Stop at `maxResults`, `FILE_SEARCH_MAX_ENTRIES` entries or
     `FILE_SEARCH_TIME_BUDGET_MS` with `truncated: true`; report `scanned`.
   - Read-only, so it is allowed while `shuttingDown`.
   - Add `"fs-search"` to `ADVERTISED_FEATURES`.
   - Tests: glob vs substring; content line numbers; binary skip; skip
     dirs; symlink escape (a symlink to `/etc` is neither followed nor
     reported as a content match); budget truncation with a tiny injected
     budget; result parses with `RpcMethods["fs.search"].result`.
3. **M9 (agent part).**
   - `test/integration.test.ts` (about :340): stop sleeping 5.1 s past
     the players cache. Pass a small `cacheMs` through the agent config or
     env for the test, or poll `players.list` with a deadline.
   - `test/integration.test.ts` (about :567, 200 ms) and
     `test/tunnel-requests.test.ts` (about :288, 250 ms health debounce):
     use `jest.useFakeTimers()` + `advanceTimersByTime` (Bun 1.4.2 mocks
     setTimeout/setInterval/Date.now; there is no async variant, so
     `await Promise.resolve()` after advancing), or deadline polling.
   - Migrate the duplicated `waitFor`s in `test/v5-agent.test.ts:59` and
     `test/v6-agent.test.ts:441` to one local helper.
   - **Export `AGENT_ENV_KEYS`** (every env var `loadConfig`/`parseAgentConfig`
     reads, as a `readonly string[]`) from `src/config.ts` for M14.
   - Done when the agent suite is at least 5 s faster and the sleep count
     in `apps/agent/test` dropped.
4. Keep all 217 agent tests green (also as root with `REQUIRE_ROOT_TESTS=1` if you can).

### 4.2 Infra (`packages/infra`, `apps/waker`, `apps/agent/src/service.ts`, `alchemy.run.ts`, `scripts/**`, platform workflows, `patches/**`, root `patchedDependencies`)

1. **L5a host keys** (`packages/infra/src/host-keys.ts`, `cloud-init.ts`, stacks).
   - `hostKeyFromSeed(seedHex, comment) => { privateOpenSsh, publicLine, fingerprint }`:
     ed25519 from a 32-byte seed with `node:crypto`, OpenSSH
     `openssh-key-v1` private encoding (copy Alchemy's
     `encodeOpenSshEd25519` from `Server.ts`, about 40 lines, with
     attribution), `ssh-ed25519 <b64> <comment>` public line, and the
     fingerprint `SHA256:<b64 no padding>` (must satisfy
     `HostKeyFingerprintSchema`, same format as `apps/agent/src/sftp/hostkey.ts`).
   - Seed: `Random("HostKeySeed", { bytes: 32 })` per stack, persisted in
     state and Redacted; stable across deploys so userData stays
     deterministic.
   - When enabled (`INFRA_HOST_KEYS=1` for wakers/platform/docs;
     `GS_HOST_KEYS=1` for game stacks, set by the provisioner), wrap the
     game, waker and control-plane `#!/bin/bash` documents in a
     `#cloud-config` with `ssh_deletekeys: true`, `ssh_genkeytypes: []`,
     `ssh_keys: { ed25519_private, ed25519_public }`, `write_files` of the
     old script at `/var/lib/alchemy/boot.sh` (0700) and
     `runcmd: [[/bin/bash, /var/lib/alchemy/boot.sh]]`. Disabled = today's
     bytes exactly (no replace for anyone who does not opt in).
   - Keep the 32 KiB check. Unit test: the largest game × plan combination
     with host keys still fits.
   - Outputs `hostKeyFingerprint` and `hostKeyPublic`
     (`HOST_KEY_FINGERPRINT_OUTPUT`, `HOST_KEY_PUBLIC_OUTPUT`) from
     `game-server.ts`, `wakers.ts` and `platform.ts` (null when disabled).
   - Verify on one real boot (or document as a launch-runbook step) that
     `runcmd` runs after Alchemy's part-001 bootstrap.
   - Tests: key encoding round-trip (`ssh-keygen -y -f` when available,
     else `crypto.createPrivateKey`); fingerprint format; cloud-config
     shape snapshot; size budget; M11 boot-contract updated for both modes.
2. **L5b pinning** (`bun patch alchemy@2.0.0-beta.83` → `patches/alchemy@2.0.0-beta.83.patch`, root `patchedDependencies`).
   - `Ssh.ts`: `SshOptions.hostPublicKey?: string`. When set, write
     `<dir>/known_hosts` with `alchemy-target <publicLine>` and use
     `-o StrictHostKeyChecking=yes -o UserKnownHostsFile=<file> -o HostKeyAlias=alchemy-target`.
     On ssh exit 255 with "Host key verification failed", throw an error
     whose message starts with `host_key_mismatch:` (`HOST_KEY_MISMATCH_CODE`)
     and includes the raw ssh line.
   - `Service.ts`: `ServiceProps.hostPublicKey?: string | Output<string>`
     threaded into `openSession` → `sshClientForServer`; not in
     `stables`; a change never forces a replace. Same option on the
     `hosted.ts` callers.
   - Pass `hostPublicKey` from `game-server.ts` (AgentDeployment),
     `wakers.ts`, `platform-supervisor.ts` and `docs-site.ts` when enabled.
   - The patch is pinned to the exact version: a version bump without a
     regenerated patch must fail `bun install` loudly. Draft the upstream
     PR text (same API) in your hand-off; the orchestrator opens it.
   - Tests: patched `sshArgs` snapshot; an ssh2 server (pattern of
     `apps/agent/test/sftp.test.ts`) with key A: patched `openSshClient`
     with pin B fails with the mismatch error, with pin A succeeds.
3. **M14 env drift check** (`scripts/check-env-docs.ts` + `.test.ts`).
   - Sources: `^NAME=` keys and `@optional`/`@public` decorators of
     `apps/{server,web,native,fumadocs}/.env.schema` and
     `packages/db/.env.schema`; `LOG_DRAIN_ENV`, `LOG_DRAIN_REQUIRED_ENV`,
     `LOG_DRAIN_OPTIONAL_ENV`, `METRICS_TOKEN_ENV`, `WAKER_TOKEN_PREVIOUS_ENV`,
     `INFRA_HOST_KEYS_ENV` from `@alchemy/shared`; `AGENT_ENV_KEYS` (agent
     lane) and a new exported `WAKER_ENV_KEYS` from `apps/waker`'s config;
     the infra stacks' `process.env` reads (a small exported list in
     `packages/infra/src/env-keys.ts`).
   - Docs: backticked names in table rows of
     `apps/fumadocs/content/docs/self-hosting/{configuration,observability,platform-stack}.mdx`.
   - Rules: every schema key is documented; every documented key is in a
     schema or a known list; prefixes `PLATFORM_API_ENV_*`, `WAKER_HEALTH_*`
     match as prefixes. `IGNORED` allowlist with a reason per entry
     (`MINIO_*`, `WXT_*`, `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`,
     `ALCHEMY_PROFILE`, `HCLOUD_ENDPOINT` if they stay documented as
     external tool vars, game-container vars `MOTD`, `TYPE`, `SRCDS_*`).
   - Exit 1 with the missing and stale names. Run under `bun test ./scripts`.
   - The current gaps (`HETZNER_RATE_LIMIT_RESERVE`, `LOCAL_DATA_ROOT`,
     `PROVISIONER_MAX_CONCURRENT_JOBS`, plus every v7 var) are fixed by
     clients-docs; the test must pass once both lanes merge. Until then,
     run it and paste the output in your hand-off.
4. **M9 (infra part) + guard.**
   - `apps/waker/test/sockets.test.ts` (about :244, :259, :376): inject `now`
     into the waker's per-IP limiter (as `lib/rate-limit.ts` does) and
     assert burst and refill deterministically; remove the sleeps.
   - The one sleep in `packages/infra` tests: remove or convert.
   - `scripts/test-sleep-budget.ts` + `.test.ts` + `scripts/test-sleep-budget.json`:
     count `Bun.sleep(` and `sleep(` in `apps/*/test/**` and
     `packages/*/{src,test}/**/*.test.ts`; fail when the total exceeds the
     committed budget. Commit the count measured at the start of your
     work; the orchestrator lowers it after merge.
5. **L3b (waker part).** When a response carries `WAKER_TOKEN_STALE_HEADER`,
   log one warning per process ("control plane is rotating WAKER_TOKEN;
   redeploy the platform stack"). No other waker change. Confirm in the
   hand-off that `packages/infra/src/wakers.ts` redeploys derived tokens
   through Service env without replacing the VM.
6. Keep the infra (209) and waker (56) suites green.

### 4.3 Server (`apps/server`, `packages/db`, `packages/auth`)

1. **Mount `V7_ROUTES`** and append them to `API_ROUTES`; run
   `bun scripts/generate-api-reference.ts`; update the exact-route test in
   `test/v4-mongo.test.ts` if needed.
2. **H11 authz matrix** (`test/authz-matrix.test.ts`, fixtures in
   `test/helpers/route-fixtures.ts` so v8's response-contract test reuses them).
   - Seed one owner, one server and actors: owner session; member holding
     exactly the route's `access` (plus implied); member holding
     `GRANTABLE_PERMISSIONS` minus the required one(s); stranger; anonymous;
     owner API key scoped to the server; API key scoped to another server.
   - For each `API_ROUTES` entry under `/api/servers/{id}` with
     responseKind json/stream/file/multipart/undefined (skip websocket),
     build the URL with `toHonoPath`, a seeded id and a minimal body from
     `MINIMAL_BODIES: Record<"METHOD path", unknown>`. A test asserts every
     POST/PUT/PATCH route has an entry.
   - Expect: anonymous 401; stranger 404; member lacking the permission
     403 `forbidden`; `session`/`operator` routes with an API key 403
     `session_required` (`route-registry.requiresSession`); a key scoped to
     another server 404 (or 403, pick one and assert it); permission holder
     anything except 401/403/404 (409/503 for an offline agent is fine; the
     FakeAgent answers RPCs). `owner`/`member` access rows included.
   - `EXCEPTIONS` map with a reason each (e.g. `PATCH /api/servers/{id}`
     checks access per field); a test fails when an exception names a
     route that no longer exists.
   - Done when green under `REQUIRE_MONGO=1`, and a deliberate mismatch
     (registry `files.write` on a route that calls `serverFor(c, "files.read")`)
     fails it. Note the check in the hand-off.
3. **M12 money + scheduler coverage.**
   - `test/usage-minimum.test.ts` (mongo): `reportUsageMinimums` with an
     injected fake `polar.events.ingest`: externalId
     `minimum:<userId>:<month>`, metadata cents, rows marked reported with
     `lastError` null; on failure `attempts`+1, `nextAttemptAt = now + min(BACKOFF_BASE_MS*2^attempts, BACKOFF_MAX_MS)`,
     `lastError` ≤ 500 chars, future `nextAttemptAt` not picked up;
     `settleAndReportMinimums` is a no-op before `SETTLE_AFTER_MONTH_END_MS`.
     Fixed `now` only.
   - `test/scheduler-steps.test.ts`: `runSteps` with a `StepDeps` fake and
     tiny `StepTimings`: backup wait + rotate, backup timeout, copyOffsite
     success/failure, hibernate/wake enqueue + wait, `waitForAgent`
     timeout, AbortSignal mid-wait; assert `RunOutcome` and the log text.
   - `services/maintenance.ts`: one chore throwing does not stop the
     others; `lastTickAt` set; `running` prevents overlap.
   - Done: `usage-minimum.ts` ≥ 90% and `steps.ts` ≥ 85% lines locally.
4. **M12-ratchet (server part).** `test/rate-limit.test.ts`:
   `TokenBucketLimiter.prune` with an injected `now`, filled to `MAX_KEYS`:
   refilled buckets go first; record (and assert) today's clear-all
   behaviour. Check whether `clientIp` normalises IPv6 to /64 for
   `routes/public.ts`; if not, say so in the hand-off (follow-up item).
5. **L14 bus eviction + RingBuffer.**
   - `realtime/ring-buffer.ts`: fixed array + head/size; `push` O(lines);
     `tail(n)` oldest-first; `replace(lines)` keeps the last `capacity`;
     byte cap `CONSOLE_SCROLLBACK_MAX_BYTES = 1 MiB` (server constant)
     evicting oldest lines. Same public API.
   - `bus.evict(serverId)`: clear stats/players/disks; drop the console
     tail too unless it has subscribers. Call it where a hibernate job
     succeeds (next to the destroy branch in `provisioner/worker.ts`). Idle
     sweep from the maintenance tick: drop caches of servers with no
     subscribers and no append for 30 min.
   - Tests: property test against a naive reference (random push,
     replace, tail); byte cap; evict keeps subscribers working; after a
     hibernate job `consoleSize` is 0 and `getStats` is null.
     `ring-buffer.ts` at 100%.
6. **P1 crash incidents.**
   - `packages/db`: `CrashIncident` model `{ serverId, at, lastAt, occurrences, state, signatureIds, consoleTail, crashReport, crashReportPath }`,
     TTL index on `at` (`CRASH_INCIDENT_TTL_DAYS`), index `{ serverId, at: -1 }`;
     keep at most `MAX_CRASH_INCIDENTS_PER_SERVER` per server.
   - `tunnel/agent-hooks.ts` on `crashed` / crash loop: tail of the console
     ring (`CRASH_CONSOLE_TAIL_LINES`, redacted with `redactSecrets` from
     `routes/ai.ts`, moved to a lib module if needed), plus the excerpt
     (also redacted); `matchCrashSignatures([...tail, ...excerptLines], gameId)`;
     `crashReportPathFromLines` for older agents. Fold into the previous
     incident when it is within `CRASH_DEDUP_WINDOW_MS` and has the same
     signature set (`occurrences`+1, `lastAt`, state upgraded to
     `crash_loop`).
   - Append `crashCauseSuffix(ids)` to the `server.crashed` /
     `server.crash_loop` notification message and put `signatures` in
     `payload.data`.
   - `GameServerDto.lastCrash` (only with `console.read`; `CrashSummaryDto`).
   - `GET /api/servers/:id/crashes` [console.read] → `CrashIncidentsResponse`.
   - AI: `readCrashIncident({ id })` tool [console.read] returning the
     incident; a system-prompt line pointing to it when `lastCrash` is
     recent.
   - Account export includes incidents? No (server data, not personal);
     account deletion deletes them with the server.
   - Tests: incident stored, deduplicated within a crash loop, redacted
     (an RCON password in the tail is `[redacted]`), notification text,
     `lastCrash` hidden from a member without `console.read`, route 200 and
     the matrix row.
7. **P7 file search.** `GET /api/servers/:id/files/search` [files.read]:
   parse `FileSearchQuerySchema`, require `hasAgentFeature(features, "fs-search")`
   (409 `agent_outdated`), call `fs.search` with
   `RPC_TIMEOUTS["fs.search"] = FILE_SEARCH_RPC_TIMEOUT_MS`, charge the
   `files` limiter. AI tool `searchFiles` [files.read]. Tests with the
   FakeAgent (params forwarded, outdated agent 409, member without
   `files.read` 403).
8. **L3a platform secret rotation.**
   - `.env.schema`/`env.ts`: `BETTER_AUTH_SECRETS` (sensitive, optional),
     `RUNTIME_SECRET_VERSION` (optional). `config.ts`:
     `platformSecrets: {version, value}[]`, first = current; unset falls
     back to `[{version: 0, value: BETTER_AUTH_SECRET}]`.
   - `packages/auth`: pass `secrets` when more than one is configured,
     keeping `secret` as the legacy fallback.
   - `lib/secret-box.ts`: format `v2.<keyVersion>.<iv>.<tag>.<ct>`; seal
     with keyring[0]; `open()` tries the named version, v1 payloads try
     every key; `needsReseal(sealed)`. The notifier re-seals lazily after a
     successful delivery.
   - Runtime-config generated fallbacks (RCON etc.) derive from the
     **oldest** configured secret (or `RUNTIME_SECRET_VERSION`) so they do
     not change on rotation.
   - `scripts/rotate-platform-secret.ts` belongs to infra's `scripts/**`;
     **this round put it in `apps/server/src/cli/rotate-platform-secret.ts`**
     (server-owned) with `--dry-run` (count channels per key version) and
     `--reseal`, printing the next env value.
   - Answer the open question in the hand-off: does better-auth 1.7.10
     verify session cookies against previous secrets or only decrypt? If
     only decrypt, rotation logs everyone out; clients-docs puts it in the
     runbook.
   - Tests: v1→v2 compatibility, wrong key → null, reseal idempotent,
     auth config with two secrets, fallbacks stable across a rotation.
9. **L3b waker token rotation.** `.env.schema`/`env.ts`: `WAKER_TOKEN_PREVIOUS`
   (sensitive, optional); `config.wakerTokenPrevious`. `routes/waker.ts`:
   accept `wakerNodeToken(current, …)` or `wakerNodeToken(previous, …)`
   (both timing-safe); on a previous match set
   `WAKER_TOKEN_STALE_HEADER: 1` and increment
   `alchemy_waker_auth_previous_total{location}`; never count it as an
   auth failure. Tests: current ok, previous ok + header + metric, third
   token 401, previous success never touches `limits.authFailures`.
10. **L5 (server part).**
    - `provisioner/drivers/alchemy.ts`: add `hostKeyFingerprint` to
      `OUTPUT_KEYS` (the value pattern must accept `+`, `/` and `:`;
      validate with `HostKeyFingerprintSchema`); store it on `GameServer`
      (`packages/db`) and expose it in `FleetAgentDto.hostKeyFingerprint`.
    - Pass `GS_HOST_KEYS=1` to game stacks when the control plane has
      `INFRA_HOST_KEYS=1` (new optional env in `.env.schema`).
    - `isSshNotReady` must **not** match a host-key mismatch (exclusion for
      `host_key_mismatch` / "Host key verification failed"). Fail the job
      without retry, errorClass `internal`, log code
      `HOST_KEY_MISMATCH_CODE`, and send an ops alert through the
      watchdog's sender (ADMIN_EMAILS + `OPS_ALERT_WEBHOOK_URL`).
    - Tests: output parsing, the exclusion, the failed job and the alert.
11. **M9 (server part).** `test/v3-unit.test.ts` (about :142) JobLog test
    with fake timers; convert the bare sleeps in `test/v4-features.test.ts:100`,
    `test/rpc.test.ts:281`, `test/v3-mongo.test.ts:1107` to `waitFor`.
12. Keep the full server suite (398 tests) green with `REQUIRE_MONGO=1`.

### 4.4 Web (`apps/web`, `packages/ui`)

1. **P1 crash banner and list.**
   - Console/overview tab banner from `server.lastCrash` when the power
     state is `crashed` or `lastCrash.lastAt` is within
     `CRASH_BANNER_WINDOW_MS`: "Crashed 2 min ago: Out of memory" with the
     action button for `lastCrash.action` (plan → change-plan dialog,
     version → version switcher, mods → Mods tab, ports → Settings > ports,
     files → file manager / worlds, settings → Settings). Dismiss per
     incident id (localStorage, try/catch). Unknown cause: "Crashed …
     View details".
   - Crashes list on the Activity tab from `GET /api/servers/:id/crashes`
     (signatures with advice, occurrences, console tail in a collapsible
     monospace block, crash report excerpt).
   - "Explain with assistant": opens the assistant tab prefilled with
     `explainCrashPrompt(id)`; hidden when the AI is not configured.
2. **P2 schedule templates.** "Start from a template" in the schedules tab
   empty state and the New schedule dialog: list
   `scheduleTemplatesFor(ctx)` (ctx from the server, plan and catalog; the
   browser time zone), disable entries whose
   `scheduleTemplatePermissions` the caller lacks (with a reason), and
   prefill `schedule-editor` + `steps-builder`. Multi-schedule templates
   (sleep overnight) save both after one review. Switch `quickCommands`
   in `lib/panel/game-helpers.ts` to `broadcastCommand`/`saveWorldCommand`
   so both stay identical.
3. **P5 console search, filter, download.**
   - Add `@xterm/addon-search` pinned to the exact version matching
     xterm 6's peer range. Ctrl/Cmd+F opens a labelled search bar
     (next/prev, match count from `onDidChangeResults`, case and regex
     toggles, Escape closes; decorations from theme tokens).
   - Filter select: All / Warnings & errors / Chat / Commands over a
     stripped-ANSI copy of the buffered lines, with top-level per-game
     regexes in `game-helpers.ts`.
   - "Load more history" (once, `GET …/console?lines=5000`).
   - "Download log" saves the buffer as `<slug>-console-<iso>.log`.
   - Minecraft: link "Open logs/latest.log" into the file manager.
4. **P7 file search UI.** Search box in the file-manager toolbar (debounced
   300 ms for names; Enter searches content), results list (path, size,
   line + preview), click opens the file in Monaco at `line`. "Search
   isn't available until the server is updated" on 409 `agent_outdated`;
   "Results truncated" hint.
5. **M17.** Add `apps/web/.env.example` mirroring the required keys of
   `apps/web/.env.schema` with dev values (API `http://localhost:3000`,
   web `http://localhost:3001`).
6. Keep the pure-black X/Vercel look. Keep the web suite (209) green and
   add unit tests: crash banner view model (window, dismissal, action
   mapping), template picker prefill, console filter regexes per game,
   log filename, search-result → editor jump.

### 4.5 Clients + docs (`apps/native`, `apps/extension`, `apps/fumadocs`, root docs, root `package.json` scripts)

1. **P6 native backups.** Backups section on `app/servers/[id].tsx`
   (only with `backups`); `lib/backups.ts` parsing with the shared
   `BackupsResponseSchema` / `BackupRecordDtoSchema` (tolerate the old
   API without location fields). List: name, created, size, location
   badge, schedule tag. Actions: Back up now (name prompt, default
   "Mobile {date}"), Copy offsite (only with
   `CatalogFeatures.offsiteBackups` and a local-only copy), Download
   (open the 302 URL with expo-web-browser/Linking; never fetch into
   memory), Restore (destructive Alert naming the backup; disabled while
   the server changes state), Delete. Map `disk_full` and
   `agent_outdated`. Refresh on the `backupRecord` WS frame, keeping
   unknown-frame tolerance. Tests for parsing and permission gating.
2. **P5 native.** A plain text filter over `console-view.tsx` lines.
3. **P1 native (small).** Show `lastCrash` titles on the server screen
   ("Crashed 2 min ago: Out of memory"), read-only.
4. **Root `package.json` scripts** (exact lines; the code is e2e-ci's):
   - `"setup": "bun packages/e2e/src/dev/setup.ts"`
   - `"dev:stack": "bun packages/e2e/src/dev/stack.ts"`
   - `"seed": "bun packages/e2e/src/dev/seed.ts"`
   - `"coverage": "bun packages/e2e/src/ci/coverage-run.ts"`
5. **Docs (fumadocs).**
   - Panel: crash incidents and "Explain with assistant" (console page);
     schedule templates (schedules page, table generated from
     `SCHEDULE_TEMPLATES` in an mdx component like the plan tables);
     console search/filter/download; file search; native backups.
   - Self-hosting → configuration: fix the M14 gaps
     (`HETZNER_RATE_LIMIT_RESERVE`, `LOCAL_DATA_ROOT`,
     `PROVISIONER_MAX_CONCURRENT_JOBS`), drop or mark stale names per the
     infra checker output, and add `BETTER_AUTH_SECRETS`,
     `RUNTIME_SECRET_VERSION`, `WAKER_TOKEN_PREVIOUS`, `INFRA_HOST_KEYS`.
   - Self-hosting → operations: "Rotating secrets" runbook:
     BETTER_AUTH (L3a, including whether sessions survive), WAKER_TOKEN
     (L3b: set PREVIOUS=old and WAKER_TOKEN=new, restart, deploy the
     platform stack, watch `alchemy_waker_auth_previous_total` reach 0,
     unset PREVIOUS), HCLOUD_TOKEN, POLAR_WEBHOOK_SECRET (short failure
     window, Polar retries), RESEND_API_KEY.
   - `game-server-stack.mdx` + `SECURITY.md`: host-key pinning threat
     model, the `INFRA_HOST_KEYS` rollout (replaces VMs; game VMs on next
     replace/wake, wakers and control plane on an explicit deploy) and the
     mismatch runbook.
   - `local-development.mdx`, `CONTRIBUTING.md`, README "Quick start":
     `bun install && bun run setup && bun run dev:stack && bun run seed`;
     fix the Bun version text (1.4.2).
   - Do not hand-edit `api/reference/*.mdx`.
6. **ARCHITECTURE.md**: a "v7" subsection (crash incidents, file search,
   host-key pinning, secret rotation, bus eviction, local dev stack).
7. Keep native (70), fumadocs (26) and extension suites green.

### 4.6 e2e + CI (`packages/e2e`, `ci.yml`, `e2e.yml`, `docs/testing.md`)

1. **M17 local dev** (`packages/e2e/src/dev/`).
   - `setup.ts`: check Bun equals `packageManager` (1.4.2); copy
     `.env.example` → `.env` where missing (`apps/server`, `apps/web`,
     `apps/native`); fill `BETTER_AUTH_SECRET` and `WAKER_TOKEN` with
     `randomBytes(32).toString("hex")`, never overwriting a set value;
     prefetch mongod with `MongoBinary.getPath()`; run `bun run env:generate`.
   - `stack.ts`: reuse `src/stack/{mongo,mail-sink,processes,net}.ts`
     (export what is needed). Persistent dbPath `.dev/mongo`; fixed ports
     API 3000, web 3001, mail sink 3999; `PROVISIONER_DRIVER=local`,
     billing off, `E2E_MAIL_SINK_URL` set, `E2E_TEST_ROUTES` **off**;
     `next dev` for web; `--with-native` also runs `expo start`; use
     `DEV_MONGO_URL` instead of the binary when set. Add `.dev/` to
     `.gitignore` in your hand-off (root file).
   - `GET /` HTML inbox view in `src/stack/mail-sink.ts` (escaped).
   - `seed.ts`: idempotent, keyed on fixed emails: admin
     `dev@localhost` (in `ADMIN_EMAILS`; password printed once), a member,
     one stopped minecraft-java server owned by the admin with the member
     holding `console.read` + `power`, a waitlist entry, an email
     notification channel. Use the `@alchemy/db` models and
     `auth.api.signUpEmail` (pattern of `src/fixtures.ts`).
   - Optional `docker-compose.dev.yml` (mongo:8): put it at
     `packages/e2e/docker-compose.dev.yml`.
   - Tests: env merge (never overwrite; keys from `.env.schema`), seed
     idempotency against the e2e mongo helper.
2. **M12 coverage ratchet.**
   - `src/ci/coverage-floors.json`: per package `{lines, funcs}` about 1
     point below today (server 82.8/87.1, agent 73.2/82.3 as root,
     shared 94.4/99.0, web 66.6/85.6), plus `exclude` globs with reasons
     (agent: `src/owned.ts`, `src/sftp/helper.ts`, `src/transfer.ts`,
     `src/runtime/procfs.ts`, `src/stats.ts`; server: `src/env.ts`,
     `src/types.ts`, `src/routes/e2e.ts`, `src/drivers/process-output.ts`,
     and `src/lib/rate-limit.ts` for the Bun line-coverage misreport).
   - `coverage-summary.ts`: `checkFloors(summary, floors)` recomputing
     totals without excluded files; warns, exits non-zero only with
     `--enforce`.
   - `src/ci/coverage-run.ts`: runs the four suites with
     `--coverage-reporter=lcov` (server with mongod) and prints the table
     with floors and deltas. Works offline.
3. **M14 CI wiring.** Add a `check-env-docs` step to `ci.yml` next to the
   `generate-api-reference --check` step (`bun scripts/check-env-docs.ts`),
   and a `test-sleep-budget` step (`bun test ./scripts/test-sleep-budget.test.ts`).
4. **v7 e2e specs** (`tests/v7/`, local driver):
   - Crash banner: kill the process runtime's game (local driver seam),
     expect the banner, open the Crashes list.
   - Schedule template: create "Daily restart with warnings"; the list
     shows the next run.
   - Console: Ctrl+F finds a seeded line; download yields a `.log`.
   - File search: a name search finds `server.properties`; a content
     search returns a line and opens the editor.
5. **`docs/testing.md`**: local-only verification while Actions is
   blocked (`bun run coverage`, `bun test ./scripts`, `REQUIRE_MONGO=1`),
   the sleep budget, fake timers in Bun 1.4.2 (no async advance), the
   dev stack vs the e2e stack.

## 5. Interfaces between lanes

| Producer → consumer | Interface |
|---|---|
| agent → server | Feature `crash-report`: `state` event `crashReport` on the crashed transition. Feature `fs-search`: `fs.search` semantics (4.1 item 2). |
| server → web/native | `V7_ROUTES` (crashes, files/search), `GameServerDto.lastCrash`, AI tools `readCrashIncident`/`searchFiles`, 409 `agent_outdated` for search. |
| shared → web | `schedule-templates.ts`, `crashes.ts` helpers (`explainCrashPrompt`, actions), `file-search.ts` (`fileNameMatcher` for client-side highlighting). |
| infra → server | Stack output `hostKeyFingerprint` (and `hostKeyPublic`); the patched Alchemy throws `host_key_mismatch: …`; game stacks read `GS_HOST_KEYS`. |
| server → infra | Provisioner passes `GS_HOST_KEYS=1` when `INFRA_HOST_KEYS=1`. Waker responses may carry `WAKER_TOKEN_STALE_HEADER`. |
| agent, infra (waker), server → infra (M14) | `AGENT_ENV_KEYS` (apps/agent/src/config.ts), `WAKER_ENV_KEYS` (apps/waker), the `.env.schema` files. |
| infra → clients-docs | M14 checker output lists the doc gaps to fix; host-key and waker-rotation runbook facts in the hand-off. |
| server → clients-docs | L3a answer on session-cookie verification; the rotation CLI usage. |
| e2e-ci → clients-docs | Paths of `packages/e2e/src/dev/{setup,stack,seed}.ts` and `src/ci/coverage-run.ts` for the root scripts (fixed above). |
| all → infra (M9 guard) | Sleep counts drop; the orchestrator lowers `scripts/test-sleep-budget.json` after merge. |

## 6. New env vars

| Var | Where | Meaning |
|---|---|---|
| `BETTER_AUTH_SECRETS` | server (sensitive, optional) | Versioned secrets `"2:new,1:old"`; first is current. Unset = `BETTER_AUTH_SECRET` as version 0. |
| `RUNTIME_SECRET_VERSION` | server (optional) | Which secret version derives generated runtime fallbacks (default: the oldest). |
| `WAKER_TOKEN_PREVIOUS` | server (sensitive, optional) | Previous master waker token accepted during a rotation. |
| `INFRA_HOST_KEYS` | packages/infra, server | `1` = inject and pin per-VM SSH host keys (replaces VMs on change). Server passes `GS_HOST_KEYS=1` to game stacks. |
| `GS_HOST_KEYS` | game-server stack (from the provisioner) | Per-stack switch, see above. |
| `DEV_MONGO_URL` | dev stack only | Use an existing mongod (e.g. docker compose) instead of the binary. |

## 7. Test expectations

- **shared:** `bun run test` passes 190 tests in 7 files, including
  `v7-contract.test.ts` (36). `tsc --noEmit` is clean in every package;
  verified after the contract landed, together with the full server suite
  (398 pass with `REQUIRE_MONGO=1`), agent (217), infra (209), waker (56),
  web (209), native (70), fumadocs (26) and the API reference `--check`.
- **agent:** existing tests plus crash-report and fs.search tests; suite
  at least 5 s faster; fewer sleeps.
- **infra:** host-key encoding, cloud-config snapshot and size budget,
  boot contract in both modes, patched sshArgs snapshot and the ssh2 pin
  test, `check-env-docs` and sleep-budget tests, deterministic waker
  limiter tests.
- **server:** full suite with `REQUIRE_MONGO=1`, plus the authz matrix
  (with the deliberate-mismatch check), usage-minimum / scheduler-steps /
  maintenance coverage (`usage-minimum.ts` ≥ 90%, `steps.ts` ≥ 85%), prune,
  ring buffer at 100%, bus eviction, crash incidents, file search route,
  secret keyring, waker previous token, host-key output and mismatch
  handling. `API_ROUTES` includes `V7_ROUTES`; the mount test passes.
- **web:** unit tests for the new view models; `bunx ultracite check` passes.
- **clients-docs:** native backups and crash summary tests; fumadocs build
  and `bun test` green; API reference check clean after the server
  lane's append; `check-env-docs` green after merge.
- **e2e-ci:** dev setup/seed tests; `bun run coverage` works offline and
  prints floors and deltas; v7 Playwright specs pass locally against the
  stack.

**Exit for v7** (all local while Actions is blocked): every lane merged;
`bun run check-types`, `bunx ultracite check`, every unit suite, `bun test
./scripts`, `bun run coverage` and the v7 e2e specs green on one machine;
`bun run setup && bun run dev:stack && bun run seed` works from a clean
clone.

## 8. Ops track (not code)

- Fix GitHub Billing & plans, then dispatch E2E, CI and Platform.
- Open the upstream Alchemy PR for `hostPublicKey` (text from infra's hand-off).
- Roll out `INFRA_HOST_KEYS=1`: platform and wakers with an explicit
  deploy; game VMs pick it up on the next replace or wake.
- Do one practice rotation of `WAKER_TOKEN` and `BETTER_AUTH_SECRET`
  on staging using the new runbook.
