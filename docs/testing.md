# Testing

How the test suites of this monorepo are organised, how to run them, and
which checks gate a merge. CI runs everything below in
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) (unit, typecheck,
lint, build, coverage) and
[`.github/workflows/e2e.yml`](../.github/workflows/e2e.yml) (Playwright).

## Suites

Every suite uses `bun test` (Bun 1.4.2). Run a suite from its package
directory, or all of them from the root with `bunx turbo test` (the `test`
task is uncached and passes `REQUIRE_MONGO`, `REQUIRE_ROOT_TESTS` and
`MONGOMS_*` through).

| Suite | Directory | Command | Notes |
|---|---|---|---|
| server | `apps/server` | `bun test` | Mongo-backed integration tests (`mongodb-memory-server`). |
| agent | `apps/agent` | `bun test --timeout 60000` | Root-only file/SFTP/backup tests skip unless run as uid 0. |
| waker | `apps/waker` | `bun test --timeout 30000` | |
| web | `apps/web` | `bun test src/lib src/app` | View models and helpers; no browser. |
| native | `apps/native` | `bun test` | |
| extension | `apps/extension` | `bun test` | |
| docs | `apps/fumadocs` | `bun test` | Generated tables against `@alchemy/shared`. |
| infra | `packages/infra` | `bun test` | Cloud-init renders, boot contract (game x plan x static IP). |
| shared | `packages/shared` | `bun run test` | The contract, including `v6-contract.test.ts`. |
| e2e-stack | `packages/e2e` | `bun test src` | The e2e stack itself, the CI workflow assertions, TOTP and coverage helpers. |
| scripts | repository root | `bun test ./scripts` | |
| e2e (Playwright) | `packages/e2e` | `bun run e2e` | Browser journeys against the full local stack; see below. |

Typecheck each package with `bun run check-types` (`compile` in
`apps/extension`, `types:check` in `apps/fumadocs`). Lint and format the
whole repository with `bunx ultracite check` (`bunx ultracite fix` to apply
fixes).

## `REQUIRE_MONGO` and `REQUIRE_ROOT_TESTS`

Some tests depend on the environment. Locally they skip when it is
missing; in CI that would hide failures, so two switches turn a skip into
a failure:

- **`REQUIRE_MONGO=1`.** The server helpers (`apps/server/test/helpers/mongo.ts`)
  throw instead of skipping when `mongod` cannot start. CI also runs
  `bun packages/e2e/src/ci/require-mongod.ts` first, and fails the job if the
  log contains `MongoDB unavailable`. Run the server suite this way before
  you push:

  ```bash
  REQUIRE_MONGO=1 bun test        # in apps/server
  ```

  The first run downloads a `mongod` binary into `MONGOMS_DOWNLOAD_DIR`
  (CI caches it).
- **`REQUIRE_ROOT_TESTS=1`.** The agent's uid-dropping tests need root. The
  `agent-root` job runs the agent suite as root in the `oven/bun:1.4.2`
  container with this flag, and fails if any test is skipped. Locally:

  ```bash
  sudo REQUIRE_ROOT_TESTS=1 bun test --timeout 60000   # in apps/agent
  ```

## The e2e stack

`packages/e2e` boots the whole product locally (`src/stack/main.ts`):

1. `mongod` from `mongodb-memory-server`;
2. a JSON **mail sink** (`E2E_MAIL_SINK_PORT`, default 3102);
3. an HTTPS **webhook receiver** with a throwaway self-signed certificate
   (`E2E_HOOK_PORT`, default 3103);
4. the **API** (`E2E_API_PORT`, default 3100) with the local provisioner
   driver (game servers are local processes), billing disabled and fresh
   secrets per run;
5. the **web app** (`E2E_WEB_PORT`, default 3101) as `next dev` or, with
   `E2E_WEB_MODE=start`, a production build.

Playwright starts the stack as its `webServer`. Outside CI an already
running stack is reused, so specs can be iterated quickly:

```bash
cd packages/e2e
bun run stack                    # terminal 1: boot and keep running
bun run e2e:v6                   # terminal 2: one project (core, v5, v6)
bun run e2e                      # every project
```

Logs land in `packages/e2e/.stack/logs/{mongod,api,web}.log`. Game data
lives in a temp directory removed on exit (`E2E_KEEP_DATA=1` keeps it).
The stack strips every variable the apps' `.env.schema` files declare from
the host env, so a developer's shell or a CI secret never leaks in.

### Seams

The API exposes test-only seams. The config refuses all of them when
`NODE_ENV=production`.

| Seam | What it does | Used by |
|---|---|---|
| `E2E_MAIL_SINK_URL` | Every email is POSTed as JSON to the sink instead of SMTP. Specs read them with `GET /messages?to=`. | Sign-up verification, invites, password reset (`src/lib/mail.ts`). |
| `NOTIFY_ALLOW_PRIVATE_HOSTS=1` | Webhook channels may target loopback and plain http. | Webhook delivery to the stack's receiver (`GET /hooks` on the sink). It does not apply to Discord or Slack channels, whose URLs must be the real providers'. |
| `E2E_TEST_ROUTES=1` | Mounts `/api/_test/*` (agent pid files, forced disconnects). | Crash notifications, agent reconnects. |
| `GET /stack` on the sink | Hands workers the run's database URL. | `src/lib/db.ts`, for state no API can produce. Use it sparingly. |

