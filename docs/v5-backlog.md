# v5: Launch readiness backlog

This combines four audits: economics, Hetzner limits, tests, and docs/DX. All of it was read-only and nothing in the repo was changed. I checked it against the current tree, including the uncommitted v4 changes to `packages/shared/src/plans.ts`. Those changes already add a trial: `TRIAL = { planId: "spark", freeHours: 20, inactiveDeleteDays: 30, ... }`, with no separate plan id.

## 1. Executive summary

**We cannot launch to paying customers yet.** The code is in good shape. What blocks us is outside the code: the business model, Hetzner capacity and account limits, legal requirements, and CI.

1. **Every plan loses money at today's Hetzner prices.**
   - Hetzner raised CX prices about 30% in April 2026 and CCX prices 122–173% in June.
   - Inferno and Titan are now sold at about 40% of what they cost us: −$71 and −$102 a month.
   - Spark, Ember and Blaze lose 13–63% each month.
   - Every hibernated rate is below the cost of the Floating IP plus the Volume.
   - Hetzner keeps old prices only for servers that already exist. We create a new VM on every wake, plan change and redeploy, so we always pay the new price.
2. **Hetzner may not sell us the servers.**
   - CX types are mostly out of stock. cx33 and cx43 are out everywhere; cx23 is in stock only in fsn1 and nbg1.
   - Since about April 2026 Hetzner has been refusing new servers for new customers and for randomly chosen existing ones.
   - A wake is a fresh server create, so a refusal leaves a paying customer stuck asleep.
