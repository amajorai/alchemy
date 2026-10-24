# Alchemy Game Cloud: v4 Spec

v4 covers F2 to F13 from `docs/v3-backlog.md`, the UX items U5, U8, U9 and U10, and two v3 leftovers: egress status and image digests.

Step 0 has landed. That is the shared contract in `packages/shared/src`, the minimal consumer fixes and the contract tests in `packages/shared/src/v4-contract.test.ts`. Every package typechecks and every existing test suite passes:

| Package | Tests passing |
|---|---|
| shared | 97 (59 existing + 38 new) |
| server | 202 |
| agent | 121 |
| web | 93 |
| infra | 67 |
| waker | 47 |

This document is the brief for the five component engineers. Each section lists the interfaces it uses and the research behind them.

---

## 0. Decisions that shape the contract

1. **New agent capabilities are opt-in on both sides.**
   - The new `AGENT_FEATURES` are `offsite-backups`, `worlds`, `sftp`, `agent-health` and `agent-requests`.
   - The control plane calls a feature's RPCs only after `hasAgentFeature`. Otherwise it answers `409 agent_outdated`.
   - `RPC_METHOD_FEATURES` maps each gated RPC to its feature.
   - In the agent, the handlers of gated methods are optional (`RpcHandlers` in `apps/agent/src/rpc.ts`). A missing handler answers `unsupported`.
   - Add a handler, then add the feature to `ADVERTISED_FEATURES`.
2. **Agent-to-control requests are negotiated in the other direction.**
   - SFTP needs the agent to ask the control plane (`sftp.auth`). For that, the agent sends a new frame `{type:"request"}` and the control plane answers with `{type:"response"}`.
   - An old control plane would close the tunnel on an unknown frame. So the agent sends requests only when `welcome.controlFeatures` contains `"agent-requests"` (`CONTROL_FEATURES`, `hasControlFeature`).
3. **No new enum values in DTOs that old clients parse strictly.**
   - The native app `safeParse`s `ServerSocketMessage` and `GameServerDto` (`planId`, `status`, …).
   - The trial is therefore **not** a new `PlanId`. It is `TRIAL` in `plans.ts` (`planId: "spark"`, the cheapest shared type) plus the optional `GameServerDto.trial`.
   - A DNS, firewall or ports change is **not** a new `ProvisionAction`. It is a `redeploy` job with `JobSummaryDto.scope: "network"`, which keeps `GS_RUNNING` equal to the current running state.
   - New WS frames such as `backupRecord` are safe: old clients drop unknown frames.
4. **The OpenAPI document comes from our own route registry.**
   - `@alchemy/shared/openapi` holds `API_ROUTES` (105 routes, each with auth, access and zod schemas) and `buildOpenApiDocument()`, which uses zod 4's `z.toJSONSchema`.
   - `@hono/zod-openapi` would have meant rewriting every route. Existing routes stay as they are.
5. **API keys use `@better-auth/api-key@1.7.10`.**
   - better-auth 1.7.10 no longer bundles `apiKey`. Its `dist/plugins` has no api-key, and the plugin now ships as a separate package.
   - The separate package's peer dependencies match what is installed: `better-auth ^1.7.10`, `better-call 1.4.2` and `@better-auth/core`.
6. **The CurseForge key (`CF_API_KEY`) never reaches the container.** Mod code could read it from the env. The key is only used by the control plane's search proxy. itzg's Java 17+ images ship their own CurseForge key for the download.
7. **Every third-party service is optional.**
   - `CatalogFeatures` (`api.ts`) tells clients what to show: `offsiteBackups`, `curseforge`, `vanityDomains` with `dnsZone`, `publicStatus`, `sftp`, `trial` and `turnstileSiteKey`.
   - Routes for an unconfigured service answer 409 (`offsite_disabled`, …) or 404 for public status.

## 1. Contract (Step 0, landed)

New modules, imported by subpath, with no barrels:

