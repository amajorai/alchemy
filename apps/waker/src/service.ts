/**
 * `Hetzner.Service` wrapper for the waker daemon (same pattern as
 * apps/agent/src/service.ts).
 *
 * Alchemy bundles THIS file and runs it on the waker VM as a systemd unit
 * under Node. The waker uses Bun APIs (`Bun.listen`, `Bun.udpSocket`), so
 * this unit is a thin launcher: the Platform stack ships a Bun bundle of the
 * waker (`runWaker(loadWakerConfigFromEnv())`, built by
 * `packages/infra/src/waker-bundle.ts`) next to it as
 * `/opt/<unit>/waker/waker.js` via `extraFiles`, and at runtime this module
 * execs it with Bun, forwarding env and signals. When the waker exits the
 * unit exits with the same code and systemd restarts it.
 *
 * One Platform stack may run several wakers (one per location), each a
 * Service with its own logical id: {@link wakerServiceFor} declares them at
 * plan time. All share this module as `main`; inside the bundle the default
 * export runs (props collapse to an inert placeholder because nothing
 * provides {@link WakerDeployment}). Module scope must stay Node-safe.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Server } from "alchemy/Hetzner/Server";
import { Service } from "alchemy/Hetzner/Service";
import { ServerHost } from "alchemy/Server/Process";
import { Context, Effect, Option } from "effect";

/** Unit-relative directory the waker Bun bundle is shipped to. */
export const WAKER_BUNDLE_DIR = "waker";
/** File name of the waker Bun bundle inside {@link WAKER_BUNDLE_DIR}. */
export const WAKER_BUNDLE_FILE = "waker.js";

const BUN_CANDIDATES = [
	"/usr/local/bin/bun",
	"/root/.bun/bin/bun",
	"/usr/bin/bun",
];
/**
 * Pinned Bun installer written by cloud-init (`BUN_INSTALLER_PATH` in
 * packages/infra/src/cloud-init.ts).
 */
const BUN_INSTALLER = "/usr/local/sbin/alchemy-install-bun";
/** SIGKILL backstop after a stop signal (the waker stops in well under 10s). */
const STOP_TIMEOUT_MS = 20_000;

/** Plan-time inputs for a waker unit, provided by the Platform stack. */
export interface WakerDeploymentShape {
	/** Directory holding the waker Bun bundle (`waker.js`), shipped as `waker/`. */
	readonly bundleDir: string;
	/** Environment written to `/opt/<unit>/env` (see `WakerEnvSchema`). */
	readonly env: Record<string, unknown>;
	/**
	 * v7 L5: the waker VM's expected SSH host public key line, pinned by
	 * Alchemy's SSH (patched `ServiceProps.hostPublicKey`). Unset: not pinned.
	 */
	readonly hostPublicKey?: string;
	readonly server: Server;
}

export class WakerDeployment extends Context.Service<
	WakerDeployment,
	WakerDeploymentShape
>()("alchemy-game-cloud/WakerDeployment") {}

const log = (message: string) => {
	console.log(`[waker-launcher] ${message}`);
};

const findBun = (): string | undefined => {
	if (process.env.WAKER_BUN_PATH && existsSync(process.env.WAKER_BUN_PATH)) {
		return process.env.WAKER_BUN_PATH;
	}
	return BUN_CANDIDATES.find((candidate) => existsSync(candidate));
};

/**
 * Cloud-init installs Bun. If it did not (a transient download failure),
 * run the pinned, checksum-verified installer cloud-init wrote
 * ({@link BUN_INSTALLER}); never `curl | bash` (v3 H5). Without the
 * installer the unit fails and systemd retries.
 */
const ensureBun = (): string => {
	const found = findBun();
	if (found) {
		return found;
	}
	if (!existsSync(BUN_INSTALLER)) {
		throw new Error(
			`bun is not installed and ${BUN_INSTALLER} is missing (set WAKER_BUN_PATH or reprovision the VM)`
		);
	}
	log(`bun not found, running ${BUN_INSTALLER}`);
	const result = spawnSync(BUN_INSTALLER, [], {
		env: { ...process.env, HOME: "/root" },
		stdio: "inherit",
	});
	const installed = findBun();
	if (result.status !== 0 || !installed) {
		throw new Error(`bun is not installed and ${BUN_INSTALLER} failed`);
	}
	return installed;
};

/** Run the waker bundle under Bun until it exits, then exit with its code. */
export const launchWaker = (): Promise<never> =>
	new Promise<never>((_resolve, reject) => {
		const unitDir = dirname(fileURLToPath(import.meta.url));
		const entry = join(unitDir, WAKER_BUNDLE_DIR, WAKER_BUNDLE_FILE);
		if (!existsSync(entry)) {
			reject(new Error(`waker bundle missing at ${entry}`));
			return;
		}
		// Under systemd (INVOCATION_ID set) KillMode=control-group signals the
		// waker directly; forwarding would deliver the signal twice.
		const underSystemd = Boolean(process.env.INVOCATION_ID);
		const bun = ensureBun();
		log(`starting ${bun} ${entry}`);
		const child = spawn(bun, [entry], {
			cwd: unitDir,
			env: process.env,
			stdio: "inherit",
		});
		let backstop: ReturnType<typeof setTimeout> | undefined;
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
			process.on(signal, () => {
				if (!underSystemd) {
					log(`received ${signal}, forwarding to the waker`);
					child.kill(signal);
				}
				backstop ??= setTimeout(() => {
					log("waker did not exit in time, sending SIGKILL");
					child.kill("SIGKILL");
				}, STOP_TIMEOUT_MS);
				backstop.unref();
			});
		}
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			log(`waker exited (${code ?? signal})`);
			process.exit(code ?? 1);
		});
	});

const wakerProps = Effect.serviceOption(WakerDeployment).pipe(
	Effect.map(
		Option.match({
			onNone: () => ({
				main: import.meta.url,
				server: undefined as unknown as Server,
			}),
			onSome: (deployment) => ({
				env: deployment.env,
				extraFiles: [
					{ destination: WAKER_BUNDLE_DIR, source: deployment.bundleDir },
				],
				// Only when pinned: a new prop would redeploy every unit.
				...(deployment.hostPublicKey === undefined
					? {}
					: { hostPublicKey: deployment.hostPublicKey }),
				main: import.meta.url,
				server: deployment.server,
			}),
		})
	)
);

const wakerImpl = Effect.gen(function* () {
	const host = yield* ServerHost;
	yield* host.run(Effect.promise(() => launchWaker()).pipe(Effect.asVoid));
});

/** Runtime entry (and the single-waker declaration): logical id "Waker". */
export default class WakerService extends Service<WakerService>()(
	"Waker",
	wakerProps,
	wakerImpl
) {}

/**
 * Declare the waker unit for one location under its own logical id
 * (`WakerService-<location>`), so a stack can run several. Provide
 * {@link WakerDeployment} when yielding it.
 *
 * The id must differ from the waker VM's `Server("Waker-<location>")`:
 * Alchemy keys a stack's resources by logical id regardless of type, so a
 * shared id would hand the Server back instead of declaring the unit.
 */
export const wakerServiceId = (location: string) => `WakerService-${location}`;

export const wakerServiceFor = (location: string) =>
	Service(wakerServiceId(location), wakerProps, wakerImpl);
