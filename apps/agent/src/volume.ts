import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isWithin } from "./paths";
import { exec, lastLine, sleep } from "./util";

/** Where the Hetzner Volume is mounted on game VMs (same as service.ts). */
export const VOLUME_MOUNT_PATH = "/mnt/gamevol";
const VOLUME_WAIT_MS = 120_000;
const VOLUME_POLL_MS = 2000;

/** True when `path` is a mount point (different device than its parent). */
export async function isMountpoint(path: string): Promise<boolean> {
	try {
		const [self, parent] = await Promise.all([stat(path), stat(dirname(path))]);
		return self.dev !== parent.dev;
	} catch {
		return false;
	}
}

export interface WaitForVolumeOptions {
	isMounted?: (path: string) => Promise<boolean>;
	mountPath?: string;
	/** Try to mount it (fstab entry) while waiting. */
	nudge?: (path: string) => Promise<void>;
	pollMs?: number;
	timeoutMs?: number;
}

/**
 * The volume's fstab entry is `nofail`, so systemd does not order the agent
 * unit after the mount. When any of `paths` lives on the volume, wait for it
 * to be mounted instead of creating the data dir on the root disk (and
 * starting the game on an empty world there). Throws after the timeout so the
 * agent exits non-zero and systemd restarts it.
 */
export async function waitForVolume(
	paths: string[],
	options: WaitForVolumeOptions = {}
): Promise<void> {
	const mountPath = options.mountPath ?? VOLUME_MOUNT_PATH;
	if (!paths.some((path) => path !== mountPath && isWithin(path, mountPath))) {
		return;
	}
	const isMounted = options.isMounted ?? isMountpoint;
	const nudge =
		options.nudge ??
		(async (path: string) => {
			await exec(["mount", path], { timeoutMs: 30_000 }).catch(() => undefined);
		});
	const deadline = Date.now() + (options.timeoutMs ?? VOLUME_WAIT_MS);
	let nudged = false;
	while (!(await isMounted(mountPath))) {
		if (Date.now() >= deadline) {
			throw new Error(
				`${mountPath} is not mounted; refusing to start on the root disk`
			);
		}
		if (!nudged) {
			nudged = true;
			await nudge(mountPath);
			continue;
		}
		await sleep(options.pollMs ?? VOLUME_POLL_MS);
	}
}

export interface MountEntry {
	device: string;
	fsType: string;
	mountPoint: string;
	options: string;
}

const OCTAL_ESCAPE = /\\([0-7]{3})/g;
const WHITESPACE = /\s+/;
const BLOCK_COUNT = /^Block count:\s+(\d+)/m;
const BLOCK_SIZE = /^Block size:\s+(\d+)/m;
const EXT_FILESYSTEMS = new Set(["ext2", "ext3", "ext4"]);
/** Grow only when the device is at least this much larger than the filesystem. */
const GROW_THRESHOLD_BYTES = 64 * 1024 * 1024;
const RESIZE_TIMEOUT_MS = 10 * 60 * 1000;

/** `/proc/self/mounts` escapes spaces etc. as octal (`\040`). */
function unescapeMountField(field: string): string {
	return field.replace(OCTAL_ESCAPE, (_, octal: string) =>
		String.fromCharCode(Number.parseInt(octal, 8))
	);
}

/** Parse a mount table (`/proc/self/mounts` format). */
export function parseMountTable(text: string): MountEntry[] {
	const entries: MountEntry[] = [];
	for (const line of text.split("\n")) {
		const [device, mountPoint, fsType, options] = line.trim().split(WHITESPACE);
		if (!(device && mountPoint && fsType)) {
			continue;
		}
		entries.push({
			device: unescapeMountField(device),
			fsType,
			mountPoint: unescapeMountField(mountPoint),
			options: options ?? "",
		});
	}
	return entries;
}

/** The entry mounted at `mountPath` (the last one wins, like the kernel's view). */
export function findMount(
	entries: readonly MountEntry[],
	mountPath: string
): MountEntry | null {
	let found: MountEntry | null = null;
	for (const entry of entries) {
		if (entry.mountPoint === mountPath) {
			found = entry;
		}
	}
	return found;
}

