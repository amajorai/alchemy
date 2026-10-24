import { type Agent, startAgent } from "./agent";
import { type AgentConfigShape, parseAgentConfig } from "./config";
import { createLogger } from "./log";

/** Agent configuration (see `loadAgentConfigFromEnv` for the env var mapping). */
export interface AgentConfig extends AgentConfigShape {}

/**
 * Parse and validate AGENT_* environment variables (zod). Throws a readable
 * error listing every invalid/missing variable. Defaults: data
 * /mnt/gamevol/data, backups /mnt/gamevol/backups, state
 * /var/lib/alchemy-agent, runtime docker, log level info.
 */
export function loadAgentConfigFromEnv(
	env: Record<string, string | undefined> = process.env
): AgentConfig {
	return parseAgentConfig(env);
}

const log = createLogger("main");

/**
 * A repeat of the first signal within this window is a duplicate delivery,
 * not a request to hurry: under systemd (KillMode=control-group) the agent
 * gets SIGTERM from systemd and again from the launcher forwarding it.
 */
const DUPLICATE_SIGNAL_MS = 2000;

/**
 * Run the agent forever. SIGTERM/SIGINT/SIGHUP stop the game with its stop command
 * (up to ~60s) and then exit 0; a second signal exits immediately, except a
 * repeat of the same signal within {@link DUPLICATE_SIGNAL_MS}, which is ignored.
 */
export async function runAgent(config: AgentConfig): Promise<never> {
	process.on("unhandledRejection", (reason) => {
		log.error("unhandled rejection", reason);
	});
	process.on("uncaughtException", (error) => {
		log.error("uncaught exception", error);
	});

	let agent: Agent | null = null;
	let stopping = false;
	let firstSignal: { at: number; signal: NodeJS.Signals } | null = null;
	const onSignal = (signal: NodeJS.Signals) => {
		if (
			firstSignal &&
			firstSignal.signal === signal &&
			Date.now() - firstSignal.at < DUPLICATE_SIGNAL_MS
		) {
			log.info(`ignoring duplicate ${signal}`);
			return;
		}
		if (stopping) {
			log.warn(`received ${signal} again; exiting immediately`);
			process.exit(1);
		}
		stopping = true;
		firstSignal = { at: Date.now(), signal };
		log.info(`received ${signal}; stopping`);
		const done = agent ? agent.shutdown() : Promise.resolve();
		done
			.catch((error) => log.error("shutdown failed", error))
			.finally(() => process.exit(0));
	};
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);
	process.on("SIGHUP", onSignal);

	agent = await startAgent(config);
	if (stopping) {
		await agent.shutdown();
		process.exit(0);
	}
	return new Promise<never>(() => {
		// Runs until a signal arrives.
	});
}
