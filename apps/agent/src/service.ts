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
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { MountVolume, MountVolumeLive } from "alchemy/Hetzner/MountVolume";
import type { Server } from "alchemy/Hetzner/Server";
import { Service } from "alchemy/Hetzner/Service";
import type { Volume } from "alchemy/Hetzner/Volume";
import { ServerHost } from "alchemy/Server/Process";
import { Context, Effect, Option } from "effect";

import { VOLUME_MOUNT_PATH } from "./volume";

/**
 * Where the Hetzner Volume is mounted on the game VM. Re-exported from
 * `./volume` (runtime-only, Node-safe at module scope) so infra and the agent
 * share one definition.
 */
export const AGENT_VOLUME_MOUNT_PATH = VOLUME_MOUNT_PATH;
/** Unit-relative directory the agent Bun bundle is shipped to. */
export const AGENT_BUNDLE_DIR = "agent";
/** File name of the agent Bun bundle inside {@link AGENT_BUNDLE_DIR}. */
export const AGENT_BUNDLE_FILE = "agent.js";

const BUN_CANDIDATES = [
	"/usr/local/bin/bun",
	"/root/.bun/bin/bun",
	"/usr/bin/bun",
];
/**
 * Pinned Bun installer written by cloud-init (`BUN_INSTALLER_PATH` in
 * packages/infra/src/cloud-init.ts).
 */
export const BUN_INSTALLER = "/usr/local/sbin/alchemy-install-bun";
/**
 * SIGKILL backstop after a stop signal. The agent's graceful stop (game stop
 * command, then SIGTERM/`docker stop`) takes up to ~60s.
 */
const STOP_TIMEOUT_MS = 90_000;
/**
 * `TimeoutStopSec` for the unit. Alchemy's rendered unit file does not set it
 * (systemd default: 90s, the same as the backstop), so the launcher adds a
 * runtime drop-in — see {@link ensureStopTimeout}.
 */
const UNIT_STOP_TIMEOUT_SEC = 120;
const STOP_TIMEOUT_DROP_IN = "50-alchemy-stop-timeout.conf";
/** The container egress policy unit cloud-init writes (v3 H4). */
export const EGRESS_UNIT = "alchemy-egress.service";
const EGRESS_UNIT_FILE = `/etc/systemd/system/${EGRESS_UNIT}`;
const UNIT_FROM_CGROUP = /\/([A-Za-z0-9:_.@-]+\.service)$/m;

/**
 * The agent's default state dir (`AGENT_STATE_DIR`, on the VM's root disk;
 * cloud-init creates it root-only).
 */
export const DEFAULT_STATE_DIR = "/var/lib/alchemy-agent";
/**
 * Root-only directory on the Volume holding the agent state files that must
 * survive hibernation and VM replacement (v4 F9). The rest of the state dir
 * (`state.json`, `game.pid`) stays per VM on purpose: a fresh VM must take
 * its runtime config from the control plane's `welcome`, never from a
 * stale copy.
 */
export const PERSISTENT_STATE_DIR = `${AGENT_VOLUME_MOUNT_PATH}/.alchemy-agent`;
/**
 * State files mirrored to {@link PERSISTENT_STATE_DIR}: the SFTP host key
 * (`SFTP_HOST_KEY_FILE` in `@alchemy/shared/sftp`; not imported so the
 * launcher bundle stays free of the shared contract and zod).
 */
export const PERSISTENT_STATE_FILES = ["sftp_host_ed25519"] as const;
/** How often the launcher mirrors new persistent state files to the Volume. */
const PERSIST_SYNC_INTERVAL_MS = 15_000;
/** How long the launcher waits for the Volume before starting the agent anyway. */
const PERSIST_MOUNT_WAIT_MS = 120_000;
const PERSIST_MOUNT_POLL_MS = 2000;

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
	/**
	 * v7 L5: the VM's expected SSH host public key line. Alchemy's SSH pins
	 * it (patched `ServiceProps.hostPublicKey`) and fails a deploy with
	 * `host_key_mismatch:` on any other key. Unset: not pinned.
	 */
	readonly hostPublicKey?: string;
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
			`bun is not installed and ${BUN_INSTALLER} is missing (set AGENT_BUN_PATH or reprovision the VM)`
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

/** The systemd unit this process runs in, from `/proc/self/cgroup`. */
const currentUnitName = (): string | undefined => {
	try {
		return UNIT_FROM_CGROUP.exec(
			readFileSync("/proc/self/cgroup", "utf8")
		)?.[1];
	} catch {
		// Not on Linux / no procfs: leave the unit as rendered.
	}
};

/**
 * Give the unit `TimeoutStopSec=120` via a drop-in under `/run` (cleared on
 * reboot and rewritten on every start, so nothing outlives the unit when
 * Alchemy removes it). Best-effort: without it systemd SIGKILLs at its 90s
 * default, which still covers the agent's ~60s graceful stop.
 */