| Module | Main exports |
|---|---|
| `backups-offsite.ts` | `BackupS3EnvSchema`, `parseBackupS3Config(env)` (null if unset, throws if partial), `backupObjectKey`, `bucketHost`, `objectUrl` (virtual-hosted or path-style), `isAllowedBackupUrl`, `planMultipartParts` (64 MiB parts, at most 1000 parts), `partRange`, `BackupUploadParamsSchema`/`ResultSchema` (at most 100 parts per call), `BackupFetchParamsSchema`, `BackupRecordDtoSchema`, `BackupsResponseSchema` (`agentOnline`, `offsite` summary), `CreateBackupInputSchema {name, offsite?}`, `DeleteBackupScopeSchema`, the TTLs (part URLs 6 h, fetch 2 h, download 15 min) and the sweep constants |
| `api-keys.ts` | `API_KEY_PREFIX="agc_"`, `isApiKeyToken`, `ActorTypeSchema`, `ApiKeyScopeSchema {serverIds: "*"\|[], permissions, ownerKey}`, `apiKeyAccess(liveAccess, scope, serverId)`, the key DTOs and inputs, the WS ticket constants and DTOs (`wst_`, 30 s, single use, `?ticket=`) |
| `domains.ts` | `SubdomainSchema` (3 to 32 chars, reserved list, default slugs refused), `SubdomainAvailabilitySchema`, `srvRecordLabel`/`srvRecordValue` (`_minecraft._tcp`), `CustomDomainHostSchema`, `CustomDomainDtoSchema` (status and DNS record guidance), `DomainsResponseSchema`, `verificationRecordName`/`Value`, `txtRecordsMatch`, `isInsideZone` and the verifier intervals |
| `modpacks.ts` | `ModpackSourceSchema` (modrinth, curseforge, ftb), `modpackVariables(selection)` (sets one source and clears the rest), `MODPACK_VARIABLE_KEYS`, the search, versions, preflight and install schemas, the API base constants |
| `mods.ts` (extended) | `PluginSourceSchema` (modrinth, hangar, spiget), `PLUGIN_DOWNLOAD_HOSTS`, `pluginSourcesFor(target)`, `isAllowedModDownloadUrl(url, source = "modrinth")`, `source` on the search query, hits, the install input and installed mods, optional `ModFile.sha256` |
| `versions.ts` | the upstream URLs, `MinecraftServerTypeSchema`, `compareMinecraftVersions` (numeric; handles the 2026 `26.x` scheme, pre-releases and week snapshots), `isDowngrade`, `isSupportedMinecraftVersion` (≥ 1.18), `neoforgeMinecraftVersion`, `LOADER_VERSION_VARIABLES`, the version list, server version and change version DTOs |
| `worlds.ts` | `WorldNameSchema`, `WorldInfoSchema`, `WorldsResponseSchema`, the params of `world.list/activate/reset/import/delete`, the REST inputs (`backup` defaults to true), `WORLD_LEVEL_VARIABLE` (java `LEVEL`, bedrock `LEVEL_NAME`), `DEFAULT_WORLD_NAME`, `WORLD_EXPORT_DIR` |
| `sftp.ts` | `SFTP_PORT=2022`, `formatSftpUsername`/`parseSftpUsername` (`<8-char sftpId>.<slug>`), `SftpRuntimeSchema`, `SftpAuthParamsSchema`/`ResultSchema`, `sftp.revoke`/`sftp.status` schemas, `SftpStatusSchema` (fingerprint `SHA256:<43 b64>`), the credential and server info DTOs, limits |
| `ports.ts` | `EXTRA_PORT_PRESETS` (bluemap 8100/tcp, geyser 19132/udp, simple-voice-chat 24454/udp), `ExtraPortSchema`, `ExtraPortInputSchema`, `validateExtraPorts(game, inputs)` (max 5; custom ports 1024 to 32767; reserved ports 22, 2022, 2375, 2376, 3306, 5432 and 6379; checks clashes with game ports and duplicates), `formatExtraPortsEnv`/`parseExtraPortsEnv`, `EXTRA_PORTS_ENV_PATTERN` |
| `metrics.ts` | `METRICS_RANGES` (1h/1 min, 24h/5 min, 7d/1 h, 30d/6 h), `MetricSeriesSchema`, `MetricsQuerySchema` (`series=cpu,memory`), `MetricSampleSchema`, `MetricsResponseSchema` (with `insights.upgrade` and `insights.hibernateSchedule`), `suggestQuietWindow(hourly24)`, `memoryPressureMinutes`, the thresholds |
| `public-status.ts` | `PublicServerStatusDtoSchema`, `PublicStatusSettingsSchema {enabled, publicWake, showPlayerNames}`, `PublicWakeInput`/`Response`, `BadgeQuerySchema`, `escapeXml`, `badgeText`, the cache and rate limits |
| `turnstile.ts` | the verify and script URLs, `TURNSTILE_ACTIONS`, `TurnstileTokenSchema`, `TurnstileVerifyResponseSchema` |
| `fleet.ts` | `EgressStatusSchema` (active, missing, unknown), `AgentInfoSchema` (persisted on `GameServer.agent`), `JOB_PRIORITY` (interactive 0, background 1, fleet 2), `parseAdminEmails`, fleet, rollout and redeploy DTOs, `planRolloutBatches`, the concurrency and backoff constants |
| `openapi.ts` | `API_ROUTES`, `ApiRoute`, `buildOpenApiDocument`, `toHonoPath`, `pathParams` |

Changes to existing modules:

- **`protocol.ts`**
  - New features, `CONTROL_FEATURES`.
  - `hello` gains `buildId?` and `egress?`. `welcome` gains `controlFeatures?`.
  - New frames: `request` (agent to control) and `response` (control to agent).
  - New `health` event: `{egress, sftp}`.
  - `BackupSchema.sha256?`, `RuntimePortSchema.name?`, `GameRuntimeConfigSchema.sftp?`.
  - New RPCs: `backup.upload`, `backup.fetch`, `world.*`, `sftp.status`, `sftp.revoke`.
  - `RPC_METHOD_FEATURES`, `FeatureGatedRpcMethod`, `AgentRequestMethods` (`sftp.auth`), `AGENT_REQUEST_TIMEOUT_MS = 10 s`, `AGENT_MAX_PENDING_REQUESTS = 16`, `HEALTH_EVENT_MIN_INTERVAL_MS`, `EGRESS_CHECK_INTERVAL_MS`.
- **`api.ts`**
  - The v4 route and error-code header.
  - `GameServerDto` gains these optional fields: `agentOutdated`, `extraPorts`, `platformHostname`, `publicStatus`, `sftpEnabled`, `subdomain`, `trial {freeHoursRemaining, deletionScheduledAt}`.
  - `CreateServerInput` gains `trial` (default false) and `turnstileToken?`.
  - `UpdateServerInput` gains `extraPorts`, `publicStatus`, `sftpEnabled` and `subdomain` (null releases it).
  - `ActivityEntryDto` gains `actorType?` and `keyId?`. `JobSummaryDto` gains `scope?: "network"`.
  - New WS frame `backupRecord {record, deleted}`.
  - New `CatalogFeaturesSchema` and `AccountDtoSchema`.
  - Stack env gains `GS_EXTRA_PORTS`, `GS_HOSTNAME_LABEL` and `GS_SFTP_ENABLED`.
