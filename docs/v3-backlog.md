# Alchemy Game Cloud: v3 Backlog

I checked a few claims against the repo (read-only). Confirmed: `MAX_BACKUPS = 20` in apps/agent/src/backups.ts:21, `PLAN_LIST = Object.values(PLANS)` in packages/shared/src/plans.ts:161, and `hello.features: z.array(z.string()).optional()` in packages/shared/src/protocol.ts:364. I took the remaining audit claims as given.

**Merges.** I combined the 64 raw items into 44:
- Offsite backups and backup rotation became one item.
- Disk statfs and disk-low alerts were split: one item holds the agent work, the notifications item holds the delivery.
- Container caps, nosuid mounts, loopback ports and restore sanitising became one item.
- Alchemy state backup and Mongo DR became one item.
- Health checks, readiness and drain became one item.
- Agent IP binding and tunnel bounds became one item.
- Trusted origins, cookie cache and session TTL became one item.
- Mongo indexes, job-log churn and ProvisionJob TTL became one item.
- Plan sort, the "Recommended" badge and the price-vs-"Free" contradiction became one item.
- Focus rings, mobile nav and the skip link became one item.
- Kill in the overflow menu and the mobile header collapse became one item.
- Toasts, the status badge and the "live" chip became one item.
- The deploy wizard focus/URL item and the region step item became one item.
- The Getting-started card, the duplicate meters and the Connect guide became one item.

---

## 1. Must-do hardening (security / reliability)

### H1. Remove the public "changeme" RCON/join passwords on CS2 and TF2
- **Why:** The public RCON port (27015, open to 0.0.0.0/0) uses the image default `changeme`. Anyone on the internet can take over any new CS2 or TF2 server. TF2 also gets a guessable join password.
- **Components:** packages/shared/src/games.ts, apps/server/src/routes/servers.ts, apps/server/src/lib/runtime-config.ts, packages/db/src/variables.ts, migration script
- **Effort:** S
- **Spec:**
  - Add `generate?: "random32"` and `forceEmpty?: boolean` to the variable definition in games.ts. Set `generate` on `CS2_RCONPW` and `SRCDS_RCONPW`, and `forceEmpty` on `SRCDS_PW`.
  - On `POST /api/servers`, for every `generate` variable with no override, store `randomBytes(24).toString("base64url")` as a secret override.
  - `resolveGameEnv` passes `""` explicitly for `forceEmpty` keys.
  - `buildRuntimeConfig`: if a `generate` variable still resolves empty, inject `HMAC(serverSecret, serverId+key)`.
  - Throw if any resolved value is in `WEAK_SECRETS = ["changeme", ""]` for a game whose RCON port is public.
  - One-off migration for existing cs2/tf2 servers: set the password, then enqueue `config.apply` and restart.
  - Contract test in v2-contract.test.ts.

### H2. Harden the game container and host filesystem
- **Why:**
  - The container keeps Docker's default capabilities and has no `no-new-privileges`, no pids limit and no userns remap.
  - Container root can plant setuid files or device nodes on the Volume.
  - Restore runs `tar -x` as root and preserves modes.
  - Non-public ports such as RCON 25575 are bound on every interface.
- **Components:** apps/agent/src/runtime/docker.ts, apps/agent/src/volume.ts, apps/agent/src/backups.ts, apps/agent/src/owned.ts, packages/infra/src/cloud-init.ts, packages/shared/src/games.ts, packages/shared/src/protocol.ts, apps/server/src/lib/runtime-config.ts
- **Effort:** M
- **Spec:**
  - **Run args in `createAndStart`:**
    - `--cap-drop ALL`, plus `--cap-add` from a new catalog field `capAdd` (default `["CHOWN","SETUID","SETGID","DAC_OVERRIDE","FOWNER"]`)
    - `--security-opt no-new-privileges:true`
    - `--pids-limit ${game.pidsLimit ?? 2048}`
    - `--ulimit nofile=65536:65536`, `--ulimit nproc=4096`
    - `--tmpfs /tmp:rw,nosuid,nodev,size=512m`
    - `--network alchemy`, a user-defined bridge with ICC disabled that the agent creates if it is missing
  - **Port binding:** `GameRuntimeConfig.ports[]` gains `public: boolean`. Non-public ports publish as `127.0.0.1:p:p/proto`, and the RCON client connects to 127.0.0.1.
  - **Config hash:** include all of the flags above in `configHash`, so existing containers are recreated.
  - **Mounts:** at startup, volume.ts remounts the Volume `nosuid,nodev` and rewrites the fstab options. The backups dir is bind-mounted `noexec`.
  - **Restore:** run as the data owner via `spawnIdentity` with `--no-same-owner --no-same-permissions --delay-directory-restore`, then run the `sanitize` op with jail=dataDir.
  - **Backups:** create them with `--no-xattrs --no-acls`, skipping device and FIFO entries.
  - **userns-remap (phase 2, later):** needs a uid-mapping change in owner.ts. Ship the daemon.json setting behind `GS_USERNS_REMAP`. This round only writes `"no-new-privileges": true, "icc": false`.
  - **Tests:** the run args contain `--cap-drop ALL` and `no-new-privileges`, and restoring an archive that contains a setuid file and a char device produces neither.

### H3. Run agent reads with the game uid (fixes symlink-race host file disclosure)
- **Why:** `readText`, `readChunk`, `stat`, archive listing and the players lists read as root after a `realpath` check. Plugin code that swaps symlinks can leak `/opt/<unit>/env` (AGENT_TOKEN), `/etc/shadow` and similar files.
- **Components:** apps/agent/src/fs.ts, owned.ts, archive.ts, paths.ts, service.ts, players lists
- **Effort:** M
- **Spec:**
  - Add the ops `readText`, `readChunk`, `stat` and `list` to the owned helper protocol. Every FileManager read and every players-list read goes through it.
  - `listMembers` (`unzip -Z1`, `tar -tf`) runs via `spawnIdentity(scope.owner())`.
  - service.ts runs `chmod 600 /opt/<unit>/env` and `chmod 700 /opt/<unit>` on every start and asserts root ownership.
  - Regression test: a loop flips `dir` between a real directory and `symlink("/")` across 10k reads, and no read returns host content.

### H4. Restrict container egress and isolate the customer Hetzner project
- **Why:** A malicious plugin can reach 169.254.169.254 (user-data), host sshd through 172.17.0.1 and the whole internet (spam, DDoS, mining). Because Hetzner handles abuse per project, one bad tenant could get the whole platform locked.
- **Components:** packages/infra/src/cloud-init.ts, apps/agent/src/runtime/docker.ts (network name only), apps/fumadocs operations docs
- **Effort:** M
- **Spec:**
  - cloud-init installs an `alchemy-egress.service` (After=docker.service) that applies nftables rules in the DOCKER-USER chain for the `alchemy` bridge:
    - drop traffic to 169.254.0.0/16
    - drop traffic to the host's addresses (bridge gateway, public IPv4/IPv6, Floating IP) except established connections
    - drop tcp/25, 465 and 587 unless `GS_ALLOW_SMTP=1`
    - hashlimit new connections per source at 200/s with burst 1000, and log drops
  - Docs make a separate customer project (`PROVISIONER_HCLOUD_TOKEN`) mandatory. The server warns at boot when the provisioner and platform tokens are equal.