const ensureStopTimeout = (): void => {
	const unit = currentUnitName();
	if (!unit) {
		log("could not determine the systemd unit; keeping its stop timeout");
		return;
	}
	const dir = `/run/systemd/system/${unit}.d`;
	const file = join(dir, STOP_TIMEOUT_DROP_IN);
	const content = `[Service]\nTimeoutStopSec=${UNIT_STOP_TIMEOUT_SEC}\n`;
	try {
		if (existsSync(file) && readFileSync(file, "utf8") === content) {
			return;
		}
		mkdirSync(dir, { recursive: true });
		writeFileSync(file, content);
		const reload = spawnSync("systemctl", ["daemon-reload"], {
			stdio: "inherit",
		});
		if (reload.status !== 0) {
			log("systemctl daemon-reload failed; stop timeout applies later");
			return;
		}
		log(`set TimeoutStopSec=${UNIT_STOP_TIMEOUT_SEC} for ${unit}`);
	} catch (error) {
		log(`could not set the stop timeout for ${unit}: ${String(error)}`);
	}
};

export interface EgressPolicyDeps {
	readonly exists: (path: string) => boolean;
	/** Runs a command to completion and returns its exit status. */
	readonly run: (command: string, args: readonly string[]) => number | null;
}

const defaultEgressDeps: EgressPolicyDeps = {
	exists: existsSync,
	run: (command, args) =>
		spawnSync(command, [...args], { stdio: "inherit" }).status,
};

/**
 * v3 H4: apply the container egress policy before the agent can start (or
 * autostart) a game container. `systemctl start` on the oneshot unit runs
 * `alchemy-egress` (or waits for a run the timer already started); the
 * script exits non-zero unless the game bridge's DOCKER-USER jump is in
 * place. On failure the launcher refuses to run the agent and systemd
 * retries in 5 seconds, so a game never runs without the policy. Hosts
 * provisioned before H4 have no unit and are left as they are.
 */
export const ensureEgressPolicy = (
	deps: EgressPolicyDeps = defaultEgressDeps
): void => {
	if (!deps.exists(EGRESS_UNIT_FILE)) {
		return;
	}
	const status = deps.run("systemctl", ["start", EGRESS_UNIT]);
	if (status !== 0) {
		throw new Error(
			`${EGRESS_UNIT} failed (exit ${status ?? "signal"}); refusing to start the agent without the container egress policy (journalctl -u ${EGRESS_UNIT})`
		);
	}
};

/**
 * v3 H3: the unit directory holds the agent token (`env`). On every start
 * make it root-only (`700` dir, `600` env) and refuse to run when either is
 * not owned by root — game containers and file-manager helpers run as the
 * game's uid and must never be able to read or swap them.
 */
export const hardenUnitDir = (unitDir: string): void => {
	const envFile = join(unitDir, "env");
	chmodSync(unitDir, 0o700);
	if (existsSync(envFile)) {
		chmodSync(envFile, 0o600);
	}
	for (const path of [unitDir, envFile]) {
		const stat = statSync(path, { throwIfNoEntry: false });
		if (stat && stat.uid !== 0) {
			throw new Error(
				`${path} is owned by uid ${stat.uid}, not root; refusing to start the agent`
			);
		}
	}
};

export interface PersistentStateOptions {
	/** Default: the mount point is on another device than its parent. */
	readonly isMounted?: (path: string) => boolean;
	/** Where the Volume is mounted (default {@link AGENT_VOLUME_MOUNT_PATH}). */
	readonly mountPath?: string;
	/** Default {@link PERSISTENT_STATE_DIR}. */
	readonly persistDir?: string;
	/** The agent's `AGENT_STATE_DIR`. */
	readonly stateDir: string;
}

export interface PersistentStateResult {
	/** Files copied from the Volume into the state dir. */
	readonly installed: string[];
	/** Files copied from the state dir to the Volume. */
	readonly saved: string[];
	/** Why nothing was done, if so. */
	readonly skipped?: "not_mounted" | "state_on_volume";
}

/** A mount point is a directory on another device than its parent. */
export const isMountPoint = (path: string): boolean => {
	const self = statSync(path, { throwIfNoEntry: false });
	const parent = statSync(dirname(path), { throwIfNoEntry: false });
	return Boolean(self?.isDirectory() && parent && self.dev !== parent.dev);
};

/** Contents of a regular file (never through a symlink), or undefined. */
const readRegularFile = (path: string): Buffer | undefined => {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	return stat?.isFile() ? readFileSync(path) : undefined;
};

/** Write a 0600 file atomically (temp file + rename in the same directory). */
const writePrivateFile = (path: string, content: Buffer): void => {
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, content, { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, path);
};

const isInside = (child: string, parent: string): boolean => {
	const rel = relative(parent, child);
	return rel === "" || !(rel.startsWith("..") || rel.startsWith("/"));
};

