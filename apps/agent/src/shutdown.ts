import { readFile } from "node:fs/promises";
import type {
	PrepareShutdownReason,
	PrepareShutdownResult,
	RpcMethod,
} from "@alchemy/shared/protocol";
import { AgentError } from "./errors";
import type { CommandRunner } from "./health";
import { createLogger } from "./log";
import { isWithin } from "./paths";
import type { RpcHandlers } from "./rpc";
import { exec, lastLine, sleep } from "./util";

const log = createLogger("shutdown");

/**
 * RPCs that keep working between `host.prepareShutdown` and
 * `host.cancelShutdown` (v6 M1): reads and the host methods. Every other
 * method mutates the game, its files or its backups and answers `busy`.
 */
export const SHUTDOWN_ALLOWED_METHODS: ReadonlySet<RpcMethod> =
	new Set<RpcMethod>([
		"console.history",
		"fs.list",
		"fs.readChunk",
		"fs.readText",
		"fs.search",
		"fs.stat",
		"host.cancelShutdown",
		"host.prepareShutdown",
		"players.list",
		"sftp.revoke",
		"sftp.status",
		"status.get",
	]);

/** Wait before the single retry of an `umount` that failed with EBUSY. */
export const UMOUNT_BUSY_RETRY_MS = 2000;
/** How long `host.prepareShutdown` waits for mutating RPCs already running. */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 60_000;
const ROOT_MOUNT = "/";
const BUSY = /busy/i;
const OCTAL_ESCAPE = /\\([0-7]{3})/g;
const MOUNTINFO_SEPARATOR = " - ";

/** One line of `/proc/self/mountinfo`. */
export interface MountInfoEntry {
	fsType: string;
	mountId: number;
	mountPoint: string;
	parentId: number;
	source: string;
}

function unescapeMountField(field: string): string {
	return field.replace(OCTAL_ESCAPE, (_, octal: string) =>
		String.fromCharCode(Number.parseInt(octal, 8))
	);
}

/**
 * Parse `/proc/self/mountinfo` (proc(5)):
 * `id parent major:minor root mountpoint options [optional...] - fstype source superoptions`.
 * Malformed lines are skipped.
 */
export function parseMountInfo(text: string): MountInfoEntry[] {
	const entries: MountInfoEntry[] = [];
	for (const line of text.split("\n")) {
		const separator = line.indexOf(MOUNTINFO_SEPARATOR);
		if (separator === -1) {
			continue;
		}
		const head = line.slice(0, separator).trim().split(" ");
		const tail = line
			.slice(separator + MOUNTINFO_SEPARATOR.length)
			.trim()
			.split(" ");
		const [id, parent, , , mountPoint] = head;
		const [fsType, source] = tail;
		const mountId = Number(id);
		const parentId = Number(parent);
		if (
			!(mountPoint && fsType) ||
			Number.isNaN(mountId) ||
			Number.isNaN(parentId)
		) {
			continue;
		}
		entries.push({
			fsType,
			mountId,
			mountPoint: unescapeMountField(mountPoint),
			parentId,
			source: unescapeMountField(source ?? ""),
		});
	}
	return entries;
}

/**
 * The mount holding `path`: the entry with the longest mount point that
 * contains it (the last one wins when several are stacked on one point,
 * like the kernel's view).
 */
export function mountHolding(
	entries: readonly MountInfoEntry[],
	path: string
): MountInfoEntry | null {
	let found: MountInfoEntry | null = null;
	for (const entry of entries) {
		if (!isWithin(path, entry.mountPoint)) {
			continue;
		}
		if (!found || entry.mountPoint.length >= found.mountPoint.length) {
			found = entry;
		}
	}
	return found;
}

/**
 * Mount points strictly below `mountPoint` (the backups bind mount on the
 * Volume, v3 H2), deepest first: the order they must be unmounted in.
 */