- **`plans.ts`**
  - Every plan gains `backupSlots`, `backupRetentionDays` and `metricsRetentionDays`:

    | Plan | Backup slots | Retention (days) | Metrics (days) |
    |---|---|---|---|
    | spark | 3 | 7 | 14 |
    | ember | 5 | 14 | 30 |
    | blaze | 10 | 30 | 30 |
    | inferno | 10 | 30 | 30 |
    | titan | 20 | 30 | 30 |

  - New exports: `TRIAL`, `TRIAL_LOW_HOURS_THRESHOLD`, `trialSupportsGame`, `serverLimits(plan, trial)`, `TrialStatusDtoSchema`.
  - The `TRIAL` offer:

    | Field | Value |
    |---|---|
    | Plan | spark |
    | Free hours | 20 |
    | Auto-hibernate idle time | 10 min |
    | Deletion after inactivity | 30 days, warned 7 days before |
    | Games | minecraft-java and minecraft-bedrock |
    | Servers per user | 1 |

- **`games.ts`**
  - Java `TYPE` gains `AUTO_CURSEFORGE` and `FTBA`.
  - New Java variables: `CF_SLUG`, `CF_FILE_ID`, `FTB_MODPACK_ID` and `FTB_MODPACK_VERSION_ID` (group `modpack`), plus `LEVEL` (`userEditable: false`).
  - New Bedrock variable: `LEVEL_NAME`.
  - All defaults are `""`, so the default container env and the config hash do not change (there is a test for this).
- **`schedules.ts`**: the backup step gains `offsite?`.
- **`notifications.ts`**: new events `server.deletion_scheduled`, `trial.hours_low` and `metrics.memory_high`.
- **`waker.ts`**: `WakeDisabledReasonSchema`, `WakerAssignment.disabledReason?`, `WakeResponse.reason?`, `WAKER_TEXT.trialExhausted` and `wakeDisabled`.

Consumer fix: `apps/agent/src/rpc.ts`. Gated handlers are optional, and a missing one answers `unsupported`.

## 2. Research results

Each item was checked with curl or a local probe on 2026-10-24 unless it says otherwise.

### S3 presign
- `aws4fetch@1.0.20` (no dependencies) signs SigV4 query presigns in Bun. Example: `new AwsClient({accessKeyId, secretAccessKey, service:"s3", region}).sign(url, {method:"PUT", aws:{signQuery:true}})` with `X-Amz-Expires` set on the URL. This produced a valid `X-Amz-Algorithm=AWS4-HMAC-SHA256…&X-Amz-SignedHeaders=host` URL. A signed POST (`?uploads`) carries `authorization`, `x-amz-content-sha256` and `x-amz-date`.
- Multipart flow:
  1. `POST /<key>?uploads` returns `UploadId` (XML).
  2. `PUT /<key>?partNumber=N&uploadId=…` (presigned) returns the `ETag` header.
  3. `POST /<key>?uploadId=…` with `<CompleteMultipartUpload><Part><PartNumber/><ETag/></Part>…` completes the upload.
  4. `DELETE ?uploadId=` aborts it.
  - `GET /?uploads&prefix=` lists stale uploads for the sweep.
  - A download uses a presigned GET with `response-content-disposition=attachment; filename="…"`.
- Endpoints:
  - Hetzner Object Storage: `https://<fsn1|nbg1|hel1>.your-objectstorage.com`, region = location, virtual-hosted style.
  - R2: `https://<account>.r2.cloudflarestorage.com`, region `auto`.
  - MinIO: path-style (`BACKUP_S3_FORCE_PATH_STYLE=1`), region `us-east-1`.
- Recommendation: an operator-defined bucket lifecycle rule (abort incomplete multipart after 2 days), as a safety net next to the sweep.

### SFTP under Bun
- Probe: `ssh2@1.17.0` in `<scratchpad>/sftp-probe`, Bun 1.4.2.
- A server and client in one process worked:
  - password auth
  - `readdir`
  - `readFile`
  - a 5 MiB `writeFile` in 40 to 50 ms
- The ssh2 crypto addon `sshcrypto.node` gets built, but Bun cannot load it (`napi_register_module_v1 not found`: it is a nan addon, not N-API). ssh2 catches the error and falls back to its pure-JS/`node:crypto` path, which works.
- `Bun.build --target=bun` bundles it into a 0.67 MB file plus two emitted `.node` assets. That bundle ran from an isolated directory.
- Host keys come from `ssh2.utils.generateKeyPairSync("ed25519")` (OpenSSH format). `utils.parseKey` cannot read Node's PKCS#8 ed25519 PEM, so do not use `crypto.generateKeyPairSync`.
- Fingerprint: `"SHA256:" + base64(sha256(parseKey(k).getPublicSSH()))`, without padding.
- Decision: use ssh2, not OpenSSH. With OpenSSH we would need a sshd chroot per server, PAM auth backed by the control plane, and root-owned chroot dirs that clash with the game uid. ssh2 keeps auth in-process and reuses the safe-path and owned-helper logic.