3. **Hetzner allows 50 Firewalls per account.** We create one Firewall per game server, so the platform stops at about 45 customers.
4. **Account limits are still the small defaults for a new account.** Raising them takes a support ticket, reviewed by hand.
5. **Legal and compliance are missing.**
   - There are no Terms, Privacy Policy, Acceptable Use Policy or refund page, and sign-up asks for no consent.
   - We silently accept the Minecraft EULA (`EULA=TRUE`) on the customer's behalf.
   - There is no account deletion. GDPR needs it, and Apple needs it before apps/native can ship.
   - The docs say CS2 works without a GSLT (Valve's game server login token). Valve says internet players cannot join without one.
6. **Production is wired wrong in places.**
   - The web app's Docs links fall back to `http://localhost:4000`, and the docs site is never deployed.
   - `RESEND_API_KEY` and `EMAIL_FROM` never reach the API, so sign-up verification emails are only written to the log.
7. **Most tests never run in CI.**
   - CI runs only the infra and waker tests.
   - Mongo-backed tests silently pass when mongod is missing.
   - Root-only security tests are skipped.
   - The browser e2e suite lives outside the repo and cannot be reproduced.

**Recommended launch shape:**
- EU only (nbg1, fsn1, and hel1 if a server type is available there).
- Four shared-CPU plans: Spark, Ember, Blaze and a new Colossus.
- Static IP / wake-on-connect becomes a paid add-on.
- Inferno and Titan stop being sold.
- US and Singapore show "coming soon" with a waitlist.
- The trial is reduced to 12 hours with no Floating IP.
- Launch only after Stage 6 of the runbook passes.

**Where the audits disagreed, and what I decided:**
- **Availability source:** the economics audit proposed `GET /v1/datacenters`. Hetzner has returned 410 on datacenter endpoints since 1 Oct 2026. Use `GET /v1/server_types` and read `locations[].available` instead.
- **Falling back to CPX:** one audit says never fall back, the other proposes CPX candidate lists. cpx22 costs about €20 against Spark at $9.99. Decision: no CPX fallback when creating new servers; show the plan as sold out with a waitlist instead. A CPX fallback is allowed only when waking an existing server whose own type is unavailable, so a paying customer isn't stranded. Each such wake is logged as a loss and raises an alert.
- **Waker server type:** the economics audit proposed `cpx02`, which does not look like a real type name. Use cpx12 for hel1 and sin, and confirm with the preflight script.
- **Trial:** the economics spec adds a `trial` plan id. v4 deliberately avoided one, so keep v4's design and change only its numbers (see section 2).
- **Backup slots:** v4 already put `backupSlots` and `backupRetentionDays` on plans. Re-cost them; don't add them again.

## 2. Pricing recommendation

These figures assume today's Hetzner prices in USD excluding VAT. The Volume price of about $0.066/GB-month is unconfirmed, and every figure must be checked against `GET /v1/pricing` before Polar prices are created. Polar fees are modelled at 7% + 50¢.

| Plan | Server type | RAM / vCPU | Volume | Monthly | Running ¢/h | Hibernated ¢/h | Margin, running all month | Margin, running 50% | Status |
|---|---|---|---|---|---|---|---|---|---|
| Spark | cx23 | 4 GB / 2 shared | 15 GB (was 20) | **$9.99** (was 7.99) | **1.9** (was 1.2) | **0.3** (was 0.2) | +7% | ~34% | Sold |
| Ember | cx33 | 8 GB / 4 shared | 30 GB (was 40) | **$17.99** (was 14.99) | **2.9** (was 2.2) | **0.4** (was 0.35) | +20% | ~43% | Sold |
| Blaze | cx43 | 16 GB / 8 shared | 80 GB (was 100) | **$32.99** (was 27.99) | **5.5** (was 4) | **1.1** (was 0.8) | +18% | ~41% | Sold |
| **Colossus** (new) | cx53 | 32 GB / 16 shared | 160 GB | **$64.99** | **10** | **2.2** | +21% | ~44% | Sold |
| Inferno | ccx23 | dedicated | 100 GB (kept) | $149.99 | 25 | 1.1 | about break-even | – | Existing customers only |
| Titan | ccx33 | dedicated | 200 GB (kept) | $249.99 | 41 | 2.6 | about break-even | – | Existing customers only |
| **Static IP + wake-on-connect** add-on | Floating IPv4 | – | – | **$4.99** | **0.7** (every hour the server exists) | (included in the 0.7) | about $1.07/mo after fees | – | Optional; auto-wake requires it |

How the numbers were set and what they mean:
- **How the rates were set:** each usage rate is cost per hour divided by 0.685, which leaves about 25% margin after a 7% fee.
- **What prices exclude:** they cover the server, its own IPv4 and the Volume. The Floating IP is now the add-on.
- **Competitive position:** shared-CPU plans at about $2–2.50/GB are mid-market (Shockbyte about $2–4/GB, Apex about $3.75/GB). Dedicated-CPU plans cannot be priced competitively at any level that covers cost.
- **Trial (change v4's `TRIAL` values):**
  - `freeHours` 20 → 12.
  - `inactiveDeleteDays` 30 → 7, with `deletionWarningDays` 7 → 2.
  - Trial servers always run with `GS_STABLE_IP=false` and never auto-wake.
  - Cost per trial falls from about $4.50 to about $0.51. Break-even conversion falls from about 22% to about 2.5%, assuming a 6-month Spark subscriber.
  - v4 makes hibernated trial time free to the user, and today that time costs us the Floating IP. Without a Floating IP it costs only the 10–15 GB Volume.
- **Polar:**
  - Stay on the Early Member plan if the org qualifies.
  - Otherwise move to Pro once there are more than 70 transactions a month.
  - Usage mode gets a $3.00 monthly minimum (`USAGE_MINIMUM_MONTHLY_CENTS = 300`), or prepaid credit packs of $10/$25/$50 instead.
- **Fixed platform cost:** from about $133 to about $58 a month. Run one EU waker for the eu-central network zone and no US or Singapore wakers until those regions have customers.

## 3. Ranked backlog

### Blockers (must be done before the first paying customer)

**B1. Reprice the plans, add Colossus, and stop selling the CCX plans.** Effort: M. Owner: server.
- `PlanSchema`: add `sellable: z.boolean().default(true)` and `SELLABLE_PLAN_LIST`. The pricing page, wizard, native app and checkout use only sellable plans.
- Checkout rejects a non-sellable plan with 400 `plan_not_sellable`. `validatePlanChange` rejects a non-sellable target with `not_sellable`; moving away from one is still allowed.
- Apply the values from the pricing table. Add `colossus` to `PlanIdSchema` as an optional addition, so older clients that parse plan ids strictly need checking.
- Remove cs2 and tf2 from `inferno.recommendedFor`. CS2's recommended plan stays Blaze.
- Add a test that a server whose stored `volumeGb` is null never gets a smaller Volume. Smaller plan Volumes are safe only because of the existing `volumeGbFloor`.
- Ops:
  - Create new Polar prices.
  - Give existing subscribers 30 days' notice and a free move from Inferno to Blaze, or from Titan to Colossus.
  - Keep the old prices for one billing cycle.

**B2. Make the Floating IP an opt-in "Static IP" add-on.** Effort: M. Owner: server + infra + web.
- `STATIC_IP_ADDON = { priceMonthlyCents: 499, priceHourlyCents: 0.7, polarSlug: "static-ip" } as const`.
- `GameServer.staticIp` defaults to false for new servers and true for existing ones, so no existing address changes.
- The provisioner sets `GS_STABLE_IP` from `staticIp`. Turning on auto-wake requires the add-on.
- In usage mode, add a meter state `static_ip` that counts every minute the Floating IP exists.
- Fix the `priceHibernatedHourlyCents` comment: the hibernated rate covers the Volume only, and the static IP is billed separately.

**B3. Check live Hetzner availability before checkout, create and wake.** Effort: L. Owner: server + infra.
- New `apps/server/src/lib/hetzner-availability.ts`:
  - Fetch `GET /v1/server_types` and cache it for 10 minutes.
  - Build a map from plan × location to "available" (`locations[].available`, and no `deprecation.unavailable_after` in the past).
- `GET /api/plans/availability` returns `{ [planId]: LocationId[] }`.
- Checkout and create return 409 `capacity_unavailable` for an unavailable pair, before any Polar call.
- Wake when the type is unavailable:
  - Retry the same server type with backoff of 5, 15 and 60 minutes.
  - Then allow a CPX type with the same RAM in the same location. Never move to another location, because the Volume is tied to it.
  - Send a `server.wake_failed_capacity` notification and bill no running minutes while waiting.
  - Each fallback wake is logged as a loss and raises an alert.
- Error handling:
  - Map distilled's `PreconditionFailed` / `resource_unavailable` error to a new error class, `provider_capacity`.
  - Stop retrying `resource_limit_exceeded` (a hit account limit), since it does not free itself.
- Add `scripts/hetzner-preflight.ts`, which reports every plan × location with no available type. It runs daily in CI and before launch.

**B4. Share one Firewall per game instead of one per server.** Effort: M. Owner: infra.
- New stack `packages/infra/src/customer-base.ts` (stack "CustomerBase", deployed with the customer-project token). It creates one Firewall per catalog game from `gameFirewallRules`.
- Label each one `alchemy-game-cloud/role=game-firewall` and `alchemy-game-cloud/game=<id>`.
- The provisioner passes `GS_FIREWALL_ID`, and `game-server.ts` then uses `firewalls: [{ id }]` instead of declaring its own Firewall.
- Add `GS_FIREWALL_ID` to `GameServerStackEnvSchema` and to the env passthrough.
- Migration: the next deploy of an existing server deletes its old Firewall after the Server has switched.
- The account total becomes 4 game firewalls + 1 control + N wakers.

**B5. Raise Hetzner account limits and add a capacity gauge.** Effort: S. Owner: ops + server.
- Open the limit-increase ticket at least 14 days before launch, in both the platform and customer projects. Ask for:
  - servers 100
  - Primary IPs 200
  - Floating IPs 150
  - Volumes 150
  - 10 TB of Volume storage
  - Firewalls 20
- Pay the first invoice early.
- Admin gauge: count servers, Floating IPs and Volumes by label against the `HETZNER_LIMIT_*` env values. Refuse new creates at 90% with a clear capacity error.

**B6. Legal pages and sign-up consent.** Effort: M. Owner: web + auth; the text needs counsel.
- Add `/legal/terms`, `/legal/privacy`, `/legal/acceptable-use` and `/legal/refunds`, linked from a "Legal" column in the footer.
- The privacy policy names these processors: Hetzner, Polar, Resend, Google Gemini (the AI assistant), Modrinth/CurseForge, and Turnstile.
- The acceptable use policy bans crypto mining, attack and proxy traffic, spam, illegal content and trial multi-accounting, and requires customers to follow each game's EULA.
- Sign-up gets a required consent checkbox. Store `termsAcceptedAt` and `termsVersion` as Better Auth `additionalFields`.

**B7. Explicit Minecraft EULA acceptance.** Effort: M. Owner: shared + server + web.
- games.ts: add optional `eula?: { name, url }` to both Minecraft games.
- api.ts: add `acceptEula: z.literal(true).optional()`. The server returns 400 `eula_required` when the game has an EULA and the flag is missing.
- Persist `eulaAcceptedAt` and `eulaAcceptedBy` on `GameServer`.
- Add a checkbox to the wizard's summary step.
- Update the docs and add Mojang's "NOT AN OFFICIAL MINECRAFT PRODUCT…" disclaimer.
- The Usage Guidelines page returned 503 during the audit, so check the wording against the live page.

**B8. Fix production wiring.** Effort: S/M. Owner: infra + web.
- **Docs link:** add `NEXT_PUBLIC_DOCS_URL` to `apps/web/.env.schema` and remove the localhost fallback in `routes.ts`. Fail the build if a production build still points at localhost.
- **Docs site:**
  - Deploy it: add `Website.Nextjs("Docs", { rootDir: "apps/fumadocs" })`, a Caddy route for docs.<domain>, and a `PLATFORM_DOCS_HOST` input.
  - Give apps/fumadocs its own `.env.schema`.
- **Email:** add `RESEND_API_KEY` and `EMAIL_FROM` to the API env passthrough, with a `collectApiEnv` test. Warn at plan time when email verification is required but no key is set.

**B9. Repo-wide CI that fails closed.** Effort: M. Owner: the new e2e/CI lane.
- Add `.github/workflows/ci.yml` with jobs: `lint` (`bunx ultracite check`), `typecheck`, `unit` (a matrix over every package), `agent-root` (an oven/bun container running as root) and `e2e`.
- Build setup:
  - Add a `test` task to turbo.
  - Add a `test` script to packages/shared.
  - Cache the mongod binary.
- Fail instead of skip:
  - `REQUIRE_MONGO=1` makes `startTestMongo` throw when mongod is missing.
  - `itMongo` becomes `test.skip` when Mongo is unavailable, so it shows as skipped, not passed.
  - `REQUIRE_ROOT_TESTS=1` makes the root-only tests throw when not run as root.
- Make lint, typecheck, unit and e2e required checks.

**B10. CS2 GSLT correctness.** Effort: S. Owner: web + docs + shared. I moved this up from High because it is wrong advice we sell against.
- Fix the landing FAQ and cs2.mdx: without a GSLT, CS2 is LAN-only and nobody can join over the internet.
- Add optional `requiredForPublicPlay` to `GameVariableSchema` and set it on `SRCDS_TOKEN`.
- Show a warning in the wizard, the Startup variables tab and the Connect card while the token is empty.

### High

**H1. Steam sees each server under its changing primary IP.** Owner: infra + agent.
- When a server has a Floating IP, write `ALCHEMY_SNAT_IPV4` to `/etc/alchemy/egress.env`.
- The egress script then inserts `-t nat POSTROUTING -s 172.30.0.0/16 -j SNAT --to-source <floating ip>` before Docker's MASQUERADE rule. Without this, game traffic leaves from the VM's primary IP, which changes on every wake.
- Pass `+net_public_adr` to CS2.
- Smoke test: `curl ifconfig.me` from inside the container returns the Floating IP.

**H2. Golden snapshot image for game VMs.** Effort: M. Owner: infra.
- Today every wake installs Node, Docker and Bun from the internet, taking 3–6 minutes against the "~60s" the waker promises.
- Build it in the CustomerBase stack:
  - A builder `Hetzner.Server` installs Node 26, docker-ce, iptables, Bun 1.4.2 and the egress units, plus the 4 catalog images pinned by digest.
  - Run `cloud-init clean`, power off, and take a `Hetzner.Image` snapshot labelled with a hash of its inputs.
- Use it via `GS_IMAGE ?? "ubuntu-24.04"`. Rebuild weekly and whenever the input hash changes, and keep the last 2.
- Target: a woken server is joinable in under 90 seconds. Update the waker's ETA text to the measured p95.
- This also fixes Docker Hub pull limits on fresh IPs.

**H3. Usage metering that matches Hetzner's whole-hour billing.** Owner: server + db.
- Store `vmCreatedAt` whenever a VM is created.
- Idle auto-hibernate waits for the next `vmCreatedAt + k×60 − 5` minutes. A manual hibernate stays immediate.
- Add `MIN_BILLED_RUNNING_MINUTES_PER_VM = 60`. Tests: a 10-minute wake bills 60 minutes and a 70-minute wake bills 120.
- Show "billed per started hour" in the UI.

**H4. Unit-economics guard.** Owner: server/shared + CI.
- plans.ts: a `COST_ASSUMPTIONS` snapshot (as of 2026-10-24), `POLAR_FEE = { pct: 0.07, fixedCents: 50 }`, and a pure `planMargin(plan, assumptions, { dutyCycle })` function.
- Unit test: every sellable plan has at least 5% margin when running all month, and its hourly and hibernated rates are at least 1.15 × cost.
- `scripts/check-unit-economics.ts`: reads `/v1/pricing` with a read-only token, converts EUR to USD with a 1.19 buffer, and fails weekly CI if any margin drops below 5%.
- Absorbs the `hetzner-unit-costs` and `print-polar-meter-prices` scripts: print price per minute (cents/60) for Polar so its meter matches plans.ts.

**H5. Wakers.** Owner: infra + server.
- Default type per location: fsn1/nbg1 cx23, hel1 cpx12, sin cpx12, ash/hil cpx11, each with a fallback list.
- Never change the type of an existing waker; keep the type stored in state.
- Run one waker per network zone. First check by hand that a Floating IP homed in hel1 or fsn1 can be assigned to the nbg1 waker.
- Deploy US and Singapore wakers only when that zone has at least one paid static-IP server.

**H6. The DNS zone must live in the customer project.** Owner: infra.
- Make `GS_DNS_ZONE` a delegated sub-zone (for example play.<domain>) inside the customer project.
- At plan time, look the zone up with `PROVISIONER_HCLOUD_TOKEN` and fail with a readable message if it isn't there.
- Rewrite the README warning: separate projects limit token and quota blast radius, but an account-level suspension still hits both.

**H7. Account deletion and data export.** Owner: auth + server + web + native.
- Better Auth `deleteUser`, with a `beforeDelete` hook that:
  - refuses while any owned server is provisioning
  - queues a destroy job per server
  - revokes Polar subscriptions
  - deletes memberships, invites, notification channels and API keys
  - anonymizes the user's activity-log entries
- `GET /api/account/export` returns the account's data.
- Add a "Danger zone" in web settings and a delete button in the native app (required by Apple).

**H8. Support channel and troubleshooting.** Owner: server + web + docs.
- Add `SUPPORT_EMAIL` and `SUPPORT_DISCORD_URL` to the catalog features DTO.
- Add a `/support` page.
- The panel's "Get help" button copies a diagnostics block. Fix the dead "contact support" text in success-view.tsx.
- Add a symptom-first `troubleshooting.mdx` (cannot connect, crash loop, stuck installing, GSLT, payment, `agent_outdated`), linked from the panel's state screens.

**H9. SEO and crawl controls.** Owner: web.
- Add `NEXT_PUBLIC_SITE_URL` and set `metadataBase` from it.
- Add OpenGraph images (landing, pricing, per game), robots.ts, sitemap.ts and manifest.ts.
- Mark these noindex: dashboard, servers, invite, success, login.
- Add Product and FAQ JSON-LD (structured data for search engines).
- Add not-found, error and global-error pages.

**H10. Fix claims that overstate the product.** Owner: web + docs.
- Shared-vCPU plans share host CPU time; say so.
- Dedicated plans get "dedicated vCPUs", not "physical cores".
- Replace "under a minute" with per-game first-boot times from a new optional `firstBootMinutes` field.

**H11. Contract tests.** Owner: e2e/CI.
- **Agent ↔ hub:** the real agent against the real `TunnelHub`. Cover the hello handshake, a case for every RPC method (checked for completeness via `satisfies Record<Method, Handler>`), every event schema, token rotation and H10 frame bounds.
- **Web ↔ API:** a `routeContracts` table in shared drives both the OpenAPI generation and a test that parses every route's response with its schema, plus an OpenAPI snapshot.
- **Authorization matrix:** run every route as each actor: owner, member with and without the permission, stranger, anonymous, API key with and without scope.

**H12. Bring the e2e suite into the repo as `apps/e2e`.** Effort: L. Owner: e2e/CI.
- Use Playwright Test, mongodb-memory-server and the local provisioner driver.
- Each spec seeds its own data through fixtures, with no state passed between scripts.
- Replace every `waitForTimeout` with real waits.
- Test-only seams (blocked in production):
  - `E2E_MAIL_SINK_URL`
  - `NOTIFY_ALLOW_PRIVATE_HOSTS`
  - an agent `game.pid` file
  - a `/api/_test/servers/:id/agent` route
  - a temp data root
- Replaces the scratchpad scripts and deletes the `.e2e-screenshots` writes into the repo.

**H13. Retry once when SSH isn't up yet.** Owner: server.
- When a deploy log matches `ssh exited 255`, `Connection refused` or `banner`, wait 30 seconds and rerun the deploy once. It is safe to rerun because resources are adopted by id or name.
- Document that game-server stages can only be deployed from the control plane, and the break-glass route `ssh -J`.

### Medium

**M1. Shut down cleanly before hibernate.** Owner: agent + server.
- New agent RPC `prepareShutdown`: stop the game, `sync`, then `umount` or `fsfreeze`, with a 150-second timeout.
- Refuse to hibernate while the game is still reported running.

**M2. Floating IP without a network blip.** Owner: infra.
- Run `ip addr replace` first, then write the netplan file and run `netplan generate` instead of `netplan apply`.
- Add `renderer: networkd`.
- Verify on the account that Cloud Firewalls filter Floating IP traffic, for both game VMs and wakers.

**M3. Budget the Hetzner API rate limit (3600 requests/hour).** Owner: server.
- Use separate tokens for the platform and customer projects.
- Read `RateLimit-Remaining` before each job. Below 300, admit only wakes, prioritising wake > hibernate > everything else.
- Make concurrency configurable with `PROVISIONER_MAX_CONCURRENT_JOBS`.

**M4. Abuse and DDoS on wakers.** Owner: server + waker + ops.
- Add an admin "quarantine IP" action that moves a Floating IP off the waker.
- The waker reports packets per second per IP; auto-quarantine above 20k pps sustained for 60 seconds.
- Set up an abuse@ mailbox and on-call.

**M5. No regions without profitable plans.** Owner: web + shared.
- The wizard shows "US & Asia coming soon — join waitlist".
- Fields for later: `locationPriceMultiplier` (Singapore 1.26), `includedTrafficTb`, and an egress alert at 75%.

**M6. Keep CS2's 60 GB install off the customer Volume.** Effort: L. Owner: infra + agent.
- Build a CS2 snapshot. Add `volumeDataGb: 5` in games.ts and use it to size the Volume instead of `installSizeGb` when the snapshot exists.
- Then CS2 fits a 15 GB Volume and Ember.

**M7. Chaos suite (nightly).** Owner: e2e/CI.
- API SIGKILL in the middle of a job, SIGTERM drain, agent SIGKILL, a black-holed tunnel, a Mongo restart, a game crash loop, and a waker restart during a wake.
- After each scenario, check invariants with `assertInvariants()`.

**M8. Load suite (nightly).** Owner: e2e/CI.
- 500 browser WebSocket clients on one server, 300 synthetic agents, and a reconnect storm.
- Budgets in `thresholds.json`.

**M9. Inject clocks instead of sleeping in unit tests.** Owner: e2e/CI.
- A `ManualClock` in testkit, threaded through JobLog, RpcClient, TunnelHub, the agent tunnel and the waker.
- A guard that the number of `Bun.sleep(` calls in tests never grows.

**M10. `packages/testkit`.** Owner: e2e/CI.
- Mongo helpers, clock, waitFor, ephemeral ports, temp dirs, fake agent, fake control plane, fault proxy and cluster.
- All of it validated against the shared schemas.

**M11. Boot contract between infra and the agent.** Owner: infra.
- Render cloud-init for every game × plan and feed the agent's env to its `loadConfig`.
- Snapshot the output with secrets redacted.

**M12. Untested server paths.** Owner: server.
- Invites, the plan-change service, validate, request-timeout, ring-buffer, notification-access and users.
- Turn on coverage reporting in CI without gating it yet.

**M13. Docs generated from shared data.** Owner: docs.
- Components `<PlanTable/>`, `<GamePorts/>`, `<GameVariables/>`, `<GameFacts/>` and `<LocationList/>`, plus the missing modpack and workshop variables.
- This makes the repricing show up in the docs automatically.

**M14. Close env var gaps and stop drift.** Owner: docs + CI.
- Document the missing variables: `NEXT_PUBLIC_DOCS_URL`, `NEXT_PUBLIC_SITE_URL`, `PROVISIONER_HCLOUD_TOKEN`, `PLATFORM_HCLOUD_TOKEN`, `WAKER_HEALTH_*`, `CF_API_KEY`, `TURNSTILE_*` and `SUPPORT_*`.
- Add `scripts/check-env-docs.ts` to CI.

**M15. Docs for v4 features.** Owner: docs.
- API keys and authentication, the OpenAPI document, public status and badge, the trial, metrics, and fleet/redeploy-all.

**M16. Platform status page.** Owner: ops + server.
- Use an external hosted page (Better Stack or Upptime) at status.<domain>.
- Add a summarized `wakers` field to `HealthReadyDto`.
- Link it from the footer, support page, docs and the panel's failure screens.

**M17. One-command local dev (after v4 lands).** Owner: clients+docs.
- Add `apps/web/.env.example` and `apps/native/.env.example`.
- Add `docker-compose.dev.yml` with Mongo.
- `bun run setup` checks the Bun version and generates secrets; `bun run seed` creates demo data.
- Fix the docs to say Bun 1.4.2.

**M18. Repository basics.**
- Replace the template README with a real one.
- Decide the license. With no LICENSE file the code is all-rights-reserved, which contradicts the self-hosting docs.
- Add SECURITY.md plus `/.well-known/security.txt`, CONTRIBUTING.md, and issue and PR templates.

### Later

- **Backups on Object Storage (F2):** re-cost the existing `backupSlots` and `backupRetentionDays` against €6.49/month plus $8.86/TB. Include 10 GB per server; extra storage is an add-on at $0.05/GB.
- **Document the cost model:** add a "Unit economics" section to ARCHITECTURE.md covering the cost formula, hour rounding, the Polar model, the fact that a wake buys at current prices, and the FX assumption (EUR/USD ≤ 1.19).
- **Strict-schema smoke test:** a CI check that reads Hetzner with strict response validation and warns, rather than fails, on schema drift.
- **Cheaper stable IP:** a retained Primary IP at €0.50 for a stable IP without wake-on-connect. This needs Alchemy to support `primaryIpv4` on Server.
- **Cookieless analytics:** marketing routes only, honouring DNT and GPC, with funnel counters kept server-side.
- **Docs polish:** edit links, a feedback widget, a changelog.
- **Lint and test hygiene:** turn on noFocusedTests, noSkippedTests and noConsole; add a skip budget and junit summaries.
- **Platform SMTP:** document that Hetzner blocks outbound 25/465 regardless of `GS_ALLOW_SMTP`, and that 587 is open.

## 4. Staged launch runbook

**Stage 0: account and model (14 days before launch)**
- Set up two projects, platform and customers, each with its own read/write token.
- File the limit-increase ticket (B5) and pay the first invoice.
- DNS: the platform zone stays in the platform project; delegate `play.<domain>` to the customer project (H6).
- Run `hetzner-preflight` and `check-unit-economics` until both are green, then create the Polar prices from the result.
- To prove the account can create servers, create and delete one cx23 in nbg1 and one CPX in hel1 by hand.
- Exit criteria: B1–B10 merged, CI green, legal text reviewed by counsel.

**Stage 1: control plane only**
- Deploy with:
  - `PLATFORM_LOCATION=nbg1`
  - `PLATFORM_SERVER_TYPE=cpx32`
  - `PLATFORM_SSH_ALLOWED_CIDRS` set to the operator/CI range
  - `ALCHEMY_STATE` on Postgres or with S3 backups
  - a separate `PROVISIONER_HCLOUD_TOKEN`
  - `RESEND_API_KEY`
- Then deploy the CustomerBase stack (shared firewalls and the golden snapshot).
- Checks:
  - `cloud-init status` reports done.
  - `bun --version` is 1.4.2.
  - Caddy and all units are active.
  - api.<domain>/health/ready, app.<domain> and docs.<domain> serve valid TLS.
  - A sign-up email arrives.
  - Web Docs links resolve to the docs site, not localhost.

**Stage 2: one waker (nbg1)**
- Set `PLATFORM_WAKER_LOCATIONS=nbg1` and `WAKER_TOKEN`, then redeploy.
- The waker shows up in the registry within 15 seconds.
- Check by hand that a Floating IP homed in hel1 or fsn1 can be assigned to this waker.

**Stage 3: one server per game in nbg1, on an internal account with billing in test mode**
- Pairs: Minecraft Java on Spark, Bedrock on Spark, TF2 on Ember, CS2 on Blaze with a GSLT. All with the static-IP add-on, plus one Spark server without it.
- For each server:
  - **(a) Create:** time create to agent connected, and read the cloud-init timings.
  - **(b) On the VM:**
    - `ip -4 addr` includes the Floating IP.
    - The `ALCHEMY-EGRESS` chain is jumped to from DOCKER-USER.
    - `curl ifconfig.me` from the container equals the Floating IP.
    - 169.254.169.254 and outbound :25 are blocked from the container.
  - **(c) From outside:**
    - Join through `<slug>.<zone>` and through the raw IP.
    - tcp/22 is closed to anyone but the control plane.
    - Steam `GetServersAtAddress` lists the Floating IP.
  - **(d) Hibernate:**
    - Write a marker file first.
    - The IP moves to the waker: Java MOTD says "Sleeping", Bedrock answers pings, A2S says "[Sleeping]".
    - Status pings do not wake the server.
  - **(e) Join to wake:** wake time p95 is under 90 seconds with the snapshot, and the marker file is intact.
  - **(f) Plan change while hibernated:** the Volume grows.
  - **(g) Destroy:** `hcloud ... list -l alchemy-game-cloud/slug=<slug>` shows nothing left over (shared firewalls excluded).
- Billing checks:
  - Usage mode bills 60 minutes for a 10-minute wake.
  - The static-IP meter runs.
  - A trial server stops at 12 hours.

**Stage 4: soak**
- Create 10 servers at once and run 3 hibernate/wake cycles on each.
- Record API calls per deploy (from `RateLimit-Remaining`), job failure classes and wake p95.
- Compare Firewall, Floating IP and Volume counts against the limits.
- Run the chaos and load suites against staging.

**Stage 5: other EU locations**
- Repeat Stage 3 for Minecraft Java only, in fsn1 and then hel1, depending on what the preflight shows is available.
- US and Singapore stay waitlist-only.

**Stage 6: go-live gates**
- A restore drill has passed.
- The abuse mailbox has an owner and on-call.
- The capacity gauge alerts at 80%.
- The status page is live, with a Hetzner status subscription.
- Support email and Discord are staffed.
- Existing Inferno/Titan customers have had 30 days' notice.
- Nightly CI has been green for 7 days.

**Launch:** EU only, Spark/Ember/Blaze/Colossus plus the Static IP add-on, the 12-hour trial behind verified email and Turnstile, and sold-out gating active.

## 5. v5 build round: parallel lanes (start after v4 merges)

**Lane 0: contract freeze (one short PR, first, owned by server).** Every shared change is optional or additive, so older clients still parse:
- plans.ts: `sellable`, `colossus`, the new prices and Volume sizes, `STATIC_IP_ADDON`, `COST_ASSUMPTIONS`, `POLAR_FEE`, `planMargin`, and the new `TRIAL` values.
- games.ts: `eula`, `requiredForPublicPlay`, `firstBootMinutes`, `volumeDataGb`.
- api.ts: `staticIp`, `acceptEula`, the availability DTO, the support and status fields in catalog features, and the new error codes `plan_not_sellable`, `capacity_unavailable`, `eula_required`, `not_sellable`.
- protocol.ts: `prepareShutdown`.
- `routeContracts` table and the `GS_FIREWALL_ID`, `GS_SERVER_TYPE`, `GS_IMAGE` stack env schema.

Once it merges, lanes 1–6 run in parallel. Each lane owns only the files listed for it.

| Lane | Owns | Items |
|---|---|---|
| **1. Agent** (`apps/agent`) | rpc.ts, runtime, config export | M1 (`prepareShutdown`, sync, umount), H1 agent side (`AGENT_PUBLIC_IPV4`, CS2 `+net_public_adr`), `game.pid` seam for e2e, logging pull duration and 429s, M6 agent bind-mounts (behind a flag) |
| **2. Infra + waker** (`packages/infra`, `apps/waker`) | game-server.ts, platform.ts, cloud-init.ts, new customer-base.ts | B4 shared firewalls, B8 docs Website + Caddy + email passthrough, H1 SNAT, H2 golden snapshot, H5 waker defaults and per-zone wakers, H6 DNS zone check, M2 netplan, M4 waker pps export, M11 boot contract test, `GS_SERVER_TYPE` and `GS_IMAGE` support, `hetzner-preflight.ts` |
| **3. Server + db + auth** (`apps/server`, `packages/db`, `packages/auth`) | provisioner, billing, routes, models | B1 server side (sellable checks, migration notices), B2 static IP and meter, B3 availability service and routes, wake capacity backoff, `provider_capacity` class, B5 gauge, B7 EULA check, B6 storing consent, H3 whole-hour metering and `vmCreatedAt`, H4 `check-unit-economics.ts`, H7 deletion and export, H13 SSH retry, M3 rate-limit budget, M4 quarantine route, M12 coverage gaps, USAGE minimum, trial `GS_STABLE_IP=false`, e2e seams (mail sink, private hosts, test route) |
| **4. Web** (`apps/web`) | app routes, components, .env.schema | B6 legal pages and consent checkbox, B7 EULA checkbox, B8 `NEXT_PUBLIC_DOCS_URL`, B10 GSLT warnings, B2 Static IP card and auto-wake gating, B3 sold-out and waitlist UI, M5 coming-soon regions, "billed per started hour" copy, H8 /support and "Get help", H9 SEO plus 404/error pages, H10 copy fixes, H7 Danger zone |
| **5. Clients + docs** (`apps/native`, `apps/extension`, `apps/fumadocs`, repo root docs) | content, mdx components, README/LICENSE etc. | Native and extension: `SELLABLE_PLAN_LIST`, consent notice, delete account (H7). Docs: B10 cs2.mdx, B7 Minecraft docs, H8 troubleshooting.mdx and support.mdx, M13 generated tables, M14 env reference, M15 v4 docs, M16 status links, M17 local dev (setup, seed, compose), M18 README, LICENSE, SECURITY, CONTRIBUTING, fumadocs .env.schema, ARCHITECTURE "Unit economics" |
| **6. e2e + CI** (new: `packages/testkit`, `apps/e2e`, `.github/workflows`, turbo/root scripts) | test infra only | B9 ci.yml and fail-closed Mongo/root, M10 testkit (moving `helpers/mongo.ts` with server-lane sign-off), H12 apps/e2e Playwright, H11 contract and authorization matrix tests, M9 clock injection (a joint PR with the server lane), M7 chaos and M8 load in a nightly workflow, docker-real agent test, env-docs check, nightly preflight and unit-economics jobs, docs/testing.md |

**Ops track (not code, start on day 0):**
- the Hetzner limit ticket
- Polar plan, prices and the subscriber notice emails
- counsel review of the legal text
- the abuse mailbox
- the status page account
- the license decision

**Dependencies between lanes:**
- Lane 6's e2e work needs the lane 3 seams. Stub them behind env vars first.
- Lane 3's B3 wake fallback reads from lane 2's `GS_SERVER_TYPE`.
- Lane 5's generated tables need Lane 0 merged.
- Everything else is independent.

**Exit for v5:** Stage 6 of the runbook is green.