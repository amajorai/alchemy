# v6: Launch hardening round

v6 starts from `main` at ba83455 (v1 through v5 merged, CI green). It is
one parallel pass by six lanes. The only shared change, the contract, has
already landed in `packages/shared`; everything in it is additive or
optional. This document records:

- the items chosen and why;
- what is deferred;
- the exact task list for each lane;
- the interfaces between lanes, the new env vars and the tests expected.

**Rules for every lane:**
- Run no git commands that change state. The orchestrator commits.
- Edit only the files your lane owns (section 4). If you need a change in
  another lane's file, write it in your hand-off notes. Do not make it.
- Keep `bunx ultracite check`, the typecheck of every package and every
  unit suite green.
- Do not change the v6 contract. If it is wrong, say so in your notes and
  work around it locally.

## 1. Chosen items

These are 16 items, grouped as they will be built. The groups are ordered
by launch risk.

| # | Item(s) | Why now | Lanes |
|---|---|---|---|
| 1 | **CI-1** E2E workflow failure (+ **CI-6**) | Run 40174711549 failed after 3 s with no runner: GitHub refused to start it because the account's payment failed or its spending limit was reached. The Playwright suite has never run on GitHub, so it is our biggest blind spot. The fix is ops (billing), plus proof that the workflow is ready once the limit is fixed. | ops, e2e-ci |
| 2 | **CI-2** Node 20 action deprecations + **CI-3** pin `ubuntu-24.04` + Dependabot for actions | Required. Every run warns, and `ubuntu-latest` moves to Ubuntu 26 during this release. | e2e-ci, infra |
| 3 | **LINT-1** `packages/ui` lint debt; remove the biome override | Required. About 25 hidden diagnostics, several of them a11y. | web |
| 4 | **B9** fail-closed CI completion + **CI-5** fumadocs lane + **TEST-4** coverage | `turbo test` and `packages/shared` `test` now exist (contract). The CI lane must use them and stop skipping fumadocs. | e2e-ci |
| 5 | **N-ci-schedules** + **H4** + **CI-4**: scheduled unit-economics and preflight | Today a Hetzner price rise or a sold-out type is caught only at the next deploy. ARCHITECTURE.md also claims a weekly job that does not exist. | infra, clients-docs |
| 6 | **OBS-1** log drain + error tracking | Production logs exist only in the control VM's journal. | server, infra |
| 7 | **OBS-2 + L13 + OBS-3** `/internal/metrics`, wake-to-ready histogram, health watchdog alerts (stale wakers, backlogs, state backup) | A silent waker disables wake-on-connect for a whole zone without anyone noticing. | server, infra |
| 8 | **L12 + M16** public status page `/api/status` + `/status` + links | Customers need somewhere to look when something breaks. It reuses item 7. | server, web, clients-docs |
| 9 | **H1** SNAT game egress to the Floating IP (+ status reporting) | Steam and master servers see the VM address instead of the static IP. The server side was done in v5. | infra, agent |
| 10 | **M2** Floating IP without a network blip | `netplan apply` on boot briefly drops every connection, the agent tunnel included. | infra |
| 11 | **M11** boot contract test (cloud-init × game × plan → agent config) | Catches drift between infra and agent before it bricks a VM. | infra |
| 12 | **M1 + N-contract-pr** `host.prepareShutdown` before deleting the VM | The VM is deleted while ext4 on the Volume is still mounted and the game may still be writing, which risks corrupting worlds. | shared (done), agent, server |
| 13 | **L15** `fs.pull` DNS pinning + self-IP blocklist | A DNS-rebinding TOCTOU lets `fs.pull` reach private or metadata addresses. | agent |
| 14 | **U6** password reset ("Forgot password?") | No user can recover an account today. This is a launch blocker in practice. | server (auth), web, clients-docs |
| 15 | **L8** account security: 2FA (TOTP + backup codes), sessions list, account audit log + CSV, IP/UA on activity | The value is high, and owners of paid servers expect it. | server, web, clients-docs |
| 16 | **F1/V4-D5** Slack notification delivery | The UI already shows Slack as "coming soon". The contract now makes it deliverable. | server, web, clients-docs |

These also ride along because they are tiny and live in files a lane
already touches:
- **OPS-2/M18** `SECURITY.md`, `/.well-known/security.txt`, issue and PR templates
- **DOC-1** ARCHITECTURE.md packages table
- **L-smtp-doc** the Hetzner port 25/465 note
- **N-testing-doc** `docs/testing.md`
- the riskiest fixed-sleep assertions from **TEST-1**

## 2. Deferred (not in v6)

| Item | Why deferred |
|---|---|
| H2 golden snapshot image | L effort. It needs a CustomerBase image builder and retention. Measure the p95 wake from item 7 first, then decide. |
| H11 route contracts / authorization matrix / OpenAPI snapshot | L effort. Do it after v6 adds routes, as a v7 e2e-ci item. |
| M4 waker pps auto-quarantine | Needs a waker protocol change (pps per IP in the poll). Plan it with H2. |
| M5 leftovers (location price multiplier, traffic alert) | Low value while we sell EU only. |
| M6 / volumeDataGb (the other half of N-contract-pr) | L effort. It depends on H2 (a CS2 snapshot). |
| M7 chaos, M8 load, M9 ManualClock, M10 testkit (TEST-1/2/3) | L effort. v6 only fixes the worst sleeps (item 4 and the agent and server lanes). |
| M12 remaining server coverage tests | Item 4 adds coverage reporting first. Use the report to pick targets in v7. |
| M14 / OPS-1 env-docs drift check | v6 adds many env vars. Write the checker after they settle (v7, S). |
| M17 / OPS-3 one-command local dev | It touches the root `package.json`, which no lane owns this round. |
| N-waitlist-notifier / OPS-5 | Not needed until a region or plan reopens. Its double opt-in and unsubscribe need a mail template system (v7). |
| L1 provisioner split / sandboxing, L2 multi-instance, L3 secret rotation, L5 SSH host-key pinning | L effort each. Platform hardening for after launch. L5 is first in line for v7. |
| L4 match mode, L6 latency probe / migration, L7 Discord bot, L9 MariaDB, L10 clone/templates, L11 referrals, L17 game art, L18/V4-D1 game switcher, V4-D2 native backups, V4-D3 bucket in Alchemy | Product features, not launch risk. |
| L14 bus eviction / true ring buffer, L16 permission risk labels | Low value or M effort. Candidates for v7. |
| L-backups, L-strict-schema/OPS-4, L-primary-ip, L-analytics, L-docs-polish, L-lint-hygiene | Backlog "Later". |
| Native push (F1) | It needs Expo push credentials and a token model. Do it after Slack. |

