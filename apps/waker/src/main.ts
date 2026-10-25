/**
 * Waker daemon entry: `runWaker(loadWakerConfigFromEnv())`. Runs on the
 * shared per-location waker VM of the Platform stack under Bun (launched by
 * ./service.ts), as root (it adds the Floating IPs to the interface).
 */
import type { LocationId } from "@alchemy/shared/plans";
import { WakerEnvSchema } from "@alchemy/shared/waker";

import { ControlClient } from "./control";
import {
	DEFAULT_HEALTH_HOST,
	DEFAULT_HEALTH_PORT,
	startHealthServer,
} from "./health";
import type { LogLevel } from "./log";
import { createLogger, registerSecret, setLogLevel } from "./log";
import { hetznerServerId } from "./metadata";
import { WAKER_VERSION } from "./version";
import { Waker } from "./waker";

const log = createLogger("main");
const NUMERIC_ID = /^\d{1,12}$/;
const PORT_NUMBER = /^\d{1,5}$/;
const MAX_PORT = 65_535;
const STOP_TIMEOUT_MS = 10_000;

/**
 * Every environment variable the waker reads (v7 M14, checked against the
 * docs by scripts/check-env-docs.ts): the {@link WakerEnvSchema} keys, the
 * optional overrides of {@link loadWakerConfigFromEnv}, the launcher's
 * `WAKER_BUN_PATH` (./service.ts) and the dev runner's (./dev.ts).
 */
export const WAKER_ENV_KEYS: readonly string[] = [
	...Object.keys(WakerEnvSchema.shape),
	"WAKER_SERVER_ID",
	"WAKER_HEALTH_HOST",
	"WAKER_HEALTH_PORT",
	"WAKER_BUN_PATH",
	"WAKER_DEV_ASSIGNMENTS",
	"WAKER_DEV_PORT_OFFSET",
];

export interface WakerConfig {
	controlPlaneUrl: string;
	/**
	 * `GET /healthz` listener (`WAKER_HEALTH_HOST`, default 127.0.0.1;
	 * `WAKER_HEALTH_PORT`, default 9180), or null when the port is 0.
	 */
	health: { hostname: string; port: number } | null;
	/** Hetzner server id of this VM; null = ask the metadata service. */
	hetznerServerId: number | null;
	iface: string;
	location: LocationId;
	logLevel: LogLevel;
	token: string;
}

/**
 * Parse the waker environment ({@link WakerEnvSchema}). `WAKER_SERVER_ID`
 * (optional, numeric) overrides the metadata lookup.
 */
export function loadWakerConfigFromEnv(
	env: NodeJS.ProcessEnv = process.env
): WakerConfig {
	const parsed = WakerEnvSchema.safeParse(env);
	if (!parsed.success) {
		const issues = parsed.error.issues
			.map(
				(issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`
			)
			.join("\n");
		throw new Error(`Invalid waker environment:\n${issues}`);
	}
	const serverId = env.WAKER_SERVER_ID?.trim();
	if (serverId && !NUMERIC_ID.test(serverId)) {
		throw new Error(`WAKER_SERVER_ID must be numeric (got "${serverId}")`);
	}
	const healthPort =
		env.WAKER_HEALTH_PORT?.trim() || String(DEFAULT_HEALTH_PORT);
	if (!PORT_NUMBER.test(healthPort) || Number(healthPort) > MAX_PORT) {
		throw new Error(
			`WAKER_HEALTH_PORT must be a port number or 0 (got "${healthPort}")`
		);
	}
	return {
		controlPlaneUrl: parsed.data.WAKER_CONTROL_PLANE_URL,
		health:
			Number(healthPort) === 0
				? null
				: {
						hostname: env.WAKER_HEALTH_HOST?.trim() || DEFAULT_HEALTH_HOST,
						port: Number(healthPort),
					},
		hetznerServerId: serverId ? Number(serverId) : null,
		iface: parsed.data.WAKER_INTERFACE,
		location: parsed.data.WAKER_LOCATION,
		logLevel: parsed.data.WAKER_LOG_LEVEL,
		token: parsed.data.WAKER_TOKEN,
	};
}

/** Run until SIGTERM/SIGINT, then exit. */
export async function runWaker(config: WakerConfig): Promise<never> {
	setLogLevel(config.logLevel);
	registerSecret(config.token);
	let serverId = config.hetznerServerId ?? (await hetznerServerId());
	if (serverId === null) {
		log.warn(
			"could not determine the Hetzner server id; the control plane will not route hibernated servers here until it is known"
		);
	}
	const control = new ControlClient({
		baseUrl: config.controlPlaneUrl,
		location: config.location,
		serverId: () => serverId,
		token: config.token,
	});
	const waker = new Waker({
		addresses: { iface: config.iface },
		control,
	});
	log.info(`waker ${WAKER_VERSION} starting`, {
		iface: config.iface,
		location: config.location,
		serverId,
	});
	await waker.start();
	const health = config.health
		? startHealthServer({
				...config.health,
				identity: () => ({
					location: config.location,
					serverId,
					version: WAKER_VERSION,
				}),
				snapshot: () => waker.health(),
			})
		: null;
	if (health) {
		log.info(
			`health endpoint on http://${config.health?.hostname}:${health.port}/healthz`
		);
	}
	if (serverId === null) {
		// Keep trying in the background; the next poll sends the id.
		const retry = setInterval(async () => {
			serverId = await hetznerServerId();
			if (serverId !== null) {
				clearInterval(retry);
				log.info("hetzner server id resolved", { serverId });
				await waker.refresh();
			}
		}, 30_000);
	}
	return new Promise<never>(() => {
		for (const signal of ["SIGTERM", "SIGINT"] as const) {
			process.once(signal, () => {
				log.info(`received ${signal}, stopping`);
				setTimeout(() => process.exit(0), STOP_TIMEOUT_MS).unref();
				health?.stop(true);
				waker
					.stop()
					.catch((error: unknown) => log.warn("stop failed", error))
					.finally(() => process.exit(0));
			});
		}
	});
}
