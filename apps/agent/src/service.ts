/**
 * `Hetzner.Service` wrapper for the game-server agent.
 *
 * Alchemy bundles THIS file (rolldown, `main: import.meta.url`) and runs it
 * on the game VM as a systemd unit — under **Node** (`ExecStart=/usr/bin/env
 * node /opt/<unit>/index.mjs`, `Restart=always`). The agent itself uses Bun
 * APIs (`Bun.spawn`, `Bun.udpSocket`, …), so this unit is a thin launcher:
 * the stack ships a Bun bundle of the agent (`runAgent(loadAgentConfigFromEnv())`,
 * built by `packages/infra/src/agent-bundle.ts`) next to it as
 * `/opt/<unit>/agent/agent.js` via `extraFiles`, and at runtime this module
 * execs it with Bun, forwarding env and signals. When the agent exits the
 * unit exits with the same code and systemd restarts it after 5 seconds.
 *
 * Per-stage parameterization: the class is declared once at module scope,
 * but its props are an Effect that reads the optional {@link AgentDeployment}
 * service. The stack provides it (Server, Volume, env, files) when it yields
 * the class; inside the bundle nothing provides it, so the props collapse to
 * an inert placeholder and the runtime needs no `GS_*` variable and none of
 * the infra/plan-time code (the bundle is this file + alchemy's runtime).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { MountVolume, MountVolumeLive } from "alchemy/Hetzner/MountVolume";
import type { Server } from "alchemy/Hetzner/Server";
import { Service } from "alchemy/Hetzner/Service";
import type { Volume } from "alchemy/Hetzner/Volume";
import { ServerHost } from "alchemy/Server/Process";
import { Context, Effect, Option } from "effect";

/** Where the Hetzner Volume is mounted on the game VM. */
export const AGENT_VOLUME_MOUNT_PATH = "/mnt/gamevol";
/** Unit-relative directory the agent Bun bundle is shipped to. */
export const AGENT_BUNDLE_DIR = "agent";
/** File name of the agent Bun bundle inside {@link AGENT_BUNDLE_DIR}. */
export const AGENT_BUNDLE_FILE = "agent.js";

const BUN_CANDIDATES = [
	"/usr/local/bin/bun",
	"/root/.bun/bin/bun",
	"/usr/bin/bun",
];
const STOP_TIMEOUT_MS = 60_000;

/**
 * Plan-time inputs for the agent unit. Provided by the game-server stack via
 * `Effect.provideService(AgentDeployment, …)`; absent inside the bundle.
 */
export interface AgentDeploymentShape {
	/** Directory holding the agent Bun bundle (`agent.js`), shipped as `agent/`. */
	readonly bundleDir: string;
	/**
	 * Environment written to `/opt/<unit>/env`. Plain strings: Alchemy's
	 * Service env file does not unwrap `Redacted` (it would render
	 * "<redacted>"), so AGENT_TOKEN is passed as a string; the file lives
	 * only on the customer's own VM.
	 */
	readonly env: Record<string, unknown>;
	readonly server: Server;
	readonly volume: Volume;
}

export class AgentDeployment extends Context.Service<
	AgentDeployment,
	AgentDeploymentShape
>()("alchemy-game-cloud/AgentDeployment") {}

const log = (message: string) => {
	console.log(`[agent-launcher] ${message}`);
};

const findBun = (): string | undefined => {
	if (process.env.AGENT_BUN_PATH && existsSync(process.env.AGENT_BUN_PATH)) {
		return process.env.AGENT_BUN_PATH;
	}
	return BUN_CANDIDATES.find((candidate) => existsSync(candidate));
};

/** Cloud-init installs Bun; this is a fallback for VMs where it did not. */
const ensureBun = (): string => {
	const found = findBun();
	if (found) {
		return found;
	}
	log("bun not found, installing it to /usr/local/bin");
	const result = spawnSync(
		"/bin/sh",
		["-c", "curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash"],
		{ env: { ...process.env, HOME: "/root" }, stdio: "inherit" }
	);
	const installed = findBun();
	if (result.status !== 0 || !installed) {
		throw new Error("bun is not installed and could not be installed");
	}
	return installed;
};

/** Run the agent bundle under Bun until it exits, then exit with its code. */
export const launchAgent = (): Promise<never> =>
	new Promise<never>((_resolve, reject) => {
		const unitDir = dirname(fileURLToPath(import.meta.url));
		const entry = join(unitDir, AGENT_BUNDLE_DIR, AGENT_BUNDLE_FILE);
		if (!existsSync(entry)) {
			reject(new Error(`agent bundle missing at ${entry}`));
			return;
		}
		const bun = ensureBun();
		log(`starting ${bun} ${entry}`);
		const child = spawn(bun, [entry], {
			cwd: unitDir,
			env: process.env,
			stdio: "inherit",
		});
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
			process.on(signal, () => {
				log(`received ${signal}, forwarding to the agent`);
				child.kill(signal);
				setTimeout(() => {
					child.kill("SIGKILL");
				}, STOP_TIMEOUT_MS).unref();
			});
		}
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			log(`agent exited (${code ?? signal})`);
			process.exit(code ?? 1);
		});
	});

const agentProps = Effect.serviceOption(AgentDeployment).pipe(
	Effect.map(
		Option.match({
			// Runtime (inside the bundle): props are evaluated but never
			// reconciled, so an inert placeholder is enough.
			onNone: () => ({
				main: import.meta.url,
				server: undefined as unknown as Server,
			}),
			onSome: (deployment) => ({
				env: deployment.env,
				extraFiles: [
					{ destination: AGENT_BUNDLE_DIR, source: deployment.bundleDir },
				],
				main: import.meta.url,
				server: deployment.server,
			}),
		})
	)
);

/**
 * The agent daemon as a background Hetzner Service (no `port`, no `fetch`).
 * At deploy time Alchemy attaches + mounts the Volume at
 * {@link AGENT_VOLUME_MOUNT_PATH} (fstab `nofail`), uploads the bundle and
 * (re)starts the unit — only when the code/bundle hash or env changed.
 */
export default class AgentService extends Service<AgentService>()(
	"Agent",
	agentProps,
	Effect.gen(function* () {
		const deployment = yield* Effect.serviceOption(AgentDeployment);
		if (Option.isSome(deployment)) {
			// Plan time: register the attach + mount binding on this Service.
			yield* MountVolume(deployment.value.volume, {
				path: AGENT_VOLUME_MOUNT_PATH,
			});
		}

		const host = yield* ServerHost;
		yield* host.run(Effect.promise(() => launchAgent()).pipe(Effect.asVoid));
	}).pipe(Effect.provide(MountVolumeLive))
) {}