/**
 * Mirror {@link PERSISTENT_STATE_FILES} between the agent state dir and the
 * Volume. The Volume copy is the identity: when it exists it is installed
 * into the state dir (replacing a differing local file); a local file is
 * saved to the Volume only while the Volume has none. Symlinks are never
 * followed. Does nothing until the Volume is mounted (writing below the
 * mount point would land on the root disk and be hidden later).
 */
export const syncPersistentState = (
	options: PersistentStateOptions
): PersistentStateResult => {
	const mountPath = options.mountPath ?? AGENT_VOLUME_MOUNT_PATH;
	const persistDir = options.persistDir ?? PERSISTENT_STATE_DIR;
	if (isInside(options.stateDir, mountPath)) {
		return { installed: [], saved: [], skipped: "state_on_volume" };
	}
	if (!(options.isMounted ?? isMountPoint)(mountPath)) {
		return { installed: [], saved: [], skipped: "not_mounted" };
	}
	mkdirSync(persistDir, { mode: 0o700, recursive: true });
	chmodSync(persistDir, 0o700);
	mkdirSync(options.stateDir, { mode: 0o700, recursive: true });
	const installed: string[] = [];
	const saved: string[] = [];
	for (const file of PERSISTENT_STATE_FILES) {
		const persistedPath = join(persistDir, file);
		const localPath = join(options.stateDir, file);
		const persisted = readRegularFile(persistedPath);
		const local = readRegularFile(localPath);
		if (persisted) {
			if (!local?.equals(persisted)) {
				writePrivateFile(localPath, persisted);
				installed.push(file);
			}
		} else if (local && !lstatSync(persistedPath, { throwIfNoEntry: false })) {
			writePrivateFile(persistedPath, local);
			saved.push(file);
		}
	}
	return { installed, saved };
};

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** Best-effort {@link syncPersistentState} that logs instead of throwing. */
const syncPersistentStateLogged = (stateDir: string): boolean => {
	try {
		const result = syncPersistentState({ stateDir });
		for (const file of result.installed) {
			log(`restored ${file} from ${PERSISTENT_STATE_DIR}`);
		}
		for (const file of result.saved) {
			log(`saved ${file} to ${PERSISTENT_STATE_DIR}`);
		}
		return result.skipped !== "not_mounted";
	} catch (error) {
		log(`could not sync the persistent agent state: ${String(error)}`);
		return true;
	}
};

/**
 * Before the agent starts: wait (bounded) for the Volume and restore the
 * persistent state files, so the agent never generates a new SFTP host key
 * while the persisted one is still being mounted. Then keep mirroring new
 * files (a host key generated when SFTP is first enabled) every
 * {@link PERSIST_SYNC_INTERVAL_MS}.
 */
const preparePersistentState = async (): Promise<void> => {
	const stateDir = process.env.AGENT_STATE_DIR?.trim() || DEFAULT_STATE_DIR;
	const deadline = Date.now() + PERSIST_MOUNT_WAIT_MS;
	while (!syncPersistentStateLogged(stateDir) && Date.now() < deadline) {
		await sleep(PERSIST_MOUNT_POLL_MS);
	}
	setInterval(() => {
		syncPersistentStateLogged(stateDir);
	}, PERSIST_SYNC_INTERVAL_MS).unref();
};

/** Run the agent bundle under Bun until it exits, then exit with its code. */
export const launchAgent = async (): Promise<never> => {
	if (process.env.INVOCATION_ID) {
		await preparePersistentState();
	}
	return await runAgentProcess();
};

const runAgentProcess = (): Promise<never> =>
	new Promise<never>((_resolve, reject) => {
		const unitDir = dirname(fileURLToPath(import.meta.url));
		const entry = join(unitDir, AGENT_BUNDLE_DIR, AGENT_BUNDLE_FILE);
		if (!existsSync(entry)) {
			reject(new Error(`agent bundle missing at ${entry}`));
			return;
		}
		// systemd sets INVOCATION_ID for every unit process. There
		// KillMode=control-group already signals the whole cgroup (the agent
		// included); forwarding would deliver a second SIGTERM, which makes the
		// agent skip its graceful game stop.
		const underSystemd = Boolean(process.env.INVOCATION_ID);
		if (underSystemd) {
			try {
				hardenUnitDir(unitDir);
				ensureEgressPolicy();
			} catch (error) {
				reject(error);
				return;
			}
			ensureStopTimeout();
		}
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
				if (underSystemd) {
					log(`received ${signal}; systemd signals the agent directly`);
				} else {
					log(`received ${signal}, forwarding to the agent`);
					child.kill(signal);
				}
				backstop ??= setTimeout(() => {
					log("agent did not exit in time, sending SIGKILL");
					child.kill("SIGKILL");
				}, STOP_TIMEOUT_MS);
				backstop.unref();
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