Specs must look like distinct clients: Better Auth rate-limits per IP, so
`Api` sends its own `X-Forwarded-For`, and `useOwnClientIp(page)` does the
same for a page's own API calls. Every test creates its own account
(`account` fixture) and server (`server` fixture). No state passes between
specs.

### Projects

- `core`: the v1 to v4 journeys (sign-up, deploy, console, files, members,
  plans, backups, notifications, API keys, navigation and accessibility).
- `v5`: consent, EULA, waitlist, static IP, account export and deletion,
  client capabilities.
- `v6`: password reset, 2FA (TOTP computed in the test, RFC 6238, see
  `src/lib/totp.ts`), sessions list and revoke, the account audit log and its
  CSV, Slack channels, `/status`, and the docs links.

### Production build (as e2e.yml runs it)

The web build inlines its public URLs, so it must be made for the stack's
ports. CI-6: the docs links point at the local docs URL, which a
production build allows only with `ALLOW_LOCAL_DOCS_URL=1`. The docs site
itself is not started; specs assert the hrefs.

```bash
cd apps/web
NEXT_PUBLIC_SERVER_URL=http://localhost:3100 \
NEXT_PUBLIC_SITE_URL=http://localhost:3101 \
NEXT_PUBLIC_DOCS_URL=http://localhost:4000 \
ALLOW_LOCAL_DOCS_URL=1 \
bun run build
cd ../../packages/e2e
CI=true E2E_WEB_MODE=start bun run e2e
```

`src/ci/workflows.test.ts` checks that e2e.yml sets exactly these build
variables (`productionBuildEnv()` in `src/stack/env.ts`).

### E2E workflow dry run

To prove the workflow works without GitHub, run its steps in order on
Ubuntu 24.04 (the runner image): `bun install --frozen-lockfile`,
`bun packages/e2e/src/ci/require-mongod.ts`,
`bunx playwright install --with-deps chromium` (in `packages/e2e`), the
production build above, then `bun run e2e` with `CI=true`,
`E2E_WEB_MODE=start` and the job's port variables. On failure, the job
uploads `playwright-report`, `test-results` and `.stack/logs`. The last
path is hidden, so the upload sets `include-hidden-files: true`.

## Coverage

The `coverage` job in ci.yml runs

```bash
bun test --coverage --coverage-reporter=lcov --coverage-dir=coverage
```

for server (with `mongod`), agent, shared and web. It uploads each
`coverage/lcov.info` as a `coverage-<suite>` artifact. `coverage-summary`
then writes a line and function table to the run summary
(`packages/e2e/src/ci/coverage-summary.ts`). Coverage is informational.
Both jobs are `continue-on-error`, no threshold is set, and neither is a
required check. Use the report to choose test targets. Locally, add
`--coverage` to any `bun test` for a text table.

## No fixed sleeps

Never assert after a fixed `Bun.sleep` or `page.waitForTimeout`. On a
loaded CI runner the sleep is too short (flaky failure), and on a fast
machine it hides a regression (the event never came, but the check ran
too early to notice). Poll instead, with an explicit deadline and a
message:

```ts
// Playwright
await expect
	.poll(async () => (await api.server(id))?.status, {
		message: "server running",
		timeout: 120_000,
	})
	.toBe("running");

// bun test: wait for the event, or poll with a deadline
const deadline = Date.now() + 5000;
while (!condition()) {
	if (Date.now() > deadline) throw new Error("condition not met within 5 s");
	await Bun.sleep(25);
}
```

A negative check ("nothing happens") must wait for a positive signal that
proves the system got past the point where it would have happened, such
as a later event or a status change. A bare sleep is not enough.

## Required checks

Branch protection on `main` must require these checks from the **CI**
workflow (the owner sets this under Settings, Branches):

- `lint`
- `typecheck (<package>)` (every matrix entry)
- `unit (<suite>)` (every matrix entry, including `unit (docs)`)
- `agent-root`
- `build (<app>)` (every matrix entry)

These jobs fail closed. A missing `mongod`, a skipped Mongo suite or a
skipped root test fails the job. ci.yml never skips them by event action,
so a skipped run can never stand in for a failed one. `coverage` and
`coverage-summary` are **not** required. **E2E / e2e** runs on pull
requests labelled `e2e` and is required for those by convention.

## Nightly and scheduled jobs

| Workflow | Schedule (UTC) | What |
|---|---|---|
| ci.yml | daily 03:17 | The full CI on `main`. |
| e2e.yml | daily 03:17 | The Playwright suite against a production build. |
| image-digests.yml | Mondays 04:23 | Refreshes pinned container image digests (opens a PR). |
| platform-scheduled.yml | daily 04:37 | `hetzner-preflight`: every sellable plan in stock, waker candidates, memory table. |
| platform-scheduled.yml | Mondays 04:41 | `check-unit-economics`: live Hetzner prices, margin on every price. |
| Dependabot | Mondays 05:23 | One grouped PR bumping GitHub Actions majors. |

A failing scheduled platform check opens or updates one issue labelled
`ops-alert`, and the next green run closes it. Every workflow can also be
started by hand (`workflow_dispatch`). All jobs run on `ubuntu-24.04`, and
every action is on a Node 24 major.