### H5. Pin images by digest and stop `curl | bash` at boot
- **Why:** Every catalog image is a third-party `:latest` tag, and VMs install Docker and Bun with `curl | sh`. One compromised upstream account would reach every customer VM.
- **Components:** packages/shared/src/games.ts, apps/agent/src/runtime/docker.ts, apps/agent/src/service.ts, packages/infra/src/cloud-init.ts, CI workflow
- **Effort:** M
- **Spec:**
  - `GameDefinition.image` becomes `repo@sha256:…`, with a new `imageTag` used only for display.
  - In production, `DockerDriver.install` refuses images without a digest and drops the "use cached image" fallback when the digests differ.
  - cloud-init installs Docker from Docker's apt repo with a pinned GPG fingerprint, and Bun from a pinned release zip with a SHASUMS check.
  - Remove the runtime `curl | bash` in `ensureBun`.
  - A weekly CI job resolves tags, opens a PR that bumps the digests, and runs a smoke test.
  - Later: a prebaked snapshot set via `GAME_SERVER_IMAGE`.

### H6. Disable or skip schedules when their creator loses permission
- **Why:** A removed collaborator's hourly `op attacker` schedule keeps running.
- **Components:** apps/server/src/scheduler/scheduler.ts, apps/server/src/routes/members.ts, packages/db/src/models/schedule.model.ts, apps/web schedules list
- **Effort:** S
- **Spec:**
  - Before every run (cron or manual), resolve the creator's current access. If `requiredStepPermissions(steps)` is no longer a subset of it:
    - set `lastRun = {status: "skipped", reason: "creator_lost_permission"}` and `enabled = false`
    - publish a `schedule` WS frame
  - Member DELETE, and PATCH when permissions shrink, disable the affected schedules immediately and log `schedules.disabled_on_revoke`.
  - The schedule DTO gains `createdBy {id, name}`, which the web shows.

### H7. Redact secrets from provisioning logs and gate the raw log
- **Why:** Raw `alchemy` CLI output (Hetzner and SSH errors) is streamed to every collaborator through a route with no permission check, and the child env holds HCLOUD_TOKEN and GS_AGENT_TOKEN.
- **Components:** apps/server/src/provisioner/job-log.ts, drivers/alchemy.ts, routes/servers.ts, packages/shared/src/api.ts
- **Effort:** S
- **Spec:**
  - `new JobLog({secrets})` receives the raw, URL-encoded and base64 forms of the agent token, HCLOUD tokens, DATABASE_URL, WAKER_TOKEN and ALCHEMY_STATE_URL.
  - `line()` replaces each occurrence with `[redacted]` before buffering, persisting or publishing.
  - `GET /jobs` returns `JobSummary` (no log) to any member.
  - `GET /jobs/:jobId` returns the full log and requires the `settings` permission or ownership (this is also part of H8).
  - The WS `logAppend` frame goes only to `settings` holders.
  - Unit test: a line containing the token never reaches persist or publish.

### H8. Mongo index order, job-log write churn, ProvisionJob retention
- **Why:**
  - `useSortedKeys` alphabetised compound index keys, so the queue poll, the 5 s dashboard query and other per-server queries scan the collection.
  - The job log `$set`s up to 256 KB every 500 ms and copies the string on every line, which is quadratic.
  - ProvisionJob has no TTL, so it grows by roughly 500 MB a day at 1,000 servers.
- **Components:** packages/db/src/models/{provision-job,activity-log,game-server,usage-record,installed-mod}.model.ts, packages/db/src/index.ts, biome.json, apps/server/src/provisioner/{job-log,worker,queue}.ts, apps/server/src/scheduler/steps.ts, apps/server/src/routes/servers.ts, apps/web jobs-timeline.tsx
- **Effort:** M
- **Spec:**
  - **Biome:** an override for `packages/db/src/models/**` that sets `useSortedKeys: "off"`.
  - **Indexes:**

    | Model | Indexes |
    |---|---|
    | ProvisionJob | `{status:1, createdAt:1}`, `{serverId:1, createdAt:-1}`, `{status:1, lockedAt:1}`, TTL `{finishedAt:1}` 30 d with partial filter `status ∈ {succeeded, canceled}`, and a second TTL on a `failedExpiresAt` field set at 90 d |
    | ActivityLog | `{serverId:1, createdAt:-1}` |
    | GameServer | `{userId:1, createdAt:-1}`, `{location:1, status:1, wakerServerId:1}` |
    | UsageRecord | `{userId:1, periodStart:-1}`, `{status:1, nextAttemptAt:1}` |
    | InstalledModRecord | `{serverId:1, path:1}`, unique |

  - **Obsolete indexes:** replace `OBSOLETE_USAGE_RECORD_INDEXES` with a per-model `OBSOLETE_INDEXES` map that `syncIndexes` drops.
  - **JobLog:**
    - keep the log as a line ring with a running byte count
    - flush to Mongo at most every 4 s, plus once on finish
    - persist `logTail` (the last 4 KB) alongside `log`
  - **Queries:** `waitForJobs`, `enqueue` and the pending checks use `.select("-log").lean()`. `/jobs` projects `{log:0}`.
  - **Web:** fetch the full log only for the expanded job and use WS `logAppend` for the live tail.
  - **Test:** `.explain()` on `queue.list`, `claimNext` and `listAccessibleServers` shows IXSCAN with no SORT stage (mongodb-memory-server).

### H9. Backup rotation, free-space pre-check, cheap disk stats and low-disk events
- **Why:**
  - A daily backup schedule fails on day 21 (`MAX_BACKUPS = 20`, no rotation).
  - `tar` can fill the Volume and crash the game.
  - `du` every 60 s adds heavy I/O.
  - Nothing warns anyone before the disk is full.
- **Components:** apps/agent/src/{backups,stats}.ts, packages/shared/src/{schedules,protocol}.ts, apps/server/src/scheduler/steps.ts, apps/server/src/tunnel/agent-hooks.ts
- **Effort:** M
- **Spec:**
  - **Rotation:**
    - the schedule `backup` step gains `keepLast?: 1..20`
    - the `backup.create` RPC gains `scheduleId?`, stored in the backup metadata
    - after the step, the scheduler runs `backup.list` and deletes the oldest backups with the same `scheduleId` beyond `keepLast`
  - **Free-space pre-check:** the agent requires `freeBytes ≥ max(lastBackupSize × 1.2, 10% of the Volume)` before `tar`, and otherwise fails with `too_large`.
  - **Disk stats:** `diskUsedBytes = (blocks − bfree) × bsize` from statfs. `du` runs only on demand, or every 30 min under `nice -n 19 ionice -c3`.
  - **Disk events:** a new agent event `{type: "disk", usedPct, level: 85|95|98}`, sent on threshold crossings with hysteresis. At 98% the agent refuses uploads, extracts and backups with `disk_full`.
  - **Feature flag:** `hello.features` includes `"disk-events"`.
  - **Control plane:** logs `server.disk_low` activity and publishes a WS frame. Notification delivery is handled in F1.