## 3. The v6 contract (landed)

Import through subpaths only (`@alchemy/shared/<module>`).
`packages/shared/src/v6-contract.test.ts` pins all of it (17 tests).

**`protocol.ts`** (M1, H1)
- New feature `"prepare-shutdown"` in `AGENT_FEATURES`.
- RPCs, both gated by the feature in `RPC_METHOD_FEATURES`:
  - `host.prepareShutdown { reason: "hibernate"|"destroy"|"plan_change"|"redeploy", unmount = true }` returns `PrepareShutdownResult { ok, stoppedGame, synced, unmounted, durationMs }`.
  - `host.cancelShutdown {}` returns `{ ok, remounted }`.
- `PREPARE_SHUTDOWN_TIMEOUT_MS` (3 min). It is already in the server's `RPC_TIMEOUTS`.
- `PrepareShutdownReasonSchema`.
- `hello.snat?` and `health.snat?`, both `SnatStatus`.
- Consumer stubs already in place: `apps/agent/src/agent.ts` answers both
  methods with `unsupported` and does not advertise the feature. The agent
  lane replaces the stubs.

**`fleet.ts`** (H1)
- `SnatStatusSchema`: `active` | `missing` | `off` | `unknown`.
- `SNAT_ENV_KEY = "ALCHEMY_SNAT_IPV4"`, `SNAT_CHAIN = "ALCHEMY-SNAT"`,
  `EGRESS_ENV_PATH = "/etc/alchemy/egress.env"`.
- `AgentInfo.snat?` (nullable).

**`notifications.ts`** (F1)
- `DELIVERABLE_NOTIFICATION_KINDS` now includes `slack`.
- `slackMessageFromPayload(payload, { panelUrl? })` returns `{ text, blocks }`.
  It escapes user text with `escapeSlackText`.
- `SLACK_SECTION_MAX_CHARS`.
- Existing tests were updated: shared v3, web helpers, and server
  v3-mongo, which now checks that a non-Slack URL is refused.

**`account-security.ts`** (new; U6, L8)
- Password reset:
  - `PASSWORD_MIN_LENGTH` 8 and `PASSWORD_MAX_LENGTH` 128, with `PasswordSchema`.
  - `PASSWORD_RESET_TOKEN_TTL_SECONDS` 3600.
  - `FORGOT_PASSWORD_PATH = "/forgot-password"`, `PASSWORD_RESET_PATH = "/reset-password"`, `PASSWORD_RESET_INVALID_TOKEN_ERROR`.
  - `ForgotPasswordInputSchema`, `ResetPasswordInputSchema` (with confirm).
- 2FA:
  - `TWO_FACTOR_ISSUER = "Alchemy Game Cloud"`, `TOTP_DIGITS`, `TOTP_PERIOD_SECONDS`, `BACKUP_CODE_COUNT` 10, `TRUSTED_DEVICE_DAYS` 30.
  - `TotpCodeSchema` (removes spaces), `BackupCodeSchema`.
  - `AccountSecurityDtoSchema { twoFactorEnabled, backupCodesRemaining }`, exposed as `AccountDto.security?`.
- Sessions:
  - `SessionClientSchema`, `AccountSessionDtoSchema` (it has no token field).
  - `AccountSessionsResponseSchema`, `RevokeOtherSessionsResponseSchema`.
  - `describeUserAgent(ua)` gives labels like "Chrome on macOS". `sessionClientOf(ua)`.
- Audit:
  - `ACCOUNT_AUDIT_EVENT_TYPES` (`account.*`), `ACTIVITY_IP_RETENTION_DAYS` 90.
  - `AccountAuditQuerySchema { before?, limit 1..500 = 100, format json|csv, serverId? }`.
  - `AccountAuditEntryDtoSchema`, `AccountAuditResponseSchema { entries, nextCursor }`.
  - `AUDIT_CSV_COLUMNS`, `AUDIT_CSV_MAX_ROWS` 10 000.
  - `csvCell` follows RFC 4180 and guards against formula injection; `auditCsv(entries)` uses CRLF.
- The module doc lists the Better Auth endpoints the clients call.

**`api.ts`**
- `ActivityEntryDto.ip?` and `.userAgent?`, both nullable. They are visible
  only to the actor and to the server owner.
- `AccountDto.security?`.
- A v6 section in the route header.

**`observability.ts`** (new; OBS-1/2/3, L12/M16, L13)
- Log drains:
  - `LOG_DRAIN_KINDS` (`otlp`, `axiom`, `sentry`).
  - `LOG_DRAIN_ENV { drain: "LOG_DRAIN", opsAlertWebhook: "OPS_ALERT_WEBHOOK_URL" }`.
  - `LOG_DRAIN_REQUIRED_ENV` and `LOG_DRAIN_OPTIONAL_ENV` (the evlog adapter env names).
  - `parseLogDrains(env)` returns `{ kinds, missing, unknown }`.