### Version APIs
- **Mojang**: `https://piston-meta.mojang.com/mc/game/version_manifest_v2.json` returns `{latest:{release:"26.3", snapshot:"26.4-snapshot-5"}, versions:[{id,type,releaseTime,…}]}`. Since 2026 the scheme is `YY.N[.P]`, with pre-releases like `26.3-rc-3` and snapshots like `26.4-snapshot-5`.
- **Paper**:
  - The v2 API `api.papermc.io/v2` answers **410 sunset**.
  - Use Fill v3. `https://fill.papermc.io/v3/projects/paper` returns `versions: {"26.3":["26.3","26.3-rc-3"], "1.21":[…]}`.
  - `…/versions/<v>/builds/latest` returns `{id, channel:"STABLE", downloads:{"server:default":{url, checksums.sha256}}}`.
- **Purpur**: `https://api.purpurmc.org/v2/purpur` returns `{versions:[…oldest→newest], metadata:{current:"26.3"}}`.
- **Fabric**: `https://meta.fabricmc.net/v2/versions/game` returns `[{version, stable}]`, newest first. Loaders are at `/v2/versions/loader`.
- **Quilt**: `https://meta.quiltmc.org/v3/versions/game`, same shape as Fabric.
- **Forge**: `https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json` returns `promos{"26.3-latest":"66.1.0","26.3-recommended":"66.1.0",…}`.
- **NeoForge**: `https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge` returns `versions[]`. `21.1.x` targets 1.21.1. The yearly `26.3.0.97` targets 26.3 (`neoforgeMinecraftVersion`).

### Modpacks and plugins
- **CurseForge**:
  - `https://api.curseforge.com/v1` answers 403 "API Key missing or invalid" without `x-api-key`.
  - Search: `/mods/search?gameId=432&classId=4471&searchFilter=&sortField=2&sortOrder=desc&index=&pageSize≤50`.
  - Detail endpoints: `/mods/<id>` and `/mods/<id>/files`.
  - itzg: `TYPE=AUTO_CURSEFORGE`, `CF_SLUG` or `CF_PAGE_URL`, optional `CF_FILE_ID`.
  - The image includes its own CF key on Java 17+.
- **FTB**:
  - `https://api.feed-the-beast.com/v1/modpacks/public/modpack/search/<limit>?term=` returns `{packs:[ids], curseforge:[ids]}`.
  - `…/modpack/<id>` returns `versions[{id, name, type, specs{minimum, recommended} MB, targets[{name:"minecraft"|"neoforge"…, version}]}]` and `art[{type:"square", url}]`.
  - itzg: `TYPE=FTBA`, `FTB_MODPACK_ID`, `FTB_MODPACK_VERSION_ID`. It needs an Ubuntu/Hotspot image, which the catalog image is.
- **Hangar**:
  - `https://hangar.papermc.io/api/v1/projects?q=&limit=&offset=` returns `{pagination, result[{name, namespace{owner,slug}, stats{downloads}, …}]}`.
  - `/projects/<owner>/<slug>/versions?platform=PAPER` returns `downloads.PAPER{downloadUrl (hangarcdn.papermc.io), externalUrl, fileInfo{sha256Hash, sizeBytes}}` and `platformDependencies.PAPER[]`.
- **Spiget**:
  - `https://api.spiget.org/v2/search/resources/<q>?size=&fields=…` returns `[{id, name, tag, file{type,url}, premium, external, downloads}]`.
  - `/resources/<id>/download` answers **302** to `https://cdn.spiget.org/file/spiget-resources/<id>.jar`.
  - Premium and external resources cannot be downloaded.
- **Modrinth** modpacks: `/v2/search?facets=[["project_type:modpack"]]` works.

### Other leftovers
- **Better Auth API keys**: `@better-auth/api-key@1.7.10` is on npm. It is not installed yet; the server engineer adds it with exactly that version.
  - Options: `defaultPrefix: "agc_"`, `defaultKeyLength`, `enableMetadata: true` (scope), `rateLimit`, `keyExpiration`, `apiKeyHeaders`/`customAPIKeyGetter`, `startingCharactersConfig`.
  - Leave `enableSessionForAPIKeys` **off**. Our middleware verifies keys itself with `auth.api.verifyApiKey`.
  - The plugin stores keys in the `apikey` collection (`referenceId` = userId).
- **fumadocs-openapi**: 12.5.5 needs `fumadocs-core`/`fumadocs-ui ^16.17.8`, but the docs app pins 16.17.7 and aliases `fumadocs-ui` to `@fumadocs/base-ui`. Decision: generate MDX with a script instead (see §3.5).
- **Image digests**: `bun scripts/resolve-image-digests.ts --check` reached Docker Hub. All four catalog images are already pinned and unchanged (cs2, minecraft-bedrock, minecraft-java, tf2), so there was nothing to bump.

## 3. Per-component tasks

### 3.1 Agent (`apps/agent`)

1. **F4 / leftover: build id and egress**
   - Send `hello.buildId` from `process.env.AGENT_BUILD_ID`. The infra bundle already defines it; leave it absent in dev.
   - Egress check, every `EGRESS_CHECK_INTERVAL_MS` and at connect:
     - `iptables -w -nL ALCHEMY-EGRESS`
     - `iptables -w -C DOCKER-USER -i <bridge of the alchemy network> -j ALCHEMY-EGRESS`
     - Both succeed: `active`. Either fails: `missing`. Process runtime, not root, or no iptables: `unknown`.
   - Send `hello.egress`, and a `health` event on change (at most once per minute).
   - Advertise `agent-health`.