### H10. Tunnel hardening: bounded frames, rate limits, IP binding
- **Why:**
  - A VM-root attacker can stream 16 MB frames and flood the shared API.
  - The tunnel and waker auth endpoints have no limiter.
  - A stolen token works from any IP and replaces the real tunnel.
- **Components:** packages/shared/src/protocol.ts, apps/server/src/tunnel/{hub,route}.ts, apps/server/src/index.ts, apps/server/src/routes/waker.ts, apps/server/src/lib/rate-limit.ts, apps/server/src/tunnel/agent-hooks.ts
- **Effort:** S
- **Spec:**
  - **Schema bounds:** `.max()` on every string (console line 4096, names 64, errors 1024, hostname 253) and every array (console 500, players 500). `publicIpv4` and `publicIpv6` use `z.ipv4()` / `z.ipv6()`.
  - **Payload limit:** 2 MiB on the agent route.
  - **Rate limit:** a per-connection token bucket at 50 msg/s and 4 MiB/s. Sustained violation closes with `CLOSE_PROTOCOL`, marks the server unreachable and logs a warning.
  - **Event backlog:** cap `pendingEvents` by bytes.
  - **Auth limiter:** a per-IP limit on 401s at `/agent/v1/connect` and `/internal/waker` (10/min, then 429).
  - **IP binding:** with `AGENT_IP_BINDING=true`, the remote IP (trusted X-Forwarded-For only from 127.0.0.1) must match the recorded serverIpv4, the IPv6 /64 or the Floating IP. A replacement from a non-matching IP is rejected while the current tunnel is healthy.

### H11. Multi-instance-safe, lossless usage metering
- **Why:**
  - Two instances, or an overlap during restart, double-bill.
  - A restart drops up to 5 minutes per running server, and an outage drops all of its minutes.
  - Both errors reach Polar invoices.
- **Components:** apps/server/src/billing/usage.ts, packages/db/src/models/game-server.model.ts, new `platform_locks` collection
- **Effort:** M
- **Spec:**
  - Add `billing.meteredThrough: Date`, initialised when the server enters a billed state.
  - Each tick computes `minutes = floor((now − meteredThrough) / 60 s)`, capped at `REPORT_WINDOW_MS`, and splits them across hour buckets.
  - A `bulkWrite` applies `$inc` and the `meteredThrough` advance with the filter `{_id, "billing.meteredThrough": prev}`. The bucket `$inc` runs only for docs whose advance succeeded (two-phase: claim the advance first, then increment).
  - `report()` runs under the lease `platform_locks {_id: "usage", lockedBy, lockedUntil}`.
  - Tests: two meters in parallel bill exactly once, and a restart gap is billed.

### H12. Real readiness, graceful drain, alerting
- **Why:**
  - `/health` is always `ok`.
  - A SIGTERM during a release kills `alchemy deploy` mid-apply, which leaves orphaned resources.
  - No logs are shipped off the control VM.
- **Components:** apps/server/src/{app,index}.ts, provisioner/worker.ts, scheduler/scheduler.ts, packages/infra/src/platform-supervisor.ts, packages/infra/src/platform.ts, apps/waker/src (health endpoint)
- **Effort:** M
- **Spec:**
  - **`/health/live`:** reports that the process is up.
  - **`/health/ready`:**
    - Mongo ping with a 2 s timeout
    - `provisioner {running, queued, oldestQueuedAgeSec, lastTickAt}`
    - `scheduler {lastTickAt}`
    - `usage {pendingOlderThan1h}`
    - `wakers {[location]: lastSeenAgeSec}`
    - `agents {connected, unreachable}`
    - `draining`
    - `state {kind, lastBackupAt}`
    - `agentsOutdated` (from F4)
    - returns 503 if Mongo is down or any loop's tick is older than 3× its interval
  - **Drain:** `worker.drain(PROVISIONER_DRAIN_MS = 20 min)` stops claiming, waits for running jobs, then aborts. `index.ts` calls it on SIGTERM.
  - **Supervisor:** sets `TimeoutStopSec = drain + 60 s`, deploys into `/mnt/platform/releases/<sha>` behind a `current` symlink, and keeps `.alchemy` in a shared dir.
  - **Log drain:** evlog uses `EVLOG_*` in production.
  - **Waker:** a `GET /healthz` endpoint.

### H13. Control-plane disaster recovery (Alchemy state and Mongo)
- **Why:**
  - All customer stack state is local JSON on one unbacked Volume, and the docs' Volume-snapshot advice appears unworkable on Hetzner.
  - Mongo has no backups.
  - Losing either orphans the fleet.
- **Components:** packages/infra/src/{state,platform,platform-supervisor}.ts, apps/fumadocs/content/docs/self-hosting/operations.mdx, scripts
- **Effort:** M
- **Spec:**
  - Document `ALCHEMY_STATE=postgres` as the production default, and add `scripts/migrate-state.ts` (local to Postgres).
  - When `PLATFORM_BACKUP_S3_*` is set, the supervisor installs systemd timers:
    - `restic backup .alchemy .alchemy-local` hourly, keeping 7 daily and 4 weekly
    - `mongodump --archive --gzip | restic` nightly, skipped when `MONGO_HAS_PITR=1`
  - Each timer writes `platform_meta.lastBackupAt.{state, mongo}`, which `/health/ready` reports. The API warns at boot when state is local and no backup is younger than 24 h.
  - DR runbook with RPO/RTO and a quarterly restore-drill script.

### H14. Auth hardening
- **Why:**
  - Production trusts `http://localhost:8081` and `exp://`.
  - Cookies use `SameSite=None`.
  - Email verification is off when there is no mailer.
  - Every request hits Mongo for the session, and sessions are never TTL'd.
- **Components:** packages/auth/src/index.ts, packages/db/src/models/auth.model.ts, apps/server/src/{env,services/session}.ts
- **Effort:** S
- **Spec:**
  - Add the dev origins only when `NODE_ENV !== "production"`, and configure native schemes via `NATIVE_APP_ORIGINS`.
  - `SameSite=Lax`.
  - In production, refuse to boot without `sendVerificationEmail`, and set `requireEmailVerification: true`.
  - `rateLimit: {enabled: true, storage: "database"}`.
  - `session.cookieCache {enabled: true, maxAge: 300}`. Billing, delete and member routes use `disableCookieCache: true`.
  - TTL indexes on `session.expiresAt` and `verification.expiresAt`.

### H15. Spurious wake protection for the waker
- **Why:** Internet scanners or spoofed RakNet datagrams can keep servers awake 24/7, billing the customer or costing the platform.
- **Components:** packages/shared/src/waker.ts, apps/waker/src/protocols/{minecraft-java,raknet}.ts, apps/server/src/routes/waker.ts, GameServer model
- **Effort:** M
- **Spec:**
  - **Wake request:** `WakeRequest` gains `username?`, which the Java waker sends.
  - **Control-plane gate:** new setting `wakePolicy: "anyone" | "known"`, default `known` for Minecraft Java. `known` wakes only for names in the whitelist, ops or the persisted recent-players set.
  - **Wake budget:**
    - a daily budget (default 24)
    - `spuriousWakes` (a wake with no player within 10 min) triggers exponential backoff
    - the limiter is persisted in Mongo
  - **Bedrock:** complete OpenConnectionReply1/2 with a cookie before waking (phase 2).