- Metrics:
  - `METRICS_PATH = "/internal/metrics"`, `METRICS_TOKEN_ENV = "METRICS_TOKEN"`, `PROMETHEUS_CONTENT_TYPE`.
  - `PLATFORM_METRICS`: 14 metric families with fixed names, types and labels.
  - `WAKE_SOURCES` and `WAKE_TO_READY_BUCKETS_SECONDS`.
  - `renderPrometheus(families)` and a `Histogram` class.
- Watchdog alerts:
  - `PLATFORM_ALERT_KINDS`: `mongo_down`, `not_ready`, `waker_stale`, `provisioner_backlog`, `usage_backlog`, `state_backup_stale`.
  - `PLATFORM_ALERT_THRESHOLDS`: waker 300 s, queue 15 min, usage ≥ 1, state backup 26 h.
  - `PLATFORM_ALERT_CHECK_INTERVAL_MS` 60 s and `PLATFORM_ALERT_REPEAT_MS` 6 h.
  - `PlatformAlertSchema`.
  - `platformAlertsFromHealth(health, { expectedWakerLocations?, now?, thresholds? })` is pure. A draining instance reports nothing.
- Status:
  - `ComponentStatusSchema`.
  - `PLATFORM_COMPONENTS` (`api`, `provisioning`, `wake`).
  - `PlatformStatusDtoSchema { status, components, checkedAt, history? }` and `UptimeDaySchema`.
  - `platformStatusFromHealth(health)` and `worstStatus`.
  - `PLATFORM_STATUS_CACHE_SECONDS` 30 and `STATUS_HISTORY_DAYS` 90.

**`openapi.ts`**
- `since` accepts `"v6"`.
- `V6_ROUTES` lists `GET /api/status`, `GET /api/account/sessions`,
  `DELETE /api/account/sessions/{sessionId}`,
  `POST /api/account/sessions/revoke-others` and `GET /api/account/audit`.
- They are **not** in `API_ROUTES` yet. The server lane appends them when
  it mounts them.

**Repo wiring (B9)**
- `packages/shared/package.json` has `"test": "bun test"`.
- `turbo.json` has a `test` task: uncached, with `REQUIRE_MONGO`,
  `REQUIRE_ROOT_TESTS` and `MONGOMS_*` passed through.

**Regenerated:** `apps/fumadocs/content/docs/api/reference/{account,notifications,operator,servers}.mdx`, from the schema additions.

## 4. Lane task lists

File ownership is the same as in the v6 brief:
- **agent** owns `apps/agent`, except `src/service.ts`.
- **infra** owns `packages/infra`, `apps/waker`, `apps/agent/src/service.ts`, `alchemy.run.ts`, `scripts/**`, `.github/workflows/platform*.yml`, `image-digests.yml` and `docs.yml`.
- **server** owns `apps/server`, `packages/db` and `packages/auth`.
- **web** owns `apps/web`, `packages/ui`, and `biome.json` (only to remove the `packages/ui` override).
- **clients-docs** owns `apps/native`, `apps/extension`, `apps/fumadocs` (except the generated reference), `ARCHITECTURE.md`, `README.md`, `SECURITY.md` and `CONTRIBUTING.md`.
- **e2e-ci** owns `packages/e2e`, `.github/workflows/ci.yml`, `e2e.yml`, the new `.github/dependabot.yml`, `.github/ISSUE_TEMPLATE/**`, `.github/pull_request_template.md` and `docs/testing.md`.

### 4.1 Agent (`apps/agent`, not `src/service.ts`)

1. **M1 prepareShutdown.** Replace the two stubs in `src/agent.ts` and add
   `"prepare-shutdown"` to `ADVERTISED_FEATURES`.
   - `host.prepareShutdown`:
     1. Enter a `shuttingDown` state. From then on, mutating RPCs (power.*,
        fs writes, uploads, backup.*, world.*, config.apply, game.reinstall,
        console.command) answer `busy`. `status.get`, `console.history`,
        `fs.list`, `fs.stat`, `fs.readText`, `fs.readChunk` and `host.*`
        still work.
     2. Suppress crash restarts. Stop the players poll, the du timer, the
        SFTP listener (close sessions), the upload temp sweep and the
        health timer.
     3. If the game is running, stop it gracefully, exactly as
        `power.stop` does (`stoppedGame`).
     4. Run `sync` (`synced`).
     5. With `unmount`, find the mount that holds `dataDir` (findmnt, or
        `/proc/self/mountinfo`). If it is a separate mount (the Hetzner
        Volume), run `umount` on it (`unmounted`). Retry once after 2 s on
        EBUSY. Never `umount -l`.
     6. Report `durationMs`. The call is idempotent.
   - `host.cancelShutdown`: remount (`mount <mountpoint>` from fstab), leave
     the game stopped, leave `shuttingDown` and restart the timers. Return
     `remounted`.
   - The process runtime (dev/e2e) reports `unmounted: false` and still
     stops and syncs.
   - Tests:
     - the state machine (busy while shutting down, cancel restores);
     - idempotence;
     - mount detection with a fake mountinfo;
     - `unmount: false`;
     - the process runtime result.
2. **H1 SNAT status.**
   - Read `SNAT_ENV_KEY` from `EGRESS_ENV_PATH`. Check that the `nat`
     chain `SNAT_CHAIN` exists and that POSTROUTING jumps to it, the same
     way `checkEgress` checks ALCHEMY-EGRESS.
   - Report `snat` in `hello` and in `health` events (on change).
   - Without the env key, report `off`. When the check is impossible,
     report `unknown`.
   - Tests with fake `iptables -S` output.
