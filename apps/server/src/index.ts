import { closeDb } from "@alchemy/db";
import { getPlan } from "@alchemy/shared/plans";
import { initLogger } from "evlog";
import { websocket } from "hono/bun";

import mongoose from "mongoose";

import { createApp } from "./app";
import { UsageMeter } from "./billing/usage";
import { loadConfig } from "./config";
import { ENV } from "./env.server";
import { createLogDrains, setActiveLogDrains } from "./lib/log-drains";
import { createLogger, errorMessage } from "./lib/logger";
import { migrateRconPasswords } from "./migrations/rcon-passwords";
import { migrateJobLogs } from "./migrations/redact-job-logs";
import { migrateTrialAllowance } from "./migrations/trial-allowance";
import { AlchemyDriver } from "./provisioner/drivers/alchemy";
import { LocalDriver } from "./provisioner/drivers/local";
import type { ProvisionDriver } from "./provisioner/drivers/types";
import { ProvisionerWorker } from "./provisioner/worker";
import { MAX_UPLOAD_BYTES } from "./routes/files";
import { createServices } from "./services";
import { GameFirewallResolver } from "./services/game-firewalls";
import { MaintenanceLoop } from "./services/maintenance";
import { releaseDeletedServerNames } from "./services/server-delete";
import { MAX_IPS_PER_WAKER, resolveWakerServerId } from "./services/wakers";
import type { RuntimeState } from "./types";

const log = createLogger("boot");

interface Runtime {
	stop: () => Promise<void>;
}

/** Previous instance under `bun --hot` (module re-executed in the same process). */
const RUNTIME_KEY = Symbol.for("alchemy.server.runtime");
const globalRef = globalThis as unknown as Record<symbol, Runtime | undefined>;
await globalRef[RUNTIME_KEY]?.stop().catch(() => undefined);

const config = loadConfig(ENV);
// v6 OBS-1: wide events also go to the LOG_DRAIN drains (validated by loadConfig).
const logDrains = createLogDrains(config.logDrains, process.env);
setActiveLogDrains(logDrains);
initLogger({
	env: { service: "alchemy-server" },
	...(logDrains.drain ? { drain: logDrains.drain } : {}),
});
if (logDrains.kinds.length > 0) {
	log.info("log drains enabled", { drains: logDrains.kinds });
}
const deps = await createServices(config);
const runtimeState: RuntimeState = {
	draining: false,
	loops: {},
	startedAt: new Date(),
};
deps.runtime = runtimeState;
const app = createApp(deps);

/** Bun's per-message cap; agent frames are bounded further by the hub (v3 H10). */
const WEBSOCKET_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;

const gameFirewalls = GameFirewallResolver.forToken(
	config.gameFirewallIds,
	config.provisionerDriver === "alchemy" ? config.hcloudToken : null
);
/**
 * v5 H5: the least-loaded live waker of the server's zone; when every one
 * is full the hibernate goes ahead without wake-on-connect and operators
 * get an email (at most hourly per zone).
 */
const wakerFor = (location: string, serverId?: string) =>
	resolveWakerServerId(config, location, new Date(), {
		onFull: (info) => {
			deps.capacity
				.emailOperators(
					`Wakers full in ${info.zone}`,
					`Every waker of ${info.zone} routes ${MAX_IPS_PER_WAKER} Floating IPs (${info.wakers.map((waker) => `${waker.serverId}: ${waker.assigned}`).join(", ")}). Servers hibernating in ${info.location} have no wake-on-connect until a waker frees up. Add a waker: PLATFORM_WAKER_LOCATIONS=${info.zone}:<n> on the CustomerBase stack.`
				)
				.catch(() => undefined);
		},
		serverId: serverId ?? null,
	});