---

## 2. High-impact features

### F1. Event notifications (Discord, Slack, webhook, email; later push)
- **Why:** Crashes, crash loops, failed backups and schedules, and a low disk are invisible unless someone has the panel open.
- **Components:** packages/shared/src/notifications.ts (new), packages/db (NotificationChannel, notification_outbox), apps/server (notifier, routes), apps/web (Settings > Notifications), apps/native (push, later)
- **Effort:** M
- **Spec:**
  - **Model:** `NotificationChannel {serverId|null, ownerId, kind: "discord"|"slack"|"webhook"|"email", target (encrypted), events[], enabled, lastError, failCount}`.
  - **Events in v1:** `server.crashed`, `server.crash_loop`, `server.woke`, `server.hibernated`, `backup.failed`, `schedule.failed`, `disk.low`, `billing.payment_failed`.
  - **Delivery:** a notifier subscribes to the bus and lifecycle hooks, writes an outbox, and delivers with retries using the same pattern as the usage outbox.
  - **Payloads:**
    - Discord: embeds with a colour per severity
    - webhook: HMAC-signed `X-Alchemy-Signature: t=…,v1=hex(hmac_sha256(secret, t.body))`
  - **Failures:** auto-disable after 10 failures and email the owner.
  - **Routes:** CRUD `/api/servers/:id/notifications` and `POST …/:nid/test` [settings].

### F2. Offsite backups to S3-compatible Object Storage
- **Why:** Backups share the world's Volume, so losing the Volume loses both. They also use the customer's paid disk and cannot be listed while the server is hibernated.
- **Components:** agent, server, shared, db, infra, web
- **Effort:** M–L
- **Spec:**
  - **Upload:**
    - the control plane runs CreateMultipartUpload and presigns part URLs (aws4fetch, `BACKUP_S3_*`)
    - RPC `backup.upload {id, parts: [{partNumber, url}]}`
    - the agent PUTs the parts and returns ETags, and the server completes the upload
  - **Record:** `BackupRecord {serverId, name, sizeBytes, location: "local"|"remote"|"both", s3Key, scheduleId?, checksum, createdBy}`. `GET /backups` merges agent-local and DB records and works while hibernated.
  - **Restore:** a presigned GET passed to `fs.pull`, with the bucket host added to the allowlist.
  - **Download:** `GET /backups/:id/download` returns a 302 to a presigned URL.
  - **Plans:** `backupSlots` and `backupRetentionDays`, plus a nightly expiry sweep.
  - **Dependency:** shares its presign helper with demos (L4) and migration (L6).

### F3. Personal API keys and an OpenAPI document
- **Why:** Users cannot script restarts or backups, or build bots. Several later items (Discord bot, Match API) depend on this.
- **Components:** packages/auth, apps/server (middleware, access.ts), packages/shared/api.ts, apps/web, apps/fumadocs
- **Effort:** M
- **Spec:**
  - **Keys:** Better Auth `apiKey` plugin with prefix `agc_`, hashed storage, expiry and its built-in rate limit.
  - **Scope:** a key carries `{serverIds[] | "*", permissions[]}`, intersected with the user's live membership in access.ts. Billing and delete are excluded unless `ownerKey`.
  - **Activity:** ActivityLog entries record `actorType: "api_key"` and `keyId`.
  - **OpenAPI:** generated with `@hono/zod-openapi` and served at `/api/openapi.json`, rendered with fumadocs-openapi.
  - **WebSocket:** `POST /api/ws-ticket` for WS auth.
  - **Web:** Account > API keys (create once, last used, revoke).

### F4. Fleet agent visibility and redeploy-all
- **Why:** Agent versions are not stored, so running servers stay on old code indefinitely and routes answer `409 agent_outdated`.
- **Components:** packages/db game-server.model.ts, apps/server (agent-hooks, an admin route, queue priority), packages/infra (agent-bundle build id and bundle cache)
- **Effort:** M
- **Spec:**
  - **Persistence:** `onHello` stores `agent {version, buildId, features, protocolVersion, connectedAt}`, with an index on `agent.buildId`.
  - **Build id:** `buildBunBundle` defines `AGENT_BUILD_ID` (the git SHA) and caches the bundle by hash under `$ALCHEMY_BUNDLE_CACHE` with atomic rename. Bundling is skipped when `GS_RUNNING=false`.
  - **Queue:** `ProvisionJob.priority` (wake/deploy = 0, hibernate = 1, fleet = 2) and queue sort `{priority: 1, createdAt: 1}`.
  - **Rollout:** `POST /internal/admin/fleet/redeploy {selector, batchSize, canaryPercent}` staggers `runAfter` and halts when batch failures exceed X%.
  - **Concurrency:** `PROVISIONER_GLOBAL_CONCURRENCY` via a `provisioner_slots` lease doc, and Hetzner 429s pause claiming globally (`hetznerBackoffUntil`). This absorbs the "global concurrency" audit item.

### F5. Vanity subdomains and custom domains (plus SRV)
- **Components:** infra (`GS_HOSTNAME_LABEL`, SRV RecordSet), server (verifier job, routes), db, shared, web
- **Effort:** M
- **Spec:**
  - `subdomain`, unique and checked against a reserved list.
  - `customDomains[] {host, status, verifyToken}`.
  - A DNS-only redeploy when the label changes.
  - The verifier uses `resolveTxt` on `_alchemy-verify.<host>` and `resolveCname`.
  - `PATCH /api/servers/:id {subdomain}` and `POST/DELETE /domains` [settings].
  - A live availability check (`GET /api/subdomains/:label/available`).

### F6. One-click modpacks: CurseForge, FTB, Hangar/Spiget plugins
- **Effort:** M
- **Spec:**
  - itzg `TYPE=AUTO_CURSEFORGE` / `FTBA`, with `CF_API_KEY` injected server-side and never shown to users.
  - A `/modpacks/search?source=` proxy with an LRU cache returning a unified `ModpackHit` DTO.
  - Preflight: the pack's RAM against the plan, and disk.
  - An automatic backup, then reinstall.
  - Hangar and Spiget as plugin sources, with their CDNs added to the allowlist.

### F7. Safe software and version switcher
- **Effort:** M
- **Spec:**
  - A `/api/catalog/minecraft/versions?type=` proxy, cached for 1 h.
  - A wizard with a downgrade warning (last-run version from logs or level.dat) and a mod-compatibility check.
  - An automatic backup, then apply and restart.
  - The game switch (`POST /game`, `validateGameChange`) is deferred to Later.