3. **L15 `fs.pull`** (`src/pull.ts`).
   - Pin the resolved address. Connect to the IP that passed the check, not
     to the hostname: use a custom `lookup` returning the vetted address
     (undici/Bun `fetch` with a `dispatcher`/`connect`, or a `node:https`
     request with `lookup`). Keep SNI and the `Host` header set to the
     hostname.
   - Re-vet and re-pin on every redirect hop.
   - Add a **self blocklist**: the VM's own public IPv4/IPv6
     (`discoverPublicIps`), the Floating IP (`SNAT_ENV_KEY`, when set), and
     `GAME_NETWORK_SUBNET`.
   - Tests:
     - a rebinding resolver (first lookup public, second private) is refused or pinned;
     - a self IP is refused;
     - redirects to a private address are refused.
4. **TEST-1 (agent part).**
   - Replace the fixed-sleep negative checks in `test/v5-agent.test.ts`
     (about :268 and :281) and `test/sftp.test.ts` (about :366 and :376)
     with event- or poll-based waits that have explicit deadlines.
   - Do not add new `Bun.sleep` assertions.
5. Keep all 188 agent tests green.

### 4.2 Infra (`packages/infra`, `apps/waker`, `apps/agent/src/service.ts`, `alchemy.run.ts`, `scripts/**`, `platform*.yml`, `image-digests.yml`, `docs.yml`)

1. **H1 SNAT** (`src/cloud-init.ts`).
   - When the stable IP is on (the Floating IP exists), write
     `ALCHEMY_SNAT_IPV4=<floating ip>` into `/etc/alchemy/egress.env`.
     Import `SNAT_ENV_KEY`, `SNAT_CHAIN` and `EGRESS_ENV_PATH` from
     `@alchemy/shared/fleet`.
   - `alchemy-egress` installs this idempotently:
     `iptables -t nat -N ALCHEMY-SNAT`, then
     `-A ALCHEMY-SNAT -s ${GAME_NETWORK_SUBNET} ! -d ${GAME_NETWORK_SUBNET} -j SNAT --to-source $ALCHEMY_SNAT_IPV4`,
     then `-I POSTROUTING 1 -j ALCHEMY-SNAT`, so the rule sits ahead of
     Docker's MASQUERADE.
   - With the key unset, it removes the chain and the jump.
   - The Floating IP must already be on the interface (item 2).
   - Tests: the rendered script and env with and without a static IP. Add a
     shell-level test with a fake `iptables` in PATH if the existing
     egress tests do that.
2. **M2 netplan without a blip** (`cloud-init.ts` about :133–153).
   1. `ip addr replace ${FLOATING_IPV4}/32 dev $IFACE` first, which takes
      effect immediately.
   2. Write `/etc/netplan/60-alchemy-floating-ip.yaml` with
      `renderer: networkd` so it persists.
   3. Run `netplan generate`, never `netplan apply`, on a booted system.
   - Keep the fallback logging.
   - Test: the rendered script contains `ip addr replace` before
     `netplan generate` and contains no `netplan apply`.
3. **M11 boot contract test** (`packages/infra/test/boot-contract.test.ts`).
   - For every game in `GAME_LIST`, every plan in `PLAN_LIST`, and the
     static-IP on and off cases:
     1. render the game-server cloud-init;
     2. extract the agent env file or unit environment it writes;
     3. feed it to the agent's `parseAgentConfig` (import from
        `apps/agent/src/config.ts`, read-only);
     4. assert that it parses, and that `serverId`, the tunnel URL, the
        data dir and the runtime agree with the stack inputs.
   - Also assert that the SNAT env appears exactly when the static IP is on.
4. **CI-2 / CI-3** in `platform.yml`, `docs.yml` and `image-digests.yml`.
   - Bump to `actions/checkout@v7`, `actions/cache@v6`,
     `actions/setup-node@v7`, `actions/upload-artifact@v7` and
     `peter-evans/create-pull-request@v8`, where each is used.
     `oven-sh/setup-bun@v2` is already Node 24.
   - These majors were verified on 2026-10-25: each `action.yml` declares
     `using: node24`.
   - Replace `runs-on: ubuntu-latest` with `ubuntu-24.04`.
5. **N-ci-schedules / H4 / CI-4**: new `.github/workflows/platform-scheduled.yml`.
   - `schedule`: a daily `hetzner-preflight` (`37 4 * * *`) and a weekly
     live `check-unit-economics` (`41 4 * * 1`), plus `workflow_dispatch`.
   - Uses the `HCLOUD_TOKEN` secret in the `platform` environment. A
     read-only token is recommended; note it in the workflow header.
   - On failure, open or update one issue labelled `ops-alert` per check
     with `gh issue` (`permissions: issues: write`), and close it on the
     next green run.
   - Pin `ubuntu-24.04` and use the new action majors.
6. **OBS env passthrough** (`src/platform.ts`, `platform.yml` secrets and vars).
   - Pass through `LOG_DRAIN`, `OTEL_EXPORTER_OTLP_ENDPOINT`,
     `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`, `AXIOM_TOKEN`,
     `AXIOM_DATASET`, `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE`,
     `METRICS_TOKEN`, `OPS_ALERT_WEBHOOK_URL` and `WAKER_LOCATIONS`.
   - `WAKER_LOCATIONS` is the comma list of deployed waker locations.
     Derive it in `platform.ts` from the wakers you deploy.
   - Caddy must **not** expose `/internal/metrics` publicly unless a bearer
     is present. Either keep the existing internal path handling or add an
     explicit `@metrics` matcher that forwards only with an Authorization
     header. Test the Caddyfile render.
7. Keep the infra (137) and waker suites green.