/** Filesystem size from `dumpe2fs -h` output (block count x block size). */
export function parseDumpe2fsSize(text: string): number | null {
	const count = BLOCK_COUNT.exec(text)?.[1];
	const size = BLOCK_SIZE.exec(text)?.[1];
	return count && size ? Number(count) * Number(size) : null;
}

export type GrowResult =
	| { grown: true; fromBytes: number; toBytes: number }
	| { grown: false; reason: string };

export interface GrowOptions {
	mountPath?: string;
	/** Injected for tests. */
	readMounts?: () => Promise<string>;
	run?: typeof exec;
}

/**
 * After a plan change grew the Hetzner Volume (F6), grow the mounted ext4
 * filesystem to the size of its block device with an online `resize2fs`.
 * Idempotent; never throws (failures are reported as `grown: false`).
 */
export async function growVolumeFilesystem(
	options: GrowOptions = {}
): Promise<GrowResult> {
	const mountPath = options.mountPath ?? VOLUME_MOUNT_PATH;
	const run = options.run ?? exec;
	const readMounts =
		options.readMounts ?? (() => readFile("/proc/self/mounts", "utf8"));
	try {
		const mount = findMount(parseMountTable(await readMounts()), mountPath);
		if (!mount) {
			return { grown: false, reason: `${mountPath} is not mounted` };
		}
		if (!EXT_FILESYSTEMS.has(mount.fsType)) {
			return { grown: false, reason: `unsupported filesystem ${mount.fsType}` };
		}
		const [device, fs] = await Promise.all([
			run(["blockdev", "--getsize64", mount.device], { timeoutMs: 30_000 }),
			run(["dumpe2fs", "-h", mount.device], { timeoutMs: 30_000 }),
		]);
		const deviceBytes = Number(device.stdout.trim());
		const fsBytes = parseDumpe2fsSize(fs.stdout);
		if (
			device.code !== 0 ||
			!Number.isFinite(deviceBytes) ||
			fsBytes === null
		) {
			return {
				grown: false,
				reason: `could not read sizes: ${lastLine(device.stderr) || lastLine(fs.stderr) || "unknown error"}`,
			};
		}
		if (deviceBytes - fsBytes < GROW_THRESHOLD_BYTES) {
			return { grown: false, reason: "filesystem already fills the device" };
		}
		const resized = await run(["resize2fs", mount.device], {
			timeoutMs: RESIZE_TIMEOUT_MS,
		});
		if (resized.code !== 0) {
			return {
				grown: false,
				reason: `resize2fs failed: ${lastLine(resized.stderr) || `exit ${resized.code}`}`,
			};
		}
		return { fromBytes: fsBytes, grown: true, toBytes: deviceBytes };
	} catch (error) {
		return {
			grown: false,
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Mount options the Volume always carries (v3 H2): no setuid, no devices. */
export const VOLUME_MOUNT_OPTIONS = ["nosuid", "nodev"] as const;
/** The backups directory is additionally never executable. */
export const BACKUP_MOUNT_OPTIONS = ["noexec", "nosuid", "nodev"] as const;
const FSTAB_PATH = "/etc/fstab";
const MOUNT_TIMEOUT_MS = 30_000;

/** Options from `required` missing in a comma separated option list. */
export function missingMountOptions(
	options: string,
	required: readonly string[]
): string[] {
	const present = new Set(options.split(","));
	return required.filter((option) => !present.has(option));
}

/**
 * Add `required` options to the fstab entry of `mountPath`. Comments and
 * other entries are kept byte for byte. Returns null when nothing changed.
 */
export function hardenFstab(
	text: string,
	mountPath: string,
	required: readonly string[]
): string | null {
	let changed = false;
	const lines = text.split("\n").map((line) => {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) {
			return line;
		}
		const fields = trimmed.split(WHITESPACE);
		const [device, mountPoint, fsType, options = "defaults", ...rest] = fields;
		if (!(device && mountPoint && fsType)) {
			return line;
		}
		if (unescapeMountField(mountPoint) !== mountPath) {
			return line;
		}
		const missing = missingMountOptions(options, required);
		if (missing.length === 0) {
			return line;
		}
		changed = true;
		return [
			device,
			mountPoint,
			fsType,
			[options, ...missing].join(","),
			...rest,
		].join(" ");
	});
	return changed ? lines.join("\n") : null;
}

export interface HardenMountsOptions {
	/** Directory to bind-mount onto itself `noexec` (on the Volume). */
	backupDir?: string;
	mountPath?: string;
	/** Injected for tests. */
	readFstab?: () => Promise<string>;
	readMounts?: () => Promise<string>;
	run?: typeof exec;
	writeFstab?: (text: string) => Promise<void>;
}

export interface HardenMountsResult {
	/** What was changed (empty when everything was already hardened). */
	actions: string[];
	/** Steps that failed (never thrown). */
	errors: string[];
}

async function writeFileAtomic(path: string, text: string): Promise<void> {
	const temp = `${path}.alchemy-tmp`;
	await writeFile(temp, text, { mode: 0o644 });
	await rename(temp, path);
}

/**
 * Remount the Volume `nosuid,nodev` (and persist that in its fstab entry),
 * and bind-mount the backups directory onto itself `noexec,nosuid,nodev`
 * (v3 H2): game code can no longer plant working setuid binaries or device
 * nodes on the Volume, and nothing in the backups directory runs. Idempotent
 * (re-run at every agent start); never throws.
 */
export async function hardenVolumeMounts(
	options: HardenMountsOptions = {}
): Promise<HardenMountsResult> {
	const mountPath = options.mountPath ?? VOLUME_MOUNT_PATH;
	const run = options.run ?? exec;
	const readMounts =
		options.readMounts ?? (() => readFile("/proc/self/mounts", "utf8"));
	const readFstab = options.readFstab ?? (() => readFile(FSTAB_PATH, "utf8"));
	const writeFstab =
		options.writeFstab ?? ((text: string) => writeFileAtomic(FSTAB_PATH, text));
	const result: HardenMountsResult = { actions: [], errors: [] };
	const step = async (label: string, fn: () => Promise<boolean>) => {
		try {
			if (await fn()) {
				result.actions.push(label);
			}
		} catch (error) {
			result.errors.push(
				`${label}: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	};
	const mounts = await readMounts()
		.then(parseMountTable)
		.catch(() => null);
	const volume = mounts ? findMount(mounts, mountPath) : null;
	if (!(mounts && volume)) {
		result.errors.push(`${mountPath} is not mounted`);
		return result;
	}
	await step(
		`remount ${mountPath} ${VOLUME_MOUNT_OPTIONS.join(",")}`,
		async () => {
			if (
				missingMountOptions(volume.options, VOLUME_MOUNT_OPTIONS).length === 0
			) {
				return false;
			}
			const remounted = await run(
				["mount", "-o", `remount,${VOLUME_MOUNT_OPTIONS.join(",")}`, mountPath],
				{ timeoutMs: MOUNT_TIMEOUT_MS }
			);
			if (remounted.code !== 0) {
				throw new Error(lastLine(remounted.stderr) || `exit ${remounted.code}`);
			}
			return true;
		}
	);
	await step(`fstab ${mountPath}`, async () => {
		const next = hardenFstab(
			await readFstab(),
			mountPath,
			VOLUME_MOUNT_OPTIONS
		);
		if (next === null) {
			return false;
		}
		await writeFstab(next);
		return true;
	});
	const { backupDir } = options;
	if (backupDir && backupDir !== mountPath && isWithin(backupDir, mountPath)) {
		await step(
			`bind ${backupDir} ${BACKUP_MOUNT_OPTIONS.join(",")}`,
			async () => {
				const existing = findMount(mounts, backupDir);
				if (
					existing &&
					missingMountOptions(existing.options, BACKUP_MOUNT_OPTIONS).length ===
						0
				) {
					return false;
				}
				if (!existing) {
					const bound = await run(["mount", "--bind", backupDir, backupDir], {
						timeoutMs: MOUNT_TIMEOUT_MS,
					});
					if (bound.code !== 0) {
						throw new Error(lastLine(bound.stderr) || `exit ${bound.code}`);
					}
				}
				const remounted = await run(
					[
						"mount",
						"-o",
						`remount,bind,${BACKUP_MOUNT_OPTIONS.join(",")}`,
						backupDir,
					],
					{ timeoutMs: MOUNT_TIMEOUT_MS }
				);
				if (remounted.code !== 0) {
					throw new Error(
						lastLine(remounted.stderr) || `exit ${remounted.code}`
					);
				}
				return true;
			}
		);
	}
	return result;
}