2. **Agent requests**
   - Implement `request` and `response` in `tunnel.ts`: ids, a 10 s timeout, at most 16 pending.
   - Only send them when `welcome.controlFeatures` includes `agent-requests`. Reset on reconnect.
   - Advertise `agent-requests`.
3. **F2 offsite backups**
   - Compute `sha256` while the archive is written (tee the tar stream through `Bun.CryptoHasher`) and store it in the metadata. It is reported in `Backup.sha256`.
   - `backup.upload`:
     - For each part, PUT the byte range `partRange(n)` from `Bun.file(path).slice(start, end)`. Set `Content-Length` and do not send `Transfer-Encoding: chunked`.
     - Run 4 parts concurrently. Retry each part 3× with backoff.
     - Return the `ETag` header exactly, quotes included.
     - Refuse if `partSizeBytes` does not equal `planMultipartParts(size).partSizeBytes` (`invalid_params`).
     - Use `nice`/`ionice` I/O priority where possible.
     - URLs must be https, except http to a loopback or private host when `AGENT_ALLOW_INSECURE_BACKUP_URLS=1` (dev and MinIO only).
   - `backup.fetch`:
     - Run the disk free-space check first (`disk_full`).
     - Stream to a temp file in the backups dir, then verify the size and sha256.
     - Rename into place, write the metadata (`id`, `name`, `createdAt`, `scheduleId`), and emit a `backup` event.
     - `already_exists` if the id is already present.
   - Advertise `offsite-backups`.
4. **F8 worlds** (`world.*`, see the `worlds.ts` header)
   - Detect the layout: Paper and Purpur `TYPE` mean split; otherwise look for `DIM-1` inside the world dir. Bedrock uses `worlds/<name>`.
   - Read `level-name` and the seed from `server.properties` (and from `level.dat` NBT if that is cheap; null otherwise).
   - Every mutation goes through the owned helper as the game uid. Refuse with `busy` while the game is running, except for `list` and `delete` of a non-active world.
   - Import:
     - Extract with the existing zip-bomb guard into `.alchemy-import-<id>`.
     - Find the shallowest `level.dat` root. More than one at the same depth: `invalid_params`.
     - Convert vanilla↔split layouts.
     - Bedrock accepts `.mcworld` (zip) only.
   - Activate writes `level-name` in `server.properties`. The control plane also sets the `LEVEL`/`LEVEL_NAME` variable.
   - Advertise `worlds`.
5. **F9 SFTP** (ssh2, §2)
   - Dependency: `ssh2@1.17.0`. Do **not** add it to `trustedDependencies`: the native addon is useless under Bun. Coordinate the bundle-asset handling with infra (§3.2 item 6).
   - Host key: `<stateDir>/sftp_host_ed25519` (0600, ed25519 from `ssh2.utils`). Keep the state dir on the Volume so the key survives hibernation and VM replacement.
   - Listen on `config.sftp.port` only when `config.sftp.enabled`. Start, stop and restart on `config.apply`.
   - SSH: password auth only; no shell, exec, pty or forwarding; only the `sftp` subsystem.
   - Auth: call `sftp.auth` through the agent request, and keep a local failure limiter (5 per minute per username and IP).
   - Limits: 8 concurrent sessions, and the session lifetime from `maxSessionSeconds`.
   - Each session spawns a long-lived helper as the game uid/gid, speaking newline-delimited JSON with the same path checks as `paths.ts`/`owned.ts`. Implement `OPEN`/`READ`/`WRITE`/`FSTAT`/`SETSTAT` (mode only)/`OPENDIR`/`READDIR`/`REMOVE`/`RMDIR`/`MKDIR`/`RENAME`/`STAT`/`LSTAT`/`REALPATH`. Do not implement symlink creation.
   - Writes are refused with `PERMISSION_DENIED` without `write`, and with `FAILURE` at the `DISK_FULL_PERCENT` disk level.
   - `sftp.status` and `sftp.revoke` are RPCs. Report the SFTP state in `health`.
   - Advertise `sftp`.
6. **Tests**
   - Upload against a local HTTP stub that checks byte ranges.
   - Fetch with a checksum mismatch.
   - World import with nested roots and a layout conversion.
   - An SFTP end-to-end test using the ssh2 client: denied symlink escape, read-only session, revoke.

### 3.2 Infra and waker (`packages/infra`, `apps/waker`)

1. **F5 DNS**
   - With `GS_DNS_ZONE` and `GS_HOSTNAME_LABEL`, add a `RecordSet("VanityDns")` A record (plus AAAA when IPv6 exists), with TTL `DNS_RECORD_TTL_SECONDS`.
   - For `minecraft-java`, add SRV records (`srvRecordLabel`, `srvRecordValue(25565, "<name>.<zone>")`) for both the slug and the label.
   - Keep the slug record. Removing the label removes its records.
2. **F13 and F9 firewall**
   - `gameFirewallRules` gains the `parseExtraPortsEnv(GS_EXTRA_PORTS)` ports, plus `2022/tcp` when `GS_SFTP_ENABLED=1`.
   - The stack must not replace the Server for a firewall or DNS-only change. Add a test that the server resource props are unchanged.
3. **Network redeploys**: verify, and add a test, that a deploy with `GS_RUNNING=false` and changed `GS_EXTRA_PORTS` only updates the Firewall and DNS.
4. **F10 waker**
   - Honor `assignment.disabledReason`. Java Disconnect uses `WAKER_TEXT.trialExhausted` or `wakeDisabled`; the MOTD suffix too.
   - Never POST a wake for `disabled` assignments (already the case).
5. **F12**: no infra change.
6. **Bundle**: `buildBunBundle` must handle the `.node` assets emitted by ssh2's optional addons (`cpufeatures-*.node`, `sshcrypto-*.node`). Either:
   - a Bun.build plugin that resolves `\.node$` to an empty module that throws (ssh2 then uses pure JS), or
   - ship the assets next to `agent.js`.

   Prefer the plugin: it gives a single file and is deterministic. Add a test that the bundle contains no `.node` output.
7. **Platform stack**: the optional env passthrough to the API supervisor:
   - `BACKUP_S3_*`, `CF_API_KEY`, `TURNSTILE_SECRET_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (web), `ADMIN_EMAILS`, `ADMIN_TOKEN`, `PROVISIONER_GLOBAL_CONCURRENCY`, `TRIAL_ENABLED`.
   - Document that the bucket is created by the operator. Do not provision it in Alchemy: Hetzner Object Storage has no API in the provider yet.

### 3.3 Server, db and auth (`apps/server`, `packages/db`, `packages/auth`)

1. **F4 fleet**
   - `onHello` stores `GameServer.agent` (`AgentInfoSchema`; index `agent.buildId`); `health` events update `egress`/`egressCheckedAt`.
   - Current build id: run `agentBuildId()` from `packages/infra/src/bundle-hash.ts` at boot, overridable with `AGENT_BUILD_ID`. Use it for `GameServerDto.agentOutdated` and `HealthReadyDto.agentsOutdated`.
   - `ProvisionJob.priority` and `runAfter`. Claim by `{priority, runAfter, createdAt}`.
   - `provisioner_slots` leases (`PROVISIONER_GLOBAL_CONCURRENCY`, default 4) and the platform-wide `hetznerBackoffUntil` on 429, using `Retry-After`/`RateLimit-Reset` or the exponential backoff in `fleet.ts`.
   - Rollouts follow the `fleet.ts` header. The admin routes are gated by `ADMIN_EMAILS` (verified email; otherwise 404), plus `/internal/admin/v1/fleet/*` with `ADMIN_TOKEN`.
   - Send `welcome.controlFeatures = ["agent-requests"]`. Handle `request` frames: rate-limit per connection, answer unknown methods with `unsupported`.
2. **F3 API keys**
   - Add `@better-auth/api-key@1.7.10` to `packages/auth` with the options in §2.
   - Middleware: `Authorization: Bearer agc_…` or `x-api-key`.
     1. Verify the key.
     2. Load the scope from metadata.
     3. Set `c.var.principal = {userId, keyId, scope}`.
   - `access.ts` wraps the result with `apiKeyAccess(...)`.
   - Routes with `auth: "session"` in `API_ROUTES` refuse keys (`session_required`).
   - Activity entries get `actorType` and `keyId`. Existing entries derive `actorType`.
   - `/api/ws-ticket`: store `sha256(ticket)` in a `ws_tickets` TTL collection (`expireAt`). It is single use (`findOneAndDelete`) and bound to `{userId, keyId?, serverId}`. The socket route accepts `?ticket=`.
   - `/api/openapi.json`: `buildOpenApiDocument(API_ROUTES, …)`, cached.
   - Contract test: every `API_ROUTES` entry is mounted in the Hono app (`toHonoPath`) and every mounted `/api` route is listed.
3. **F2 offsite backups**
   - `parseBackupS3Config(process.env)` at boot.
   - New `BackupRecord` model: `{serverId, backupId, name, sizeBytes, sha256, location, s3Key, uploadId, scheduleId, createdBy, status, error, localVerifiedAt, uploadedAt, expiresAt}`, with a unique index on `(serverId, backupId)` and an index on `expiresAt`.
   - Upload service:
     1. Create the multipart upload.
     2. Presign the parts in batches of 100 (`UPLOAD_PART_URL_TTL_SECONDS`).
     3. Call `backup.upload` with a 30 min RPC timeout per batch.
     4. Complete, or abort on failure.
   - Enforce `serverLimits().backupSlots`: manual uploads get 409 `backup_slots_full`; scheduled uploads rotate the schedule's oldest remote copy.
   - `GET /backups` merges agent and DB records and mirrors local backups into the DB on each list. It works while the agent is offline.
   - Restore of a remote-only backup: `backup.fetch` with a presigned GET (check `isAllowedBackupUrl`), then `backup.restore`.
   - Download: 302 to a presigned GET.
   - Nightly sweep at `BACKUP_SWEEP_UTC_HOUR`, under a platform lock:
     - expired records,
     - backups of deleted servers after 7 days,
     - stale multipart uploads.
   - Schedule step `offsite`.
   - WS `backupRecord` frames. On failure, `backup.failed` with `data.offsite = true`.
4. **F5 domains**
   - `GameServer.subdomain` (unique sparse index) and `customDomains[]` (`host` unique across servers, `verifyToken`, `status`, `failures`, `lastCheckedAt`, `verifiedAt`).
   - `PATCH subdomain`: validate, check availability, queue a network redeploy (`GS_HOSTNAME_LABEL`).
   - Verifier loop: `dns.promises.resolveTxt` and `resolveCname`. It also accepts an A record equal to the Floating IP. Use the intervals in `domains.ts`.
   - Availability route: rate limit 30 per minute per user.
   - `connectAddress` prefers a verified custom domain, then `<label>.<zone>`, then the slug host.
5. **F6 modpacks and plugins**
   - Search proxies with an LRU cache (`MODPACK_SEARCH_CACHE_*`).
   - CurseForge only when `CF_API_KEY` is set. Never write the key into runtime env or variables.
   - FTB: fetch details per id, limited to the first `limit` ids.
   - Preflight: `gameMemoryMb(plan)`; free disk from the latest stats; `suggestedPlanId` = the cheapest plan supporting the requirement in the location.
   - Install:
     1. Take a backup.
     2. Set `modpackVariables` (and `TYPE`).
     3. Run `game.reinstall {wipeData}`.
     4. Write an activity entry.
   - Hangar and Spiget installs follow the existing Modrinth flow:
     - Hangar: check `isAllowedModDownloadUrl(url, source)`.
     - Spiget: resolve the 302 server-side, then check the CDN URL.
     - Store `InstalledModRecord.source`.
6. **F7 versions**
   - The catalog proxy with a 1 h cache, serving stale data on upstream errors.
   - `lastRunVersion`: parse "Starting minecraft server version X" from console events into `GameServer.lastRunVersion`.
   - POST:
     1. Validate (`isSupportedMinecraftVersion`; downgrade requires `confirmDowngrade`).
     2. Take a backup.
     3. Set `TYPE`/`VERSION`, clearing `LOADER_VERSION_VARIABLES`.
     4. Run `config.apply {restart:true}`.
     5. Report `incompatibleMods` from the installed records' Modrinth versions.
7. **F8 worlds** routes: stop the game if needed, take a backup, run the RPC, set the level variable, start again if it was running. Gated by `worlds`.
8. **F9 SFTP**
   - `SftpCredential {userId unique, sftpId unique, passwordHash (Bun.password argon2id), createdAt, lastUsedAt}`.
   - Account routes. Rotating or revoking the credential sends `sftp.revoke {userIds}` to every connected agent the user can access.
   - `sftp.auth` handler:
     1. Parse the username; check the slug equals the tunnel's server slug.
     2. Load the credential and verify the password.
     3. Compute the access (owner, or `files.read`; `write` = `files.write`).
     4. Check that SFTP is enabled and the plan allows it.
     5. Rate-limit per server (`SFTP_AUTH_REQUESTS_PER_MINUTE`).
     6. Write an activity entry with `actorType "sftp"`.
   - Membership changes and removals call `sftp.revoke`.
   - `GET /servers/:id/sftp`.
   - `PATCH sftpEnabled` sets `GameRuntimeConfig.sftp`, `GS_SFTP_ENABLED`, and queues a network redeploy.
9. **F10 trial**
   - User fields: `freeHoursRemaining` (default `TRIAL.freeHours`) and `trialServerId`.
   - Create rules: verified email, eligibility, Turnstile (`TURNSTILE_SECRET_KEY`; verify the `action`), billing mode free.
   - Metering decrements per running minute (lease-safe like H11). At 0: hibernate, and send `trial.hours_low`.
   - Gates refuse with `reason: "trial_exhausted"`: the waker assignment `disabledReason`, `handleWakeRequest`, manual wake, schedule wake and public wake.
   - `idleMinutes` is forced to 10.
   - Inactivity sweep: warn 7 days before (email + `server.deletion_scheduled`), then delete.
   - Upgrade through `POST /plan` ends the trial.
   - `TRIAL_ENABLED=0` disables it.
10. **F11 metrics**
    - Time-series `server_metrics` collection (see the `metrics.ts` header), with a per-minute aggregator over `stats` events in memory, flushed each minute.
    - The aggregation pipeline uses `$dateTrunc` buckets.
    - Insights per the header. `metrics.memory_high` is sent at most once a day.
11. **F12 public status**
    - Routes follow the `public-status.ts` header: a 20 s cache, an IP limiter (`client-ip.ts`), and the same 404 for disabled and unknown labels.
    - The SVG badge is monochrome, built with `escapeXml`.
    - Public wake goes through Turnstile and then `queueWake` with the normal gate.
12. **F13 extra ports**: `validateExtraPorts`, stored `extraPorts`, appended to `runtime-config` ports (`public: true`, `name: label`), and `GS_EXTRA_PORTS`. A change applies `config.apply {restart:false}` plus a network redeploy.
13. **Catalog**: `features: CatalogFeatures`. `GET /api/account` and `/api/account/trial`.

### 3.4 Web (`apps/web`, `packages/ui`): pure black, X/Vercel style, monochrome

1. **Account pages**: `/account/api-keys` (create dialog with server and permission scope; the key is shown once with a copy button; last used; revoke) and `/account/sftp` (generate or rotate the password, shown once).
2. **`/admin`**: shown only when `AccountDto.isAdmin`.
   - Fleet table: build, outdated, egress warning badge, connected.
   - Summary strip.
   - Redeploy dialog with a dry-run preview of the batches.
   - Rollouts list with halt, resume and cancel.
3. **Backups tab**: location badges (Local, Offsite, Both), an offsite toggle on create, "Copy offsite", Download (remote), a slots meter, the list while hibernated (`agentOnline: false` shows "Server asleep: offsite backups only"), and the `backupRecord` frame. Hide everything offsite when the feature is off.
4. **Settings**:
   - Subdomain field: live availability (debounced), the `.zone` suffix, and SRV note copy for Java.
   - Custom domains card: records to create, verify now, status.
   - Extra ports: presets plus a custom port, max 5.
   - SFTP toggle and connection details (host, port 2022, username, fingerprint, "Generate password" link).
   - Public status toggles with a link to `/s/<label>`.
5. **Mods tab**: a source switcher (Modrinth/Hangar/Spiget for plugin servers) and a Modpacks section (source tabs, CurseForge hidden without the feature, preflight dialog with memory/disk bars and a suggested plan, install confirmation with the wipe option).
6. **Version switcher**: in Settings or Overview, type and version selects from the catalog endpoint, a downgrade warning that needs a checkbox, the incompatible mods list, and a backup toggle.
7. **Worlds tab** (`/servers/[id]/worlds`, Minecraft only, hidden for agents without the feature): list, activate, reset with a seed, import from an uploaded file (file picker that uploads to `uploads/` then imports), download (export then `/files/download`), delete.
8. **Metrics**: charts on Overview with a 1h/24h/7d/30d range in the URL. Monochrome lines with a white stroke and grey for max. "Collecting data…" below 3 samples. Upgrade and hibernate-schedule suggestion cards; the schedule one creates the schedule pair.
9. **Public page `/s/[label]`**: server component, revalidated every 20 s, with state, players, address copy, Wake now (Turnstile widget when the site key is set), and badge embed code.
10. **Trial**: in the deploy wizard, a "Start free" option when `features.trial` and the game is eligible, the Turnstile widget when configured, and the verified-email notice. Panel banner with hours left, plus upgrade.
11. **U5 console a11y**: `role="log"` and an aria-label, a screen-reader mode toggle (persisted), a live region for the connection state, local echo `> cmd`, `aria-keyshortcuts`, a shorter placeholder.
12. **U8**:
    - Getting-started card: 6 auto-checked steps, dismissable through localStorage.
    - Connect card: large address field; `:25565` hidden when default; Bedrock address and port in separate fields; `connect` for CS2/TF2; a "Waiting for your first player…" row.
    - No header meters on Overview.
    - Jobs renamed "Deployments" and collapsed on success.
13. **U9**: the game list from `GAME_LIST`, one `READY_IN` constant, no Hetzner jargon, and the stage/server id moved to an "Advanced" row.
14. **U10 dashboard**: one primary CTA; search and status filters in the URL; a summary strip (running, hibernated, estimated cost); the card footer shows players or "wakes on join"; 5 s polling only while a server is transitional, otherwise 60 s, no background refetch; the Players and Activity tabs stop polling while the socket is connected.

### 3.5 Clients and docs (`apps/fumadocs`, `apps/native`, `apps/extension`)

1. **API reference**: `scripts/generate-api-reference.ts` builds `buildOpenApiDocument(API_ROUTES)` and writes `apps/fumadocs/content/docs/api/reference/*.mdx`, one page per tag (method, path, auth, permission, request and response JSON schema in collapsible code blocks). Add a CI check that the generated files are current. The docs also cover API keys, WS tickets and a curl example.
2. **Docs pages**: offsite backups (operator bucket setup: Hetzner, R2, MinIO, plus the lifecycle rule), SFTP (clients, fingerprint, permissions), domains (subdomain, SRV, TXT/CNAME steps), modpacks (sources, CurseForge note), versions (downgrade warning), worlds, free trial, metrics, public status and badge, extra ports. Operations docs get the new env vars and `/admin` fleet rollouts. The Security page covers API key scope, the SFTP containment model and the CF key never entering the container.
3. **Native**: render `trial` hours, `agentOutdated` hint, `publicStatus` link; tolerate the new frames (it already drops unknown ones); show offsite badges in a backups list if one is added later. Use only shared types.
4. **Extension**: the trial hours chip and "wakes on join" footer text. Validate by hand as before: no zod in the popup.

## 4. Compatibility and sequencing

- Every new field is optional or defaulted. A v3 hello, welcome, runtime config, server DTO and job summary still parse (contract tests).
- Old agents with the new control plane:
  - gated routes answer 409 `agent_outdated`;
  - extra ports still work, because the agent publishes every port in `config.ports`;
  - SFTP stays off until the agent has `sftp`, and the firewall port opens only then (the server must not set `GS_SFTP_ENABLED=1` for agents without the feature).
- New agents with an old control plane: there is no `controlFeatures`, so no `request` frames. `sftp.auth` is impossible and the SFTP listener is not started.
- The order is the same as in v3: this contract first, then all five tracks in parallel. Infra item 6 (bundle `.node` handling) must land before the agent ships ssh2.
- Risks:
  - Spiget's 302 flow and Hangar's `externalUrl` cases.
  - Presigned URL lifetime for very slow uploads (6 h per batch of 100 × 64 MiB parts; the server re-presigns per batch).
  - Time-series collections need MongoDB 5.0+ (tests use mongodb-memory-server; check its default version).
  - argon2 cost on `sftp.auth` (rate limits apply).
- Known flake (not introduced here): `apps/server/test/billing.test.ts` "usage meter ingests runtime events…" fails when it runs within 5 minutes before a full UTC hour, because the meter splits the minutes across two hour buckets (4 events instead of 2). A rerun after the hour passes.