### 4.3 Server (`apps/server`, `packages/db`, `packages/auth`)

1. **Mount `V6_ROUTES`** and append them to `API_ROUTES` in
   `packages/shared/src/openapi.ts`. This one-line change to shared is
   allowed for the server lane.
   - Run `bun scripts/generate-api-reference.ts`. If it rewrites files,
     list them in the hand-off.
   - Update the exact-route expectations in `test/v4-mongo.test.ts` if any.
2. **U6 password reset** (`packages/auth/src/index.ts`).
   - Configure `emailAndPassword.sendResetPassword`, using the same mailer
     as verification with a "Reset your password" template.
   - Set `resetPasswordTokenExpiresIn: PASSWORD_RESET_TOKEN_TTL_SECONDS`,
     `revokeSessionsOnPasswordReset: true` and
     `minPasswordLength: PASSWORD_MIN_LENGTH`.
   - The request endpoint answers 200 for unknown emails (Better Auth's
     default). Keep it rate limited with the existing database rate limit.
     Add a custom rule of 3 per 15 min per IP for `/request-password-reset`.
   - Write the activity entries `account.password_reset_requested` and
     `account.password_changed` (with IP/UA).
   - Without a mailer outside production, log the URL, the way
     verification does.
3. **L8 2FA** (`packages/auth`).
   - Add the `twoFactor({ issuer: TWO_FACTOR_ISSUER, backupCodeOptions: { amount: BACKUP_CODE_COUNT } })`
     plugin and its schema fields.
   - Map them in the Mongo adapter or migrations as the other plugins do.
   - Trusted device for `TRUSTED_DEVICE_DAYS`.
   - Fill `AccountDto.security` in `GET /api/account`.
   - Activity: `account.two_factor_enabled`, `account.two_factor_disabled`,
     `account.backup_codes_regenerated` and `account.sign_in` (from an auth
     `after` hook on sign-in success, with IP/UA).
   - API keys and bearer tokens are unaffected. Document that API keys
     bypass 2FA by design: they are created inside a 2FA session.
4. **L8 sessions.**
   - `GET /api/account/sessions` lists the user's Better Auth sessions,
     mapped to `AccountSessionDto`. Fill `current` (by the session id of the
     request), `device` and `client` from `describeUserAgent` and
     `sessionClientOf`, and `lastActiveAt` from `updatedAt`. Never return
     the token.
   - `DELETE /api/account/sessions/:sessionId`: answer 404 for a foreign
     id. Revoking the current session signs the caller out.
   - `POST /api/account/sessions/revoke-others`.
   - Each writes an activity entry. All three are session-only and refuse
     API keys with 403 `session_required`.
5. **L8 audit + IP/UA.**
   - `ActivityLog` gets `ip?` and `userAgent?` (`packages/db/src/models/activity-log.model.ts`),
     plus a nullable `serverId` for account events. Update the indexes
     (`{ userId, createdAt }`, `{ serverId, createdAt }`).
   - The shared activity writer takes the client IP from the same
     trusted-proxy logic as the rate limiter, and the UA truncated to 512
     characters.
   - Add a daily sweep that unsets `ip` and `userAgent` older than
     `ACTIVITY_IP_RETENTION_DAYS`. Run it under a `platform_locks` lease.
   - Per-server activity returns `ip` and `userAgent` only to the owner and
     to the actor themselves.
   - `GET /api/account/audit`, by `AccountAuditQuerySchema`:
     - Entries are the caller's own actions, all entries on servers they
       own, and their account events, newest first, paged by `before`.
     - `format=csv` streams `auditCsv` of at most `AUDIT_CSV_MAX_ROWS`,
       with `Content-Disposition: attachment; filename="alchemy-audit-<YYYY-MM-DD>.csv"`.
     - Also add these entries to the GDPR export (`AccountExportDto.activity`
       already has room for them).
6. **F1 Slack delivery** (`src/notifications/deliver.ts` and `render.ts`).
   - POST `slackMessageFromPayload(payload, { panelUrl })` as JSON to the
     stored webhook URL, with `NOTIFICATION_DELIVERY_TIMEOUT_MS`.
   - Only a 200 response counts as success. Treat a 404 `no_service` or a
     410 as permanent: count them toward auto-disable at once.
   - The `/test` route works for Slack.
   - Keep the private-address and redirect guard used for webhooks.
   - Test with a fake fetch.
7. **M1 prepareShutdown** (`src/provisioner/worker.ts`).
   - Before any step that deletes the VM (hibernate, destroy, plan change,
     full redeploy; not a network redeploy), call `host.prepareShutdown`
     with the matching `reason` when the agent is connected and
     `hasAgentFeature(features, "prepare-shutdown")`. Otherwise skip it and
     note that in the job log.
   - Log the result on the job.
   - On RPC error or timeout, log it and continue (best effort).
   - If the job fails **before** the VM is deleted, call
     `host.cancelShutdown` (best effort).
   - Do not leave the server `shuttingDown` across job retries.
   - Tests with the fake agent:
     - call order (prepare before destroy);
     - skipped without the feature;
     - cancel on a failed delete;
     - continue after a timeout.
8. **OBS-1 log drain** (`src/app.ts`, `src/index.ts`, `.env.schema`).
   - Validate with `parseLogDrains(process.env)`. In production, refuse to
     boot when `unknown` or `missing` is non-empty; elsewhere, warn.
   - Wire the evlog adapters `evlog/otlp`, `evlog/axiom` and `evlog/sentry`
     next to the existing fs drain. Sentry gets error-level events only.
   - Add every env var from 4.2 item 6 to `apps/server/.env.schema`
     (optional, sensitive where secret) and to the config.