export function mountPointsBelow(
	entries: readonly MountInfoEntry[],
	mountPoint: string
): string[] {
	const below = new Set<string>();
	for (const entry of entries) {
		if (
			entry.mountPoint !== mountPoint &&
			isWithin(entry.mountPoint, mountPoint)
		) {
			below.add(entry.mountPoint);
		}
	}
	return [...below].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

export interface HostShutdownOptions {
	/** Re-applies mounts that are not in fstab (the backups bind) after a remount. */
	afterRemount?: () => Promise<void>;
	/** Wait before the single EBUSY retry (default {@link UMOUNT_BUSY_RETRY_MS}). */
	busyRetryMs?: number;
	dataDir: string;
	/** Max wait for running mutating RPCs (default {@link SHUTDOWN_DRAIN_TIMEOUT_MS}). */
	drainTimeoutMs?: number;
	/** Injected for tests (default: `/proc/self/mountinfo`). */
	readMountInfo?: () => Promise<string>;
	/** Restart the timers and listeners stopped by `suspend`. */
	resume: () => Promise<void>;
	/** Runs a command (default {@link exec}). Injected for tests. */
	run?: CommandRunner;
	/** Only the docker runtime (production VMs) unmounts the data volume. */
	runtime: "docker" | "process";
	sleep?: (ms: number) => Promise<void>;
	/** Stop the game gracefully; resolves to whether it was running. */
	stopGame: () => Promise<boolean>;
	/** Stop timers and listeners (players poll, stats/du, health, SFTP, upload sweeper). */
	suspend: () => Promise<void>;
}

const defaultRun: CommandRunner = (args) =>
	exec(args, { timeoutMs: COMMAND_TIMEOUT_MS });

/**
 * v6 M1 (feature "prepare-shutdown"): get the VM ready to be deleted.
 * `prepare` enters the shutting-down state (mutating RPCs answer `busy`,
 * see {@link guard}), stops timers and the game, syncs and unmounts the
 * filesystem holding the data dir; `cancel` undoes it. Both are idempotent
 * and serialized.
 */
export class HostShutdown {
	private readonly options: HostShutdownOptions;
	private readonly run: CommandRunner;
	private readonly wait: (ms: number) => Promise<void>;
	private shuttingDown = false;
	private stoppedGame = false;
	/** The mount point this agent unmounted, or null. */
	private unmountedAt: string | null = null;
	/** Mounts below {@link unmountedAt} that were unmounted with it. */
	private unmountedBelow: string[] = [];
	private queue: Promise<unknown> = Promise.resolve();
	private inFlight = 0;
	private readonly drained: (() => void)[] = [];

	constructor(options: HostShutdownOptions) {
		this.options = options;
		this.run = options.run ?? defaultRun;
		this.wait = options.sleep ?? sleep;
	}

	/** True between `host.prepareShutdown` and `host.cancelShutdown`. */
	get active(): boolean {
		return this.shuttingDown;
	}

	/**
	 * Wrap the RPC handlers: while shutting down, every method outside
	 * {@link SHUTDOWN_ALLOWED_METHODS} answers `busy`; mutating calls that are
	 * already running are counted so `prepare` can wait for them.
	 */
	guard(handlers: RpcHandlers): RpcHandlers {
		const guarded: Record<string, (params: unknown) => Promise<unknown>> = {};
		for (const [method, handler] of Object.entries(handlers) as [
			RpcMethod,
			((params: unknown) => Promise<unknown>) | undefined,
		][]) {
			if (!handler) {
				continue;
			}
			if (SHUTDOWN_ALLOWED_METHODS.has(method)) {
				guarded[method] = handler;
				continue;
			}
			guarded[method] = async (params) => {
				if (this.shuttingDown) {
					throw new AgentError(
						"busy",
						"The server is shutting down for a host change"
					);
				}
				this.inFlight += 1;
				try {
					return await handler(params);
				} finally {
					this.inFlight -= 1;
					if (this.inFlight === 0) {
						for (const resolve of this.drained.splice(0)) {
							resolve();
						}
					}
				}
			};
		}
		return guarded as unknown as RpcHandlers;
	}

	/** `host.prepareShutdown`. */
	prepare(params: {
		reason: PrepareShutdownReason;
		unmount: boolean;
	}): Promise<PrepareShutdownResult> {
		return this.serialize(() => this.doPrepare(params));
	}

	/**
	 * `host.cancelShutdown`. Rejects (and stays shutting down) when the data
	 * Volume cannot be remounted, so the game never resumes onto the root disk.
	 */
	cancel(): Promise<{ ok: true; remounted: boolean }> {
		return this.serialize(() => this.doCancel());
	}

	private serialize<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.queue.then(fn, fn);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private async doPrepare(params: {
		reason: PrepareShutdownReason;
		unmount: boolean;
	}): Promise<PrepareShutdownResult> {
		const startedAt = Date.now();
		if (!this.shuttingDown) {
			this.shuttingDown = true;
			log.info("preparing the host shutdown", {
				reason: params.reason,
				unmount: params.unmount,
			});
			await this.options
				.suspend()
				.catch((error) => log.warn("could not stop every timer", error));
		}
		const [stopped] = await Promise.all([
			this.options.stopGame().catch((error: unknown) => {
				log.error("could not stop the game gracefully", error);
				return false;
			}),
			this.drain(),
		]);
		this.stoppedGame ||= stopped;
		const synced = await this.sync();
		if (params.unmount && this.unmountedAt === null) {
			await this.unmountData();
		}
		const result: PrepareShutdownResult = {
			durationMs: Math.max(0, Date.now() - startedAt),
			ok: true,
			stoppedGame: this.stoppedGame,
			synced,
			unmounted: this.unmountedAt !== null,
		};
		log.info("host ready for shutdown", { ...result, reason: params.reason });
		return result;
	}

	private async doCancel(): Promise<{ ok: true; remounted: boolean }> {
		if (!this.shuttingDown) {
			return { ok: true, remounted: false };
		}
		let remounted = false;
		const mountPoint = this.unmountedAt;
		if (mountPoint !== null) {
			if (!(await this.remount(mountPoint))) {
				// Keep shuttingDown/unmountedAt: never resume onto the empty mount
				// point on the root disk. The guard keeps answering `busy`, and a
				// later cancel retries the mount.
				throw new AgentError(
					"internal",
					`Could not remount ${mountPoint}; the server stays stopped`
				);
			}
			remounted = true;
		} else if (this.unmountedBelow.length > 0) {
			// The data mount stayed busy but nested mounts were released.
			await this.restoreNestedMounts();
		}
		this.shuttingDown = false;
		this.stoppedGame = false;
		this.unmountedAt = null;
		this.unmountedBelow = [];
		await this.options
			.resume()
			.catch((error) => log.error("could not restart every timer", error));
		log.info("host shutdown cancelled", { remounted });
		return { ok: true, remounted };
	}

	/** Wait (bounded) for mutating RPCs that started before the shutdown. */
	private async drain(): Promise<void> {
		if (this.inFlight === 0) {
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = new Promise<void>((resolve) => this.drained.push(resolve));
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				log.warn("mutating requests still running at shutdown", {
					inFlight: this.inFlight,
				});
				resolve();
			}, this.options.drainTimeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS);
		});
		try {
			await Promise.race([done, timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async sync(): Promise<boolean> {
		try {
			const result = await this.run(["sync"]);
			if (result.code !== 0) {
				log.warn("sync failed", { error: lastLine(result.stderr) });
			}
			return result.code === 0;
		} catch (error) {
			log.warn("sync failed", error);
			return false;
		}
	}

	private async readMounts(): Promise<MountInfoEntry[] | null> {
		const read =
			this.options.readMountInfo ??
			(() => readFile("/proc/self/mountinfo", "utf8"));
		try {
			return parseMountInfo(await read());
		} catch (error) {
			log.warn("could not read the mount table", error);
			return null;
		}
	}

	/** Unmount the filesystem holding the data dir when it is a separate mount. */
	private async unmountData(): Promise<void> {
		if (this.options.runtime !== "docker") {
			log.debug("not unmounting: process runtime");
			return;
		}
		const mounts = await this.readMounts();
		const holding = mounts ? mountHolding(mounts, this.options.dataDir) : null;
		if (!(mounts && holding) || holding.mountPoint === ROOT_MOUNT) {
			log.info("not unmounting: the data dir is not on a separate mount", {
				dataDir: this.options.dataDir,
			});
			return;
		}
		const below = mountPointsBelow(mounts, holding.mountPoint);
		const done: string[] = [];
		for (const path of [...below, holding.mountPoint]) {
			if (!(await this.umount(path))) {
				// Leave the rest mounted; cancel re-applies the nested ones.
				this.unmountedBelow = done;
				return;
			}
			done.push(path);
		}
		this.unmountedBelow = below;
		this.unmountedAt = holding.mountPoint;
	}

	/** `umount <path>`, retried once after EBUSY. Never lazy (`-l`). */
	private async umount(path: string): Promise<boolean> {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const result = await this.run(["umount", path]);
				if (result.code === 0) {
					log.info("unmounted", { path });
					return true;
				}
				const error = lastLine(result.stderr) || `exit ${result.code}`;
				if (attempt === 0 && BUSY.test(result.stderr)) {
					log.warn("umount busy; retrying", { error, path });
					await this.wait(this.options.busyRetryMs ?? UMOUNT_BUSY_RETRY_MS);
					continue;
				}
				log.error("umount failed", { error, path });
				return false;
			} catch (error) {
				log.error("umount failed", error);
				return false;
			}
		}
		return false;
	}

	/** `mount <mountPoint>` from fstab, then re-apply the nested mounts. */
	private async remount(mountPoint: string): Promise<boolean> {
		try {
			const result = await this.run(["mount", mountPoint]);
			if (result.code !== 0) {
				log.error("remount failed", {
					error: lastLine(result.stderr) || `exit ${result.code}`,
					mountPoint,
				});
				return false;
			}
		} catch (error) {
			log.error("remount failed", error);
			return false;
		}
		if (this.unmountedBelow.length > 0) {
			await this.restoreNestedMounts();
		}
		return true;
	}

	private async restoreNestedMounts(): Promise<void> {
		await this.options
			.afterRemount?.()
			.catch((error) => log.warn("could not restore nested mounts", error));
	}
}
