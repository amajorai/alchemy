import { closeDb } from "@alchemy/db";
import { initLogger } from "evlog";
import { websocket } from "hono/bun";

import { createApp } from "./app";
import { UsageMeter } from "./billing/usage";
import { loadConfig } from "./config";
import { ENV } from "./env.server";
import { createLogger, errorMessage } from "./lib/logger";
import { AlchemyDriver } from "./provisioner/drivers/alchemy";
import { LocalDriver } from "./provisioner/drivers/local";
import type { ProvisionDriver } from "./provisioner/drivers/types";
import { ProvisionerWorker } from "./provisioner/worker";
import { MAX_UPLOAD_BYTES } from "./routes/files";
import { createServices } from "./services";
import { resolveWakerServerId } from "./services/wakers";

initLogger({ env: { service: "alchemy-server" } });
const log = createLogger("boot");

interface Runtime {
	stop: () => Promise<void>;
}

/** Previous instance under `bun --hot` (module re-executed in the same process). */
const RUNTIME_KEY = Symbol.for("alchemy.server.runtime");
const globalRef = globalThis as unknown as Record<symbol, Runtime | undefined>;
await globalRef[RUNTIME_KEY]?.stop().catch(() => undefined);

const config = loadConfig(ENV);
const deps = await createServices(config);
const app = createApp(deps);

const driver: ProvisionDriver =
	config.provisionerDriver === "alchemy"
		? new AlchemyDriver({
				controlPlaneUrl: config.publicApiUrl,
				dnsZone: config.dnsZone,
				hcloudToken: config.hcloudToken ?? "",
				repoRoot: config.repoRoot,
				resolveWakerServerId: (location) =>
					resolveWakerServerId(config, location),
				sshKeys: config.sshKeys,
				stableIp: process.env.GS_STABLE_IP !== "false",
			})
		: new LocalDriver({
				controlPlaneUrl: config.publicApiUrl,
				repoRoot: config.repoRoot,
				resolveWakerServerId: (location) =>
					resolveWakerServerId(config, location),
			});

const worker = new ProvisionerWorker({
	bus: deps.bus,
	driver,
	hub: deps.hub,
	queue: deps.queue,
	store: deps.store,
});
const usage =
	config.billingMode === "usage" && deps.billing.polar
		? new UsageMeter(deps.billing.polar)
		: null;

deps.hub.start();
usage?.start();
deps.scheduler.start();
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

const runtime: Runtime = {
	async stop() {
		usage?.stop();
		await deps.scheduler.stop();
		await worker.stop();
		deps.hub.stop();
		await driver.shutdown?.();
		await closeDb().catch(() => undefined);
	},
};
globalRef[RUNTIME_KEY] = runtime;

let shuttingDown = false;
const shutdown = (signal: string) => {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	log.info("shutting down", { signal });
	runtime
		.stop()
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
	websocket,
};