const driver: ProvisionDriver =
	config.provisionerDriver === "alchemy"
		? new AlchemyDriver({
				controlPlaneUrl: config.publicApiUrl,
				dnsZone: config.dnsZone,
				hcloudToken: config.hcloudToken ?? "",
				repoRoot: config.repoRoot,
				resolveGameFirewallId: (gameId) => gameFirewalls.idFor(gameId),
				resolveWakerServerId: wakerFor,
				sshKeys: config.sshKeys,
				stableIp: config.stableIp,
			})
		: new LocalDriver({
				// Local agents run from source: report the build the API compares against.
				agentBuildId: () => config.agentBuildId,
				controlPlaneUrl: config.publicApiUrl,
				dataRoot: config.localDataRoot,
				e2ePidFile: config.e2e.testRoutes,
				repoRoot: config.repoRoot,
				resolveWakerServerId: wakerFor,
			});

/** v3 H7: never stream or store these in job logs. */
const platformSecrets = [
	config.hcloudToken,
	process.env.PROVISIONER_HCLOUD_TOKEN,
	process.env.PLATFORM_HCLOUD_TOKEN,
	config.databaseUrl,
	config.wakerToken,
	config.alchemyState.url,
	config.betterAuthSecret,
	config.polarAccessToken,
	config.polarWebhookSecret,
	config.resendApiKey,
	config.googleApiKey,
	config.backupS3?.secretAccessKey,
	config.curseforgeApiKey,
	config.turnstile.secretKey,
	config.adminToken,
];

const { hetzner } = deps;
const worker = new ProvisionerWorker({
	// v5 M3: only wakes start while the Hetzner API budget is low.
	budget: hetzner
		? {
				admittedActions: () => hetzner.budget.admittedActions(),
				isStale: () => hetzner.budget.isStale(),
				refresh: async () => {
					await hetzner.reader.get("/locations");
				},
			}
		: null,
	bus: deps.bus,
	// v5 B3: capacity waits and the CPX fallback of wakes.
	capacity:
		config.provisionerDriver === "alchemy"
			? {
					fallbackServerType: async (server) => {
						const plan = getPlan(server.planId);
						return plan
							? await deps.availability.fallbackServerType(
									plan,
									server.location
								)
							: null;
					},
					onFallback: async (info) => {
						log.error("capacity fallback wake (margin loss)", info);
						await deps.capacity.emailOperators(
							"Capacity fallback wake",
							`Server ${info.serverId} (${info.planId}, ${info.location}) woke on ${info.fallbackType} because its plan's server type is sold out. This costs margin; check Hetzner stock and the plan's location list.`
						);
					},
				}
			: null,
	driver,
	globalConcurrency: config.provisionerGlobalConcurrency,
	hub: deps.hub,
	maxConcurrentJobs: config.provisionerMaxConcurrentJobs,
	queue: deps.queue,
	secrets: platformSecrets,
	store: deps.store,
});
const usage =
	config.billingMode === "usage" && deps.billing.polar
		? new UsageMeter(deps.billing.polar)
		: null;

const maintenance = new MaintenanceLoop(deps);
runtimeState.loops = {
	maintenance,
	provisioner: worker,
	scheduler: deps.scheduler,
	...(usage ? { usage } : {}),
};

deps.hub.start();
// v3 H11: bill the restart gap at the persisted state before agents or
// HTTP can change any status, then meter on the interval.
await usage
	?.settle()
	.catch((error) =>
		log.error("usage settle failed", { error: errorMessage(error) })
	);
usage?.start();
deps.scheduler.start();
deps.notifier?.start();
// v4 loops: trial metering, metrics flush, domain verifier, rollouts, backup sweep.
deps.trial.start();
deps.metrics.start();
if (config.dnsZone) {
	deps.domains.start();
}
deps.fleet.start();
deps.offsite.start();
// v5: capacity alerts, account purges, retired-plan notices, waitlist retention.
maintenance.start();
// v3 H1: before the HTTP server listens (no agent can say hello with a
// weak RCON password); connected agents get the config on their next ready.
await migrateRconPasswords({
	hub: deps.hub,
	secret: config.betterAuthSecret,
	store: deps.store,
}).catch((error) =>
	log.error("rcon password migration failed", { error: errorMessage(error) })
);
// v3 H7/H8: pre-v3 job logs are redacted before any route serves them.
await migrateJobLogs({ secrets: platformSecrets }).catch((error) =>
	log.error("job log migration failed", { error: errorMessage(error) })
);
// v5: pre-v5 trial balances (20 h) are clamped to the 12-hour allowance.
await migrateTrialAllowance().catch((error) =>
	log.error("trial allowance migration failed", { error: errorMessage(error) })
);
// v4 F5: deleted servers no longer hold vanity labels or custom domains.
await releaseDeletedServerNames().catch((error) =>
	log.error("releasing names of deleted servers failed", {
		error: errorMessage(error),
	})
);
warnAboutStateBackups().catch(() => undefined);
// The worker starts after the HTTP server is listening (local agents dial back immediately).
setTimeout(() => {
	worker
		.start()
		.catch((error) =>
			log.error("provisioner failed to start", { error: errorMessage(error) })
		);
}, 250);

log.info("control plane ready", {
	billing: config.billingMode,
	driver: driver.name,
	port: config.port,
	publicApiUrl: config.publicApiUrl,
});

/**
 * H13: warn when the provisioner keeps its Alchemy state locally and no
 * state backup newer than a day was recorded (`platform_meta`).
 */
async function warnAboutStateBackups(): Promise<void> {
	if (
		config.provisionerDriver !== "alchemy" ||
		config.alchemyState.kind !== "local"
	) {
		return;
	}
	const meta = await mongoose.connection
		.collection<{ _id: string; lastBackupAt?: { state?: Date } }>(
			"platform_meta"
		)
		.findOne({ _id: "backups" });
	const last = meta?.lastBackupAt?.state;
	if (!last || Date.now() - new Date(last).getTime() > DAY_MS) {
		log.warn(
			"Alchemy state is local (ALCHEMY_STATE=local) and has no backup from the last 24 h: losing the state Volume orphans every customer server",
			{ lastBackupAt: last ? new Date(last).toISOString() : null }
		);
	}
}

const runtime: Runtime = {
	async stop() {
		usage?.stop();
		maintenance.stop();
		deps.trial.stop();
		deps.domains.stop();
		deps.fleet.stop();
		deps.offsite.stop();
		await deps.metrics.stop().catch(() => undefined);
		await deps.scheduler.stop();
		await worker.stop();
		await deps.notifier?.stop();
		deps.hub.stop();
		await driver.shutdown?.();
		await logDrains.flush();
		await closeDb().catch(() => undefined);
	},
};
globalRef[RUNTIME_KEY] = runtime;

let shuttingDown = false;
/**
 * SIGTERM (systemd stop during a release, v3 H12): readiness fails at once,
 * the provisioner stops claiming and waits up to PROVISIONER_DRAIN_MS for
 * running `alchemy deploy`s, then everything stops. SIGINT (local Ctrl-C)
 * stops immediately; interrupted jobs are requeued either way.
 */
const shutdown = (signal: "SIGINT" | "SIGTERM") => {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	runtimeState.draining = true;
	log.info("shutting down", {
		drainMs: signal === "SIGTERM" ? config.provisionerDrainMs : 0,
		runningJobs: worker.runningJobs,
		signal,
	});
	const drain =
		signal === "SIGTERM"
			? worker.drain(config.provisionerDrainMs)
			: Promise.resolve({ aborted: 0 });
	drain
		.catch(() => undefined)
		.then(() => runtime.stop())
		.catch(() => undefined)
		.finally(() => process.exit(0));
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
if (driver instanceof LocalDriver) {
	process.once("exit", () => driver.killAllSync());
}

export default {
	fetch: app.fetch,
	idleTimeout: 120,
	// Uploads up to 2 GiB per request (+ multipart framing).
	maxRequestBodySize: MAX_UPLOAD_BYTES + 8 * 1024 * 1024,
	port: config.port,
	websocket: { ...websocket, maxPayloadLength: WEBSOCKET_MAX_PAYLOAD_BYTES },
};