9. **OBS-2/L13 metrics** (`src/routes/internal-metrics.ts` or similar).
   - Serve `GET METRICS_PATH` only when `METRICS_TOKEN` is set. Otherwise
     404. Use a constant-time bearer compare.
   - Render `renderPrometheus` from:
     - the readiness facts (servers by status, agents, jobs, oldest queued,
       wakers, usage, state backup age);
     - the capacity gauge ratios;
     - open watchdog alerts;
     - in-process counters: HTTP requests by registry route and status
       class (middleware using `route-registry.ts`), finished jobs by kind
       and result, and failed notifications by kind;
     - the `alchemy_wake_to_ready_seconds` histogram, observed when a woken
       server's agent first reports `running` after a wake job. Label the
       `source` by who requested the wake, using `WakeSource`.
   - Counters are per instance. Say so in the HELP text if you add more.
10. **OBS-2/OBS-3 watchdog** (`src/services/platform-watchdog.ts`).
    - Every `PLATFORM_ALERT_CHECK_INTERVAL_MS`, under a `platform_locks`
      lease:
      1. call `readiness()`;
      2. run `platformAlertsFromHealth(health, { expectedWakerLocations: WAKER_LOCATIONS })`;
      3. diff against the open set (persisted in `platform_meta` so restarts
         do not re-alert);
      4. on open, every `PLATFORM_ALERT_REPEAT_MS`, and on resolve, email
         `ADMIN_EMAILS` and POST to `OPS_ALERT_WEBHOOK_URL`. Detect Discord
         or Slack from the URL and reuse the renderers.
    - Remove the plain `log.warn` at `src/index.ts` (about :250) once the
      watchdog covers it.
    - Tests: open, repeat, resolve, and restart without a duplicate alert.
11. **L12 status.**
    - `GET /api/status`, public, cached for `PLATFORM_STATUS_CACHE_SECONDS`,
      is `platformStatusFromHealth(readiness())`.
    - Record one sample per watchdog tick into a capped
      `platform_status_samples` collection with a TTL of
      `STATUS_HISTORY_DAYS` days. Fill `history` as daily `uptimePct`, the
      share of samples whose overall status is `operational`, and `worst`.
    - Catalog `statusPageUrl` keeps its meaning (an external page wins in
      the web app).
12. **TEST-1 (server part).**
    - Replace the assertions that follow a fixed sleep in
      `test/integration.test.ts` (about :362 and :374) and
      `test/rpc.test.ts` (about :260) with `waitFor`-style polling that has
      a deadline.
    - Make `billing.test.ts` use a fixed hour instead of `new Date()`.
13. Keep the full server suite green with `REQUIRE_MONGO=1`.

### 4.4 Web (`apps/web`, `packages/ui`, the biome.json override)

1. **LINT-1.**
   - Fix the real diagnostics in `packages/ui/src` (noLeakedRender,
     useSemanticElements, the a11y rules, noShadow, noJsxPropsBind,
     useExhaustiveDependencies), mainly in `sidebar.tsx`,
     `input-group.tsx`, `message-scroller.tsx`, `breadcrumb.tsx` and
     `dialog.tsx`.
   - Delete the `packages/ui/src/**` override from `biome.json`.
   - Where a rule is wrong for a shadcn primitive (`noBarrelFile` for an
     intentional entry, `noDocumentCookie` for the sidebar state cookie),
     use a per-line `biome-ignore` with a reason. Never use a per-file or
     per-folder override.
   - `bunx ultracite check` must pass with no `packages/ui` override.
2. **U6.**
   - Add a "Forgot password?" link on the sign-in form to
     `FORGOT_PASSWORD_PATH`.
   - `/forgot-password` page (`ForgotPasswordInputSchema`): call
     `authClient.requestPasswordReset({ email, redirectTo: <site>/reset-password })`
     and always show the same "If an account exists…" confirmation.
   - `/reset-password` page (`ResetPasswordInputSchema`):
     - read `?token=`;
     - on `?error=INVALID_TOKEN` (`PASSWORD_RESET_INVALID_TOKEN_ERROR`),
       show an expired or invalid state with a "send a new link" action;
     - on success, redirect to sign-in with a toast.
   - Use the existing `auth-field.tsx` patterns (inline errors, show/hide).
3. **L8.**
   - Sign-in handles `twoFactorRedirect`. Add a `/sign-in/two-factor` page
     with `TotpCodeSchema`, a "Use a backup code" switch
     (`BackupCodeSchema`) and "Trust this device for 30 days".
   - Settings → Security card:
     - Enable 2FA: password, then a QR from `totpURI` (render with a small
       QR lib from the catalog, or `qrcode`), then verify the code, then
       show the backup codes once with copy and download.
     - Disable, and regenerate backup codes.
     - Show `security.backupCodesRemaining`.
   - Sessions card: `GET /api/account/sessions`, showing device, IP, last
     active and a "This device" badge, with revoke and "Sign out other
     sessions".
   - Audit log page `/settings/audit`:
     - a table from `/api/account/audit` with paging, a server filter and
       "Download CSV" (`format=csv`);
     - show IP and user agent;
     - use the existing activity components where possible.
4. **F1.**
   - Slack is now offered by `DELIVERABLE_NOTIFICATION_KINDS`. Remove any
     leftover "coming soon" copy.
   - Check the Slack hint and placeholder, and test that creation works.
5. **L12/M16.**
   - `/status` page from `GET /api/status`: overall banner, components, and
     a 90-day uptime bar from `history` when present. Server-render it with
     `revalidate` 30 s.
   - Footer "Status" link: `catalog.features.statusPageUrl` when set, else
     `/status`.
   - Add a status link to the panel's failure and offline screens.