### F8. World management
- **Effort:** M
- **Spec:**
  - Agent RPCs: `world.list`, `world.activate`, `world.reset {seed?}` and `world.import` (nested-root detection, conversion to Paper's split layout, `.mcworld`).
  - Download goes through `fs.compress` and `/files/download`.
  - `/api/servers/:id/worlds`.
  - A Worlds tab in the web app.

### F9. SFTP
- **Effort:** M
- **Spec:**
  - An `ssh2` server in the agent on 2022, with a firewall port behind a plan setting.
  - Username `<userShortId>.<slug>`.
  - Auth via an `sftp.auth` tunnel request to the control plane.
  - Every operation goes through paths.ts and the owned helper (depends on H3).
  - Feature flag `sftp`.

### F10. Free trial / free sleeping tier
- **Effort:** M
- **Spec:**
  - A `trial` plan and `freeHoursRemaining`, decremented by metering (depends on H11).
  - The waker gate refuses wakes at 0.
  - Turnstile, verified email, aggressive auto-hibernate and a delete after 30 days of inactivity.

### F11. Metrics history and analytics
- **Effort:** S–M
- **Spec:**
  - A time-series `server_metrics` collection with one sample per minute per server and a TTL by plan.
  - `GET /metrics?range=&series=`.
  - Charts, an upgrade-suggestion banner and a suggested hibernate schedule.

### F12. Public status page, badge and query API
- **Effort:** S
- **Spec:**
  - `GET /api/public/servers/:label` and `badge.svg`, served from the cache, rate-limited by IP and cacheable for 15–30 s.
  - `/s/[label]` in the web app.
  - "Wake now" behind Turnstile.

### F13. Extra port allocations (Geyser, Simple Voice Chat, BlueMap)
- **Effort:** S
- **Spec:**
  - `extraPorts[]`, which feeds `GS_EXTRA_PORTS`, the firewall and `-p` in docker run.
  - UI presets.

---

## 3. UX / a11y polish

### U1. Plan presentation: sort by price, one recommended plan per game, honest "Free in beta"
- **Components:** shared/plans.ts, plans.test.ts, shared/games.ts, web plan-cards, pricing, deploy-steps, deploy-summary, settings/plan-card
- **Effort:** S
- **Spec:**
  - Sort `PLAN_LIST` with `toSorted` by `priceMonthlyCents`, with a test for ascending order.
  - `GameDefinition.recommendedPlan: PlanId`. The star badge shows only on that plan, which is preselected.
  - POPULAR moves to the middle tier.
  - When `billingMode === "free"`, the price is struck through and shown with "Free during beta" and "No card required…".

### U2. Global keyboard and screen-reader basics
- **Effort:** S
- **Spec:**
  - `--ring` becomes `oklch(1 0 0 / 75%)` in dark mode and `oklch(0.35 0 0)` in light mode.
  - Buttons and inputs use `focus-visible:ring-2 ring-ring ring-offset-2 ring-offset-background`.
  - NAV_LINK gets a focus style, and the bare `outline-none` on the trigger is removed.
  - The mobile Sheet becomes controlled and closes on a `pathname` change.
  - `aria-current="page"` on nav links, and "(opens in a new tab)" on the Docs links.
  - A skip link targeting `<main id="main" tabIndex={-1}>`.

### U3. Power controls and mobile panel header
- **Effort:** M
- **Spec:**
  - Visible buttons: Start, or Restart + Stop.
  - A `…` menu holds "Hibernate (scale to zero)" with a description, then a separator, then "Force kill" (destructive), keeping the existing AlertDialogs.
  - Below `sm`, meta collapses to one line, LiveMeters show only on Overview, PanelNav is `sticky top-14 z-30 bg-background`, and the header uses a solid `bg-background` below `md`.

### U4. Feedback: toasts, status announcements, the live chip
- **Effort:** S
- **Spec:**
  - Toaster at bottom-right on desktop and bottom-center on mobile.
  - `toast.promise` resolves when the socket reports `powerState === running`.
  - ServerStatusBadge gets `role="status" aria-live="polite"`.
  - Remove the "live" chip while connected and show only "Reconnecting…".
  - The informational "Changing plan…" alert uses `role="status"`.

### U5. Console accessibility
- **Effort:** S–M
- **Spec:**
  - A `screenReaderMode` toggle, persisted.
  - `role="log"` with an aria-label on the container.
  - A live region for the connection state.
  - A local echo of `> cmd` and a check icon on the chip.
  - A shorter placeholder, and `aria-keyshortcuts`.

### U6. Inline auth errors
- **Effort:** S
- **Spec:**
  - A `formError` state rendered in a `role="alert"` box above the submit button.
  - Focus moves to the first invalid field.
  - AuthField gets a `hint` prop wired to `aria-describedby`, plus a password show/hide toggle.
  - A "Forgot password?" link if reset is configured.

### U7. Deploy wizard flow: focus, sticky CTA, URL state, region step
- **Effort:** M
- **Spec:**
  - The step `h2` gets `tabIndex={-1}` and is focused on step change, with reduced-motion-aware scrolling.
  - A sticky mobile summary bar with Continue/Deploy.
  - `step`, `location` and `name` sync to search params.
  - Available regions are listed first, unavailable ones are grouped with a "Switch plan" link, and ChoiceCard gets a `disabledReason` wired to `aria-describedby` (no opacity dimming).

### U8. Overview first run: Getting-started checklist, Connect card, no duplicate meters
- **Effort:** M
- **Spec:**
  - A GettingStartedCard with 6 auto-checked steps, dismissable via localStorage.
  - JobsTimeline collapses when the latest job succeeded and is renamed "Deployments".
  - A large address field; `:25565` is hidden when it is the default; Bedrock gets separate address and port fields; CS2 and TF2 show `connect <addr>`.
  - A "Waiting for your first player…" row.
  - Header meters are hidden on Overview.
  - Charts show "Collecting data…" when there are fewer than 3 samples.

### U9. Copy consistency
- **Effort:** S
- **Spec:**
  - The game list is built from GAME_LIST.
  - One shared `READY_IN` constant for setup timing.
  - No Hetzner jargon in customer copy.
  - Stage and server ID move into an "Advanced" row.

### U10. Dashboard
- **Effort:** M
- **Spec:**
  - One primary CTA.
  - Search and status filters in the URL.
  - A summary strip (running, hibernated, estimated cost).
  - The card footer shows players or "wakes on join".
  - Adaptive polling: 5 s only while a server is transitional, otherwise 60 s, and `refetchIntervalInBackground: false`. This absorbs the polling item.
  - Players and Activity tabs stop polling while the socket is connected.

### U11. Typed-name delete confirmation
- **Effort:** S
- **Spec:**
  - The confirmation sits in a form, so Enter submits.
  - `autoFocus` on the input, with `spellCheck={false}`.
  - Consequences listed as bullets with real counts.
  - The same Enter-to-submit pattern in the rename and new-folder dialogs.

---

## 4. Later

| # | Item | Effort |
|---|---|---|
| L1 | Split the provisioner from the internet-facing API. Run the API unprivileged with systemd sandboxing, and envelope-encrypt state | L |
| L2 | Remove the single-instance assumptions: bus fan-out via change streams, an RPC hop, Redis/Mongo rate limits and upload slots, `startAfterWake` moved into job context | L |
| L3 | Zero-downtime secret rotation: `WAKER_TOKEN_PREVIOUS`, a `token.rotate` agent RPC, HCLOUD rotation docs | M |
| L4 | CS2/TF2 match mode: framework installs, GOTV demos to S3, Match API (needs F2 and F3) | L |
| L5 | SSH host-key pinning for Alchemy deploys (needs an upstream Alchemy option; use an ssh-keyscan check until then) | M |
| L6 | Region latency probe in the wizard (S; can ship early using Hetzner speed hosts) and region migration (needs F2 and F5) | S + L |
| L7 | Discord bot via HTTP interactions (needs F1 and F3) | M |
| L8 | Account security: 2FA, sessions list, account-wide audit log with CSV export, `actorType`/IP/UA on ActivityLog | S–M |
| L9 | Managed MariaDB sidecar add-on | M |
| L10 | Clone a server and save templates (needs F2) | M |
| L11 | Referral credits and promo codes | S |
| L12 | Platform status page, uptime history, DDoS/SLA docs | S |
| L13 | Prometheus-style `/internal/metrics`, including wake-to-ready time | M |
| L14 | Bound and evict per-server bus caches on hibernate; use a true circular buffer | S |
| L15 | `fs.pull` DNS-pinned fetch and a self-IP blocklist | S |
| L16 | Permission risk labels, an owner checklist on member removal, and a `players.op` permission | M |
| L17 | Real game art and a "See the panel" landing section | M |
| L18 | Game switcher (from F7) | M |

---

## v3 round: 14 items, built in parallel

**Selection rule:** after the architect lands the shared contract, every item can be built without one engineer waiting on another. Items that need new infrastructure (S3, a broker, upstream Alchemy changes) are left out.

**Selected:** H1, H2, H3, H4, H5, H6, H7, H8, H9, H10, H11, H12, H14, U1, plus the web a11y bundle (U2, U3, U4, U6, U7, U11) and a slim F1 (notifications v1: Discord, webhook and email).

### Step 0: shared contract additions (architect, lands first)

**`packages/shared/src/protocol.ts`**
- `.max()` bounds on every string and array; `z.ipv4()` / `z.ipv6()` for `publicIpv4` / `publicIpv6` (H10).
- `GameRuntimeConfig.ports[].public: boolean`, plus a new `container {capAdd: string[], pidsLimit: number}` (H2).
- New agent event `DiskEventSchema = {type: "disk", usedPct: number, level: 85|95|98}` (H9).
- `backup.create` params gain `scheduleId?: string` and `BackupInfo` gains `scheduleId?` (H9).
- Error code `disk_full` (H9).
- New `AGENT_FEATURES` constants: `"disk-events"`, `"owned-reads"`, `"hardened-runtime"`.
- Export `AGENT_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024`.

**`packages/shared/src/games.ts`**
- Variable field `generate?: "random32"`, `forceEmpty?: boolean`; `WEAK_SECRETS` (H1).
- Game fields `imageTag`, `image` as a digest (`repo@sha256:…`), `capAdd?`, `pidsLimit?`, `recommendedPlan: PlanId` (H1, H2, H5, U1).
- Digests are filled in by the infra engineer's CI script; the architect commits placeholders plus the type.

**`packages/shared/src/schedules.ts`**
- The backup step gains `keepLast?: number` (1–20) (H9).

**`packages/shared/src/plans.ts`**
- `PLAN_LIST` sorted by price, plus a test (U1).

**`packages/shared/src/api.ts`**
- `JobSummaryDto {id, action, status, attempts, createdAt, startedAt, finishedAt, errorClass?, logTail?}` and `JobDetailDto = JobSummaryDto & {log}` (H7, H8).
- `ScheduleDto.createdBy {id, name}`; `lastRun.reason?` including `"creator_lost_permission"` (H6).
- `HealthReadyDto` (H12).
- Notification DTOs (F1).

**`packages/shared/src/notifications.ts`** (new)
- `NOTIFICATION_EVENTS` (v1 list, as const), `NotificationKind = "discord"|"slack"|"webhook"|"email"`, `NotificationChannelInput` zod schema, `SIGNATURE_HEADER = "X-Alchemy-Signature"` and its format.

**`packages/shared/src/waker.ts`**
- `WakeRequest.username?` only, so the waker work in H15 can start; its server gating comes later.

### Agent engineer (apps/agent)
1. **H2 runtime part:** cap-drop and cap-add, no-new-privileges, pids limit, ulimits, tmpfs and the `alchemy` network in docker.ts, all in `configHash`. Bind non-public ports to loopback and point the RCON client at 127.0.0.1. Remount the Volume nosuid,nodev and mount backups noexec. Restore as the data owner, then sanitize. Create backups with `--no-xattrs --no-acls`. Advertise `hardened-runtime`.
2. **H3:** move all reads into the owned helper, run archive listing with the game uid, chmod the env file, and add the race regression test. Advertise `owned-reads`.
3. **H5 agent part:** refuse digest-less images in production, drop the cached-image fallback, and remove the `curl | bash` in `ensureBun`.
4. **H9 agent part:** `scheduleId` in backup metadata, the free-space pre-check, statfs-based disk usage, `du` on demand only under nice/ionice, disk threshold events, and refusing work at 98% with `disk_full`. Advertise `disk-events`.

### Infra + waker engineer (packages/infra, apps/waker)
1. **H4:** cloud-init nftables `alchemy-egress.service` (metadata, host addresses, SMTP, hashlimit), plus `GS_ALLOW_SMTP`.
2. **H2 host part:** daemon.json gets `no-new-privileges: true` and `icc: false`; add a `GS_USERNS_REMAP` flag that stays off.
3. **H5:** Docker from the apt repo with a pinned GPG fingerprint, Bun from a pinned zip with a SHASUMS check, and `scripts/resolve-image-digests.ts` with a weekly CI workflow that fills the digests in games.ts.
4. **H12 supervisor part:** `TimeoutStopSec`, the release directory with a `current` symlink and a shared `.alchemy`, evlog drain env, and a waker `GET /healthz`.
5. **H13 (infra only):** the restic and mongodump timers behind `PLATFORM_BACKUP_S3_*` that write `platform_meta.lastBackupAt`, plus `scripts/migrate-state.ts`.
6. **F4 bundle part:** cache the agent bundle by hash, define `AGENT_BUILD_ID`, and skip bundling when `GS_RUNNING=false`. This needs no contract change.

### Server + db + auth engineer (apps/server, packages/db, packages/auth)
1. **H1:** generate passwords at create time, the runtime-config fallback and the weak-secret assertion, plus the cs2/tf2 migration script.
2. **H6:** the scheduler permission re-check, disabling schedules on member revoke, and `createdBy` in the DTO.
3. **H7 and H8:** JobLog redaction and the line ring with a 4 s flush and `logTail`; `GET /jobs` returns summaries and `GET /jobs/:jobId` returns detail [settings]; the index rewrite, the `useSortedKeys` override, the obsolete-index map, both TTLs, `.select("-log")`, and the explain tests.
4. **H9 server part:** `keepLast` rotation in steps.ts, and the `disk` event handler (activity entry plus WS frame).
5. **H10:** payload limit, per-connection bucket, byte-capped backlog, auth 401 limiter, and `AGENT_IP_BINDING`.
6. **H11:** `meteredThrough` metering and the `platform_locks` lease.
7. **H12 server part:** `/health/live` and `/health/ready`, `worker.drain()`, and the `draining` flag.
8. **H14:** auth config hardening, cookie cache and the session/verification TTL indexes.
9. **F1 v1:** the NotificationChannel model and outbox, a notifier on the bus (crash, crash loop, woke, hibernated, backup and schedule failures, disk low), Discord, HMAC webhook and Resend email delivery, auto-disable, and the CRUD and test routes.

### Web engineer (apps/web, packages/ui)
1. **U1:** sorted plans, the `recommendedPlan` badge and preselection, POPULAR on the middle tier, and the free-mode price treatment.
2. **U2:** focus rings in packages/ui, the header nav fixes, and the skip link.
3. **U3, U4, U6, U11:** the power overflow menu and mobile header, toast position and `toast.promise`, live regions and chip removal, inline auth errors and the password toggle, and the delete form.
4. **U7:** the deploy wizard focus, sticky mobile bar, URL state and region step.
5. **H7, H8, H6 UI:** JobsTimeline shows `JobSummaryDto` and `logTail`, fetches detail only when a job is expanded (404/403 means "Log available to admins"), and collapses on success. The schedule list shows the creator and the "Disabled: creator lost permission" state. The schedule editor gets a `keepLast` field.
6. **F1 UI:** a Settings > Notifications section (add a channel, choose events, send a test, show the last error). A low-disk banner driven by the `disk` WS frame.
7. Adaptive dashboard polling (from U10), a small change with no contract impact.

### Clients + docs engineer (apps/fumadocs, apps/native, apps/extension)
1. Operations docs:
   - a separate customer Hetzner project is required
   - correct the Volume-snapshot claim
   - the DR runbook (Mongo, then state, then platform deploy, then agents reconnect)
   - `PLATFORM_BACKUP_S3_*`, `PROVISIONER_DRAIN_MS`, `AGENT_IP_BINDING`, `GS_ALLOW_SMTP`
   - the image-digest bump process
   - ProvisionJob retention
2. Security docs page: the container sandbox model, egress rules, RCON passwords (where to find them), and collaborator permission equivalences (the documentation part of L16).
3. Notifications docs: event list, Discord setup, and webhook signature verification with a code sample.
4. Native and extension: render `JobSummaryDto` (no raw log), handle the `disk` frame in the native server screen, and show plans in price order with the recommended plan. All of these use only the shared types.

### Sequencing and risk notes
- **Order:** the contract PR lands first. The agent, server and web engineers all depend on it, but on nothing else.
- **Backwards compatibility:**
  - H2 and H9 are feature-flagged through `hello.features`, so the server handles old agents.
  - The server only expects `disk` events when `"disk-events"` is advertised.
  - H1 migration and H8 index drops run as idempotent boot or scripted steps. Index drops must run after the new indexes are built: `syncIndexes`, then drop obsolete.
- **Out of this round:**
  - F2 (offsite backups) is the top pick for v4. It needs bucket provisioning and a presign helper.
  - F3 (API keys) is the second v4 pick, because it touches every route's auth path.
---

## v3 interfaces (Step 0, landed)

The contract is in `packages/shared/src`. Import each module by its subpath (`@alchemy/shared/<module>`). Everything new is additive or has a default, so pre-v3 agents, APIs and stored documents still parse. The contract tests are in `packages/shared/src/v3-contract.test.ts`.

### Where the contract differs from Step 0 as written

- **Payload limit.** `AGENT_MAX_PAYLOAD_BYTES = 2 MiB` applies to every agent frame except `rpc_result`. An `rpc_result` that answers a pending call may be up to `AGENT_MAX_RPC_RESULT_BYTES = 8 MiB`, because `fs.readText` returns up to `TEXT_FILE_MAX_BYTES = 5 MiB` (the existing editor and log viewer limit). If a result is too large, only that call fails with `too_large`; the tunnel stays open. These replies are not charged to the byte bucket.
- **Disk event shape.** The event is `{event: "disk", level: 85|95|98|null, usedPct}`. It uses the `event` discriminator like every other `AgentEvent`. `level: null` means usage fell below every threshold minus `DISK_HYSTERESIS_PERCENT`, so the banner can clear.
- **Images.** `image` accepts a tag or a digest (`ImageReferenceSchema`). The catalog still holds tags. `imageTag` holds the same tag reference, which is the input for the digest resolver.
- **Truncate or reject.** Free-text fields are truncated with `truncatedString(max)` instead of rejected: console lines, error messages, state reasons, install messages and player names. Rejecting them would drop whole frames from old agents. Ids, names, hostnames and arrays are rejected when they exceed their bound.
- **Agent features.** The agent advertises `ADVERTISED_FEATURES` from `apps/agent/src/agent.ts`, not `[...AGENT_FEATURES]`. Add a feature to that list only once it is implemented.

### protocol.ts

| Export | Contract |
|---|---|
| `AGENT_FEATURES` | Adds `"disk-events"`, `"owned-reads"` and `"hardened-runtime"`. `hasAgentFeature(features, feature)` handles an absent list. |
| Tunnel limits | `AGENT_MAX_PAYLOAD_BYTES`, `AGENT_MAX_RPC_RESULT_BYTES`, `TEXT_FILE_MAX_BYTES`, `AGENT_RATE_LIMIT_MESSAGES_PER_SECOND = 50`, `AGENT_RATE_LIMIT_BYTES_PER_SECOND = 4 MiB` (burst is 2 s of each). |
| Field bounds | `CONSOLE_EVENT_MAX_LINES = 500`, `CONSOLE_LINE_MAX_CHARS = 4096`, `ERROR_MESSAGE_MAX_CHARS = 1024`, `NAME_MAX_CHARS = 64`, `ID_MAX_CHARS = 128`, `HOSTNAME_MAX_CHARS = 253`, `FS_LIST_MAX_ENTRIES`, `PATH_MAX_CHARS`, `FILE_NAME_MAX_CHARS`. `hello.publicIpv4` / `publicIpv6` are `z.ipv4()` / `z.ipv6()`. |
| Disk | `DISK_LEVELS`, `DiskLevelSchema`, `DiskEventSchema` (also a member of `AgentEventSchema`), `diskLevelFor(usedPct)`, `DISK_FULL_PERCENT = 98`, `DISK_HYSTERESIS_PERCENT = 2`, `BACKUP_FREE_SPACE_FACTOR = 1.2`, `BACKUP_MIN_FREE_RATIO = 0.1`, `DU_INTERVAL_MS`. |
| `RpcErrorCodeSchema` | Adds `"disk_full"`. The server maps it to HTTP 507. |
| `backup.create` | Params gain `scheduleId?`. `BackupSchema` gains `scheduleId?`. |
| `GameRuntimeConfigSchema` | `ports[]` is `RuntimePortSchema {port, protocol, public}`. `public` defaults to `true`. `container: ContainerSettingsSchema {capAdd: string[], pidsLimit}` defaults from the catalog defaults. The server already fills both from `gameContainerLimits(game)` and the catalog `public` flag. |

### games.ts

- **Variables.** Variables gain `generate?: "random32"` and `forceEmpty?: boolean`. `CS2_RCONPW` and `SRCDS_RCONPW` generate; `SRCDS_PW` is `forceEmpty`. `resolveGameEnv` already emits `""` for `forceEmpty` keys.
- **Secret helpers.** `WEAK_SECRETS`, `isWeakSecret(value)`, `GENERATED_SECRET_BYTES = 24`, `generatedVariableKeys(game)`, `hasPublicRcon(game)`.
- **Game fields.** Games gain `imageTag`, `capAdd?`, `pidsLimit?` and `recommendedPlan: PlanId`. The recommended plans are java ember, bedrock spark, tf2 ember and cs2 blaze.
- **Container defaults.** `DEFAULT_CONTAINER_CAP_ADD`, `DEFAULT_CONTAINER_PIDS_LIMIT = 2048`, `CapabilitySchema`, `gameContainerLimits(game) -> {capAdd, pidsLimit}`.
- **Image helpers.** `ImageReferenceSchema`, `isDigestPinnedImage(image)`, `imageRepository(image)`, `pinImageDigest(image, digest)`. The resolver writes `image = pinImageDigest(imageTag, digest)`.

### schedules.ts

- **Backup step.** The `backup` step gains `keepLast?` (`MIN_BACKUP_KEEP_LAST = 1` to `MAX_BACKUP_KEEP_LAST = 20`).
- **Run reason.** `ScheduleRunSchema.reason?` takes `ScheduleRunReasonSchema` (`"creator_lost_permission"`).
- **Creator.** `ScheduleDtoSchema.createdBy?: ScheduleCreatorSchema {id, name} | null`.

### plans.ts

- `PLAN_LIST` is sorted by `priceMonthlyCents` (then hourly price).
- The `highlight` flag ("POPULAR") is unchanged. It is still on ember, the middle of the shared-vCPU tiers. The web decides how to present it.

### players.ts

- `PLAYERS_MAX = 500` bounds the list.
- `PLAYER_NAME_MAX_CHARS = 64`; longer names are truncated.
- `steamId` and `uuid` have a maximum of 64 characters.

### api.ts

- **Jobs.**
  - `ProvisionJobStatusSchema`.
  - `JobErrorClassSchema` (`provider_capacity`, `provider_rate_limited`, `provider_error`, `timeout`, `canceled`, `internal`).
  - `JOB_LOG_TAIL_BYTES = 4096`.
  - `JobSummaryDtoSchema {id, serverId, action, status, attempts, createdAt, startedAt, finishedAt, errorClass?, logTail?}`. Include `logTail` only for `settings` holders.
  - `JobDetailDtoSchema` is the summary plus `{error, log}`.
  - `JobsResponseSchema`.
  - `ProvisionJobDtoSchema` is kept for older clients.
- **WS frames.**
  - New frame `{type: "disk", level, usedPct, at}`.
  - `job` frames keep their shape. Sockets without `settings` get `logAppend: ""`.
- **Health.** `HealthLiveDtoSchema {ok: true}` and `HealthReadyDtoSchema` (fields as in H12). `agentsOutdated` is optional. `ok: false` means the endpoint answers 503.
- **Notifications.** `NotificationChannelDtoSchema` (`targetPreview`, never the target), `NotificationChannelsResponseSchema`, `CreateNotificationChannelResponseSchema {channel, signingSecret | null}` (the secret is returned only once) and `NotificationTestResponseSchema {ok, error}`.
- **Stack env.** `GameServerStackEnvSchema` gains `GS_ALLOW_SMTP?` and `GS_USERNS_REMAP?`, each `"0" | "1"`.

### notifications.ts (new)

- **Events.**
  - `NOTIFICATION_EVENTS` and `NotificationEventSchema`.
  - `NOTIFICATION_EVENT_INFO` gives the label, description and severity of each event.
  - `NotificationSeveritySchema` and `NOTIFICATION_SEVERITY_COLORS` (the Discord embed colours).
- **Kinds.**
  - `NOTIFICATION_KINDS` / `NotificationKindSchema` cover all four kinds.
  - `DELIVERABLE_NOTIFICATION_KINDS` is discord, webhook and email. Slack is reserved but cannot be created yet.
- **Inputs.**
  - `NotificationChannelInputSchema {kind, target, events, enabled = true, name?}`. It validates the target per kind and removes duplicate events.
  - `UpdateNotificationChannelInputSchema`: the server re-validates `target` against the stored kind with `isValidNotificationTarget`.
  - `maskNotificationTarget(kind, target)`.
- **Limits.** `MAX_NOTIFICATION_CHANNELS_PER_SERVER = 10`, `NOTIFICATION_MAX_FAILURES = 10`, `NOTIFICATION_DELIVERY_TIMEOUT_MS`, `NOTIFICATION_TARGET_MAX_CHARS`.
- **Webhook signing.**
  - Headers: `SIGNATURE_HEADER = "X-Alchemy-Signature"`, `EVENT_HEADER`, `DELIVERY_HEADER`. `DELIVERY_HEADER` carries the outbox id, which stays the same across retries.
  - The header value is `t=<unix s>,v1=<hex hmac_sha256(secret, "<t>.<body>")>`.
  - Helpers: `formatSignatureHeader`, `parseSignatureHeader`, `computeWebhookSignature` and `verifyWebhookSignature` (Web Crypto, constant time).
  - `SIGNATURE_TOLERANCE_SECONDS = 300`, `WEBHOOK_SECRET_PREFIX = "whsec_"`.
  - The body is `NotificationPayloadSchema {version: 1, id, event, severity, title, message, occurredAt, server {id, name}, data, test}`.

### waker.ts

`WakeRequest.username?` already existed (max 64), so there is no change.

### What each component uses

- **Agent.**
  - Add each feature to `ADVERTISED_FEATURES` as it lands.
  - Read `config.container` and `config.ports[].public`. Include them in `configHash` only once `hardened-runtime` ships.
  - Send the `disk` event only after advertising `disk-events`.
  - Throw `AgentError("disk_full", …)` when a write is refused because the disk is full.
  - Store `scheduleId` in the backup metadata.
  - Refuse a digest-less `image` only when the production flag is on (`isDigestPinnedImage`).
- **Server.**
  - Gate on `hasAgentFeature(hello.features, …)`.
  - Generate secrets with `generatedVariableKeys` and `GENERATED_SECRET_BYTES`, and assert `!isWeakSecret` when `hasPublicRcon(game)`.
  - Enforce the tunnel limits with the constants above.
  - Return `JobSummaryDto[]` and `JobDetailDto`.
  - Rotate backups with `step.keepLast` and `Backup.scheduleId`.
  - Publish the `disk` WS frame.
  - Skip runs with `reason: "creator_lost_permission"`.
  - Build health responses from `HealthReadyDtoSchema`.
  - Validate notification inputs, deliver them and sign them with the `notifications.ts` helpers.
- **Infra.**
  - Write digests with `pinImageDigest(game.imageTag, digest)`.
  - Read `GS_ALLOW_SMTP` and `GS_USERNS_REMAP` from the parsed stack env.
- **Web, native and extension.**
  - Use `PLAN_LIST` (already sorted) and `game.recommendedPlan`.
  - Use `JobSummaryDto` and `JobDetailDto`. A 403 or 404 from the detail route means the log is shown only to admins.
  - Show `ScheduleDto.createdBy` and `lastRun.reason`, and add the `keepLast` field to the editor.
  - Use the `disk` WS frame.
  - Use the notification DTOs, `NOTIFICATION_EVENT_INFO` and `DELIVERABLE_NOTIFICATION_KINDS`.