6. **OPS-2.**
   - `/.well-known/security.txt` as a route handler (RFC 9116):
     - `Contact` is `mailto:` from `SECURITY_CONTACT_EMAIL`, falling back
       to `SUPPORT_EMAIL`;
     - `Expires` is one year ahead, computed at request time;
     - `Policy` is the docs `/security` page;
     - `Preferred-Languages: en`.
   - Add the env var to `apps/web/.env.schema`.
7. Keep the pure-black X/Vercel look. Keep the web unit suite (182 tests)
   green and add tests for the new helpers.

### 4.5 Clients + docs (`apps/native`, `apps/extension`, `apps/fumadocs`, ARCHITECTURE.md, README.md, SECURITY.md, CONTRIBUTING.md)

1. **Native.**
   - Sign-in handles `twoFactorRedirect` with a TOTP or backup-code modal
     (`TotpCodeSchema`, `BackupCodeSchema`). Without this, users who turn on
     2FA are locked out of the app.
   - Add a "Forgot password?" link that opens `<web>/forgot-password` in
     the browser.
   - Notification settings, if native lists channel kinds: allow Slack.
2. **Extension.**
   - If it signs in with passwords, apply the same 2FA handling as native.
     If it uses API keys only, add a test that says so.
3. **Docs (fumadocs).**
   - New pages: account security (password reset, 2FA, sessions, audit
     log, CSV columns), Slack notifications, and the status page.
   - Self-hosting → configuration: the new env vars (`LOG_DRAIN` and the
     drain vars, `METRICS_TOKEN`, `OPS_ALERT_WEBHOOK_URL`,
     `WAKER_LOCATIONS`, `SECURITY_CONTACT_EMAIL`).
   - Self-hosting → observability: scraping `/internal/metrics`, the
     metric list from `PLATFORM_METRICS` (generate the table from it in an
     mdx component, as the plan tables do), the watchdog alerts, and an
     external uptime check of `/health/ready`.
   - **L-smtp-doc** (`security.mdx` about :66): Hetzner blocks outbound
     25 and 465 for every customer regardless of `GS_ALLOW_SMTP`; 587 is
     open.
   - Do not hand-edit the generated `api/reference/*.mdx`.
4. **Root docs.**
   - **DOC-1:** fix the ARCHITECTURE.md packages table: add
     `packages/ui`, `packages/e2e` and `packages/config`; add the v5 models
     (`account-deletion`, `waitlist-entry`, `usage-minimum`) to the db row;
     add `scripts/heal-game-firewalls.ts`; add the v5 and v6 additions to
     the server and web rows.
   - Add a "v6" subsection: prepareShutdown, SNAT, observability, account
     security.
   - **CI-4:** say that the live unit-economics check runs weekly in
     `platform-scheduled.yml`.
   - New `SECURITY.md`: how to report, the security.txt contact, supported
     versions, and the safe-harbour wording as a placeholder for counsel.
   - README links to it.

### 4.6 e2e + CI (`packages/e2e`, `ci.yml`, `e2e.yml`, `.github/*` templates, `docs/testing.md`)

1. **CI-1.**
   - The workflow has no code defect. GitHub did not start the job
     (`runner_id 0`; annotation "recent account payments have failed or
     your spending limit needs to be increased").
   - Prove the workflow is ready by running the e2e job's steps locally,
     exactly as written (production web build, `bunx playwright install
     --with-deps chromium`, `bun run e2e`), on Ubuntu 24.04 if possible.
     Fix whatever fails.
   - After the owner fixes Billing & plans (ops), dispatch `e2e.yml` on
     `main`, then CI, then Platform. Record the run ids in the hand-off.
2. **CI-6.**
   - In the e2e production build, set `NEXT_PUBLIC_DOCS_URL` to the local
     docs URL with `ALLOW_LOCAL_DOCS_URL=1`. The schema now accepts it.
   - Delete the stale comment.
   - Add an assertion that the docs link in the footer and header points
     there. Start the docs site in the stack only if it is cheap.
     Otherwise, assert only the href.
3. **CI-2 / CI-3** in `ci.yml` and `e2e.yml`.
   - Use the same action majors as 4.2 item 4. The upload step in
     `e2e.yml` goes to `upload-artifact@v7`; check its changed defaults
     (v7 keeps `include-hidden-files: false`).
   - Use `runs-on: ubuntu-24.04` everywhere.
   - Add `.github/dependabot.yml` for `github-actions`: weekly, grouped
     into one PR.
4. **B9 / CI-5 / TEST-4.**
   - Change the shared unit entry to `bun run test` and remove the stale
     comment.
   - Add `{ name: docs, dir: apps/fumadocs, cmd: "bun test" }`.
   - Add a non-gating `coverage` job: `bun test --coverage
     --coverage-reporter=lcov` for server (with mongod), agent, shared and
     web. Upload the `coverage/lcov.info` artifacts and add a summary table
     to `$GITHUB_STEP_SUMMARY`. It must not fail the workflow on low
     coverage.
   - Document "Required checks" (lint, typecheck, unit, agent-root, build)
     in `docs/testing.md` as the branch-protection setting the owner
     applies.
5. **v6 e2e specs** (`packages/e2e/tests/v6/`):
   - Password reset: request it, read the mail-sink link, follow it to
     `/reset-password`, set a new password, check the old session is
     revoked, and sign in with the new one. Check that an expired or
     invalid token shows the error state.
   - 2FA: enable it, scan the `totpURI` secret, compute the TOTP in the
     test (RFC 6238 with `node:crypto`; no new dependency needed), verify,
     sign out, sign in with the challenge, then sign in with a backup code.
     Disable it.
   - Sessions: two browser contexts; revoke the other session from the
     first and check the second is signed out.
   - Audit: the 2FA and session events appear, and the CSV download has
     the `AUDIT_CSV_COLUMNS` header.
   - Slack: create a channel with a `hooks.slack.com` URL. Delivery runs
     against a local fake, using the existing private-hosts e2e seam if
     present. Otherwise assert creation and the masked preview only.
   - Status page: `/status` renders all components operational, and the
     footer links to it.
6. **OPS-2:** add `.github/ISSUE_TEMPLATE/{bug_report,feature_request}.yml`
   and `config.yml` (security reports go to SECURITY.md), and
   `.github/pull_request_template.md`.
7. **N-testing-doc:** `docs/testing.md`. Cover:
   - suites and how to run them;
   - `REQUIRE_MONGO` and `REQUIRE_ROOT_TESTS`;
   - the e2e stack and its seams;
   - coverage;
   - no fixed sleeps: poll with a deadline;
   - the required-checks list;
   - the nightly and scheduled jobs.

## 5. Interfaces between lanes

| Producer → consumer | Interface |
|---|---|
| agent → server | Feature `prepare-shutdown`; `host.prepareShutdown`/`host.cancelShutdown` semantics (4.1 item 1). `hello.snat`/`health.snat` → server persists `GameServer.agent.snat` (server: store it next to `egress` in `tunnel/agent-hooks.ts`; the fleet DTO already allows it). |
| infra → agent | `ALCHEMY_SNAT_IPV4` in `/etc/alchemy/egress.env`; chain `ALCHEMY-SNAT` jumped from `nat POSTROUTING`. The Floating IP is on the interface before `alchemy-egress` runs (`ip addr replace` in cloud-init). Agent env and config shape are unchanged; M11 tests it. |
| infra → server | Env passthrough of the OBS vars and `WAKER_LOCATIONS` (comma list of locations with a deployed waker). |
| server → web/native | `V6_ROUTES`, `AccountDto.security`, `ActivityEntryDto.ip/userAgent`, Better Auth endpoints (`requestPasswordReset`, `resetPassword`, `twoFactor.*`), and the web client must add `twoFactorClient()` to its auth client (web lane; native lane for native). |
| server → e2e | Mail sink seam (exists) carries reset mails; `/api/status`; Slack delivery honours the e2e private-hosts seam. |
| shared (landed) → all | Section 3. Nothing else changes in `packages/shared`, except the server lane's `API_ROUTES` append. |

## 6. New env vars

| Var | Where | Meaning |
|---|---|---|
| `LOG_DRAIN` | server (optional waker later) | Comma list of `otlp`, `axiom`, `sentry`; unset = journal only. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` | server | OTLP drain (evlog names). |
| `AXIOM_TOKEN`, `AXIOM_DATASET` | server | Axiom drain. |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | server | Error tracking (error-level events). |
| `METRICS_TOKEN` | server | Bearer for `/internal/metrics`; unset = 404. |
| `OPS_ALERT_WEBHOOK_URL` | server | Discord or Slack webhook for watchdog alerts (plus ADMIN_EMAILS mail). |
| `WAKER_LOCATIONS` | server (from infra) | Locations that must have a polling waker. |
| `SECURITY_CONTACT_EMAIL` | web | security.txt `Contact` (falls back to `SUPPORT_EMAIL`). |
| `HCLOUD_TOKEN` (secret, `platform` env) | `platform-scheduled.yml` | Read-only token recommended for the scheduled checks. |

## 7. Test expectations

- **shared:** `bun test` passes 153 tests in 6 files, including
  `v6-contract.test.ts`. `tsc --noEmit` is clean in every package; this was
  verified after the contract landed.
- **agent:** every existing test passes, plus prepareShutdown,
  SNAT-status and pull-pinning tests. No new fixed-sleep assertions.
- **infra:** existing tests, plus SNAT/netplan render tests and
  `boot-contract.test.ts` over the full game × plan × static-IP matrix.
- **server:** the full suite with `REQUIRE_MONGO=1`, plus tests for:
  - reset mail;
  - 2FA enable;
  - sessions list/revoke and the foreign-id 404;
  - audit JSON/CSV with visibility rules;
  - the IP retention sweep;
  - Slack delivery and permanent-failure handling;
  - prepareShutdown ordering;
  - metrics auth and format;
  - watchdog open/repeat/resolve;
  - status and history.

  `API_ROUTES` must include `V6_ROUTES`, and the mount test must pass.
- **web:** unit tests for the reset and 2FA form helpers, session-list
  formatting, and the status view model. `bunx ultracite check` passes with
  the `packages/ui` override removed.
- **clients-docs:** native tests for the 2FA prompt flow. The fumadocs
  build and `bun test` stay green. The API reference check stays clean,
  which means regenerating after the server lane appends `V6_ROUTES`.
- **e2e-ci:** the v6 Playwright specs pass locally against the stack. CI
  YAML is valid (`actionlint` if available). After billing is fixed, a
  green E2E run on `main` is the exit criterion for CI-1.

**Exit for v6:** all lanes merged, then:
- CI green on `ubuntu-24.04` with no Node 20 warnings;
- E2E green on GitHub;
- `platform-scheduled.yml` run once by hand;
- the ops tasks below done.

## 8. Ops track (not code)

- Fix GitHub Billing & plans (payment method or spending limit), then
  dispatch E2E, CI and Platform (CI-1).
- Mark lint, typecheck, unit, agent-root and build as required checks on
  `main` (B9).
- Create a read-only `HCLOUD_TOKEN` for the scheduled checks.
- Pick a log drain (Axiom free tier or Grafana Cloud OTLP) and Sentry. Set
  `METRICS_TOKEN` and a scraper. Set up an external uptime monitor on
  `/health/ready`.
- Set `SECURITY_CONTACT_EMAIL`, a monitored mailbox, and have counsel
  review the SECURITY.md wording.
