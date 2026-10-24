import {
	lchown,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	statfs,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	BackupFetchParamsSchema,
	BackupUploadParamsSchema,
	BackupUploadResult,
} from "@alchemy/shared/backups-offsite";
import {
	planMultipartParts,
	UPLOAD_PART_CONCURRENCY,
} from "@alchemy/shared/backups-offsite";
import type { AgentEvent, Backup } from "@alchemy/shared/protocol";
import {
	BACKUP_FREE_SPACE_FACTOR,
	BACKUP_MIN_FREE_RATIO,
	BackupSchema,
} from "@alchemy/shared/protocol";
import { z } from "zod";
import { formatBytes } from "./archive-scan";
import { type DiskUsage, diskUsageFrom } from "./disk";
import { AgentError } from "./errors";
import type { DiskGuard } from "./fs";
import type { GameManager } from "./game";
import { createLogger } from "./log";
import { dropsTo, runFsOps, spawnIdentity } from "./owned";
import type { Owner } from "./owner";
import {
	assertTransferUrl,
	FETCH_IDLE_TIMEOUT_MS,
	type FetchJob,
	type FetchOutcome,
	runTransfer,
	UPLOAD_PART_ATTEMPTS,
	UPLOAD_PART_TIMEOUT_MS,
	UPLOAD_RETRY_BASE_MS,
	type UploadJob,
	type UploadOutcome,
} from "./transfer";
import { lastLine, randomId } from "./util";

const log = createLogger("backups");

/** Ready / in-progress backups kept at once; `failed` entries do not count. */
export const MAX_BACKUPS = 20;
/** Failed entries (metadata only) kept for the UI; older ones are pruned. */
export const MAX_FAILED_BACKUPS = 20;
const BACKUP_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const ID_PATTERN = /^bk_[A-Za-z0-9_-]{1,64}$/;
const SAVE_DONE = /Saved the game|Saved the world|save complete/i;
/**
 * Restore journal, encoded in the name of the sibling directory holding the
 * pre-restore data. The phase is switched with an atomic rename, so after a
 * crash `init()` knows exactly what state the data dir is in:
 * - MOVING: entries are being moved aside; dataDir holds only original data.
 * - EXTRACTING: everything is aside; dataDir holds (partial) backup data.
 * - DONE: extraction finished; the aside copy is only waiting to be deleted.
 */
const RESTORE_MOVING = ".alchemy-restore-move-";
const RESTORE_EXTRACTING = ".alchemy-restore-";
const RESTORE_DONE = ".alchemy-restored-";
/** Suffix of an archive being downloaded by `backup.fetch` (removed on startup). */
const FETCH_SUFFIX = ".fetching";
const TAR_ERROR_LINE = /^tar: /;
const TAR_EXIT_SUMMARY = /Exiting with failure status/;
/** Special files an unprivileged restore cannot (and must not) create. */
const TAR_MKNOD_REFUSED = /Cannot mknod: Operation not permitted/;
/** `find` complaining about the data root itself (nothing would be archived). */
const FIND_ROOT_FAILED = /^find: '\.'/m;

/**
 * `find` arguments listing what a backup archives, NUL separated: regular
 * files, directories and symlinks only (device nodes, FIFOs and sockets are
 * skipped, v3 H2), without agent temp files.
 */
export const BACKUP_FIND_ARGS = [
	".",
	"-mindepth",
	"1",
	"(",
	"-name",
	"*.alchemy-upload-*",
	"-o",
	"-name",
	"*.alchemy-tmp-*",
	"-o",
	"-path",
	"./.alchemy-extract-*",
	"-o",
	"-path",
	"./.alchemy-import-*",
	")",
	"-prune",
	"-o",
	"(",
	"-type",
	"f",
	"-o",
	"-type",
	"d",
	"-o",
	"-type",
	"l",
	")",
	"-print0",
] as const;

/**
 * Whether a restore `tar -x` succeeded. Exit 2 is accepted when the only
 * errors are refused device nodes: they are dropped on purpose (v3 H2).
 */
export function restoreTarSucceeded(code: number, stderr: string): boolean {
	if (code === 0) {
		return true;
	}
	if (code !== 2) {
		return false;
	}
	const errors = stderr
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) => TAR_ERROR_LINE.test(line) && !TAR_EXIT_SUMMARY.test(line)
		);
	return (
		errors.length > 0 && errors.every((line) => TAR_MKNOD_REFUSED.test(line))
	);
}

/**
 * Free space a new backup needs (v3 H9): 1.2x the last backup, and at
 * least 10% of the Volume.
 */
export function backupSpaceNeeded(
	lastBackupBytes: number,
	totalBytes: number
): number {
	return Math.ceil(
		Math.max(
			lastBackupBytes * BACKUP_FREE_SPACE_FACTOR,
			totalBytes * BACKUP_MIN_FREE_RATIO
		)
	);
}

const MetadataSchema = BackupSchema.extend({
	gameId: z.string().nullable().optional(),
});
type Metadata = z.infer<typeof MetadataSchema>;

export type BackupUploadInput = z.output<typeof BackupUploadParamsSchema>;
export type BackupFetchInput = z.output<typeof BackupFetchParamsSchema>;

/** Runs offsite transfers (the low-priority child by default; tests inject one). */
export interface TransferRunner {
	fetch: (job: FetchJob) => Promise<FetchOutcome>;
	upload: (job: UploadJob) => Promise<UploadOutcome>;
}

const defaultTransfers: TransferRunner = {
	fetch: (job) => runTransfer(job),
	upload: (job) => runTransfer(job),
};

export interface BackupManagerOptions {
	/**
	 * v4 F2: accept plain-http presigned URLs to loopback/private hosts
	 * (`AGENT_ALLOW_INSECURE_BACKUP_URLS=1`, dev and MinIO only).
	 */
	allowInsecureTransfers?: boolean;
	backupDir: string;
	dataDir: string;
	/** Refuses new backups on a full Volume (`disk_full`, v3 H9). */
	disk?: DiskGuard;
	/** Usage of the filesystem holding `backupDir` (statfs; injected for tests). */
	diskUsage?: (dir: string) => Promise<DiskUsage>;
	emit: (event: AgentEvent) => void;
	game: GameManager;
	/**
	 * The game's file owner. Backups are read, and restores are written, as
	 * this uid (v3 H2/H3), so a symlink swapped in by game code can never put
	 * root-only host files into a downloadable archive.
	 */
	owner?: () => Owner | null;
	/**
	 * Keep {@link BACKUP_MIN_FREE_RATIO} of the filesystem free (default
	 * true). Only meaningful when the backups live on the server's own
	 * Volume, not on a shared host disk (process runtime, development).
	 */
	reserveVolumeShare?: boolean;
	/** Offsite transfer runner and retry timing (tests). */
	transfers?: TransferRunner;
	uploadRetryBaseMs?: number;
}

function toBackup(meta: Metadata): Backup {
	const { gameId: _gameId, ...backup } = meta;
	return backup;
}

/** tar.gz snapshots of the data dir with JSON metadata sidecars. */
export class BackupManager {
	private readonly options: BackupManagerOptions;
	/** Backup id currently being created or restored (one operation at a time). */
	private activeId: string | null = null;
	/** Backups being uploaded offsite or fetched (v4 F2). */
	private readonly transfersInFlight = new Set<string>();

	constructor(options: BackupManagerOptions) {
		this.options = options;
	}

	private archivePath(id: string): string {
		return join(this.options.backupDir, `${id}.tar.gz`);
	}

	private metaPath(id: string): string {
		return join(this.options.backupDir, `${id}.json`);
	}

	private assertId(id: string): void {
		if (!ID_PATTERN.test(id)) {
			throw new AgentError("not_found", "Backup not found");
		}
	}

	private async writeMeta(meta: Metadata): Promise<void> {
		const temp = `${this.metaPath(meta.id)}.tmp`;
		await writeFile(temp, JSON.stringify(meta, null, 2));
		await rename(temp, this.metaPath(meta.id));
	}

	private async update(meta: Metadata): Promise<void> {
		await this.writeMeta(meta);
		this.options.emit({ backup: toBackup(meta), event: "backup" });
	}

	private async readMeta(id: string): Promise<Metadata | null> {
		try {
			const parsed = MetadataSchema.safeParse(
				JSON.parse(await readFile(this.metaPath(id), "utf8"))
			);
			return parsed.success ? parsed.data : null;
		} catch {
			return null;
		}
	}

	/** Mark operations interrupted by an agent crash as failed / ready again. */
	async init(): Promise<void> {
		await mkdir(this.options.backupDir, { recursive: true });
		for (const name of await readdir(this.options.backupDir)) {
			if (name.endsWith(FETCH_SUFFIX)) {
				await rm(join(this.options.backupDir, name), { force: true });
			}
		}
		const rolledBack = await this.recoverRestore();
		for (const meta of await this.all()) {
			if (meta.status === "creating") {
				await rm(`${this.archivePath(meta.id)}.partial`, { force: true });
				await this.writeMeta({
					...meta,
					error: "Interrupted",
					status: "failed",
				});
			} else if (meta.status === "restoring") {
				await this.writeMeta({
					...meta,
					error: rolledBack
						? "Restore interrupted; previous data restored"
						: meta.error,
					status: "ready",
				});
			}
		}
	}

	/**
	 * Finish or roll back a restore interrupted by a crash (runs before the
	 * game starts). Returns true when pre-restore data was put back.
	 */
	private async recoverRestore(): Promise<boolean> {
		let rolledBack = false;
		const { dataDir } = this.options;
		const parent = dirname(dataDir);
		const names = await readdir(parent).catch(() => [] as string[]);
		for (const name of names) {
			const path = join(parent, name);
			if (name.startsWith(RESTORE_DONE)) {
				// Restore finished; the old data is no longer needed.
				await rm(path, { force: true, recursive: true });
			} else if (name.startsWith(RESTORE_MOVING)) {
				log.warn("rolling back interrupted restore (moving)", { name });
				// dataDir holds only original entries; move the rest back.
				await this.moveBack(path, dataDir);
				rolledBack = true;
			} else if (name.startsWith(RESTORE_EXTRACTING)) {
				log.warn("rolling back interrupted restore (extracting)", { name });
				// dataDir holds a partial extraction; discard it.
				await mkdir(dataDir, { recursive: true });
				for (const entry of await readdir(dataDir)) {
					await rm(join(dataDir, entry), { force: true, recursive: true });
				}
				await this.moveBack(path, dataDir);
				rolledBack = true;
			}
		}
		return rolledBack;
	}

	private async moveBack(aside: string, dataDir: string): Promise<void> {
		await mkdir(dataDir, { recursive: true });
		for (const entry of await readdir(aside)) {
			await rename(join(aside, entry), join(dataDir, entry));
		}
		await rm(aside, { force: true, recursive: true });
	}

	private async all(): Promise<Metadata[]> {
		let names: string[];
		try {
			names = await readdir(this.options.backupDir);
		} catch {
			return [];
		}
		const metas: Metadata[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) {
				continue;
			}
			const meta = await this.readMeta(name.slice(0, -5));
			if (meta) {
				metas.push(meta);
			}
		}
		return metas.sort((a, b) => b.createdAt - a.createdAt);
	}

	async list(): Promise<{ backups: Backup[] }> {
		return { backups: (await this.all()).map(toBackup) };
	}

	private owner(): Owner | null {
		return this.options.owner?.() ?? null;
	}

	/**
	 * Free-space pre-check before `tar` (v3 H9): refuse at the `disk_full`
	 * level, and when the free space is below {@link backupSpaceNeeded}.
	 */
	private async assertSpaceForBackup(existing: Metadata[]): Promise<void> {
		await this.options.disk?.assertNotFull("create a backup");
		const sample =
			this.options.diskUsage ??
			(async (dir: string) => diskUsageFrom(await statfs(dir)));
		const usage = await sample(this.options.backupDir).catch(() => null);
		if (!usage) {
			return;
		}
		const lastBackupBytes =
			existing.find((meta) => meta.status === "ready")?.sizeBytes ?? 0;
		const reserveShare = this.options.reserveVolumeShare ?? true;
		const needed = backupSpaceNeeded(
			lastBackupBytes,
			reserveShare ? usage.totalBytes : 0
		);
		if (usage.freeBytes < needed) {
			throw new AgentError(
				"too_large",
				`Not enough free disk space for a backup (${formatBytes(usage.freeBytes)} free, ${formatBytes(needed)} needed); delete old backups or files first`
			);
		}
	}

	/**
	 * Failed backups hold no archive, so they must not use up the
	 * {@link MAX_BACKUPS} slots (a few timeouts would otherwise block every
	 * schedule for good). Deletes failed entries beyond
	 * {@link MAX_FAILED_BACKUPS}, newest kept, and returns the rest.
	 */
	private async pruneFailed(metas: Metadata[]): Promise<Metadata[]> {
		const failed = metas.filter((meta) => meta.status === "failed");
		for (const meta of failed.slice(MAX_FAILED_BACKUPS)) {
			await rm(this.metaPath(meta.id), { force: true });
			await rm(this.archivePath(meta.id), { force: true });
			await rm(`${this.archivePath(meta.id)}.partial`, { force: true });
		}
		return metas.filter((meta) => meta.status !== "failed");
	}

	async create(name: string, scheduleId?: string): Promise<Backup> {
		if (this.activeId) {
			throw new AgentError("busy", "Another backup operation is in progress");
		}
		await mkdir(this.options.backupDir, { recursive: true });
		const existing = await this.pruneFailed(await this.all());
		if (existing.length >= MAX_BACKUPS) {
			throw new AgentError(
				"busy",
				`Backup limit reached (${MAX_BACKUPS}); delete an old backup first`
			);
		}
		await this.assertSpaceForBackup(existing);
		const id = `bk_${Date.now().toString(36)}_${randomId(6)}`;
		const meta: Metadata = {
			createdAt: Date.now(),
			gameId: this.options.game.config?.gameId ?? null,
			id,
			name,
			...(scheduleId ? { scheduleId } : {}),
			sizeBytes: 0,
			status: "creating",
		};
		this.activeId = id;
		await this.update(meta);
		this.runCreate(meta)
			.catch((error) => log.error("backup failed", error))
			.finally(() => {
				this.activeId = null;
			});
		return toBackup(meta);
	}

	private async runCreate(meta: Metadata): Promise<void> {
		const { game } = this.options;
		const minecraft =
			game.isRunning && (game.config?.gameId ?? "").startsWith("minecraft");
		const partial = `${this.archivePath(meta.id)}.partial`;
		try {
			if (minecraft) {
				await game.sendCommand("save-off").catch(() => undefined);
				const saved = game.console.waitFor(SAVE_DONE, 30_000);
				await game.sendCommand("save-all flush").catch(() => undefined);
				await saved;
			}
			const sha256 = await this.writeArchive(partial);
			await rename(partial, this.archivePath(meta.id));
			const { size } = await stat(this.archivePath(meta.id));
			await this.update({ ...meta, sha256, sizeBytes: size, status: "ready" });
		} catch (error) {
			await rm(partial, { force: true });
			const message = error instanceof Error ? error.message : String(error);
			await this.update({ ...meta, error: message, status: "failed" });
		} finally {
			if (minecraft && game.isRunning) {
				await game.sendCommand("save-on").catch(() => undefined);
			}
		}
	}

	/**
	 * `find | tar -cz` of the data dir into `partial`, both as the data owner.
	 * The archive itself is written by the agent (root), so the owner never
	 * needs access to the backup directory; the stream is hashed on the way
	 * (v4 F2, `Backup.sha256`). Returns the hex sha256 of the archive.
	 */
	private async writeArchive(partial: string): Promise<string> {
		const identity = spawnIdentity(this.owner());
		const cwd = this.options.dataDir;
		const output = await open(partial, "w", 0o600);
		const find = Bun.spawn(["find", ...BACKUP_FIND_ARGS], {
			...identity,
			cwd,
			stderr: "pipe",
			stdin: "ignore",
			stdout: "pipe",
		});
		const tar = Bun.spawn(
			[
				"tar",
				"--create",
				"--gzip",
				"--file=-",
				"--no-xattrs",
				"--no-acls",
				"--ignore-failed-read",
				"--null",
				"--no-recursion",
				"--files-from=-",
			],
			{
				...identity,
				cwd,
				stderr: "pipe",
				stdin: find.stdout,
				stdout: "pipe",
			}
		);
		const killAll = () => {
			find.kill("SIGKILL");
			tar.kill("SIGKILL");
		};
		const timer = setTimeout(killAll, BACKUP_TIMEOUT_MS);
		const hasher = new Bun.CryptoHasher("sha256");
		const pump = (async () => {
			try {
				for await (const chunk of tar.stdout) {
					hasher.update(chunk);
					await writeAll(output, chunk);
				}
			} catch (error) {
				// ENOSPC and friends: stop the pipeline instead of blocking it.
				killAll();
				throw error;
			}
		})();
		try {
			const [findErr, tarErr, findCode, tarCode] = await Promise.all([
				new Response(find.stderr).text(),
				new Response(tar.stderr).text(),
				find.exited,
				tar.exited,
				pump,
			]);
			// find exits 1 when entries vanish or a subdirectory is unreadable
			// for the owner; only a failure on the data root itself is fatal.
			if (findCode !== 0 && (findCode > 1 || FIND_ROOT_FAILED.test(findErr))) {
				throw new Error(lastLine(findErr) || `find exited ${findCode}`);
			}
			// Exit 1 = some files changed while being read (live server) - acceptable.
			if (tarCode !== 0 && tarCode !== 1) {
				throw new Error(lastLine(tarErr) || `tar exited ${tarCode}`);
			}
			if (findErr.trim() || tarErr.trim()) {
				log.warn("backup skipped unreadable entries", {
					find: lastLine(findErr),
					tar: lastLine(tarErr),
				});
			}
			await output.sync();
			return hasher.digest("hex");
		} finally {
			clearTimeout(timer);
			await output.close();
		}
	}

	/**
	 * Extract a backup into the (empty) data dir as the data owner, without
	 * owners, modes beyond the umask or device nodes, then strip escaping
	 * symlinks, special files and setuid bits (v3 H2).
	 */
	private async extractInto(id: string, dataDir: string): Promise<void> {
		const owner = this.owner();
		if (dropsTo(owner)) {
			// dataDir's parent is root-owned, so this chown cannot be raced.
			const st = await lstat(dataDir);
			if (st.uid !== owner.uid || st.gid !== owner.gid) {
				await lchown(dataDir, owner.uid, owner.gid);
			}
		}
		const input = await open(this.archivePath(id), "r");
		try {
			const tar = Bun.spawn(
				[
					"tar",
					"--extract",
					"--gzip",
					"--file=-",
					"--no-same-owner",
					"--no-same-permissions",
					"--delay-directory-restore",
					"-C",
					dataDir,
				],
				{
					...spawnIdentity(owner),
					cwd: dataDir,
					stderr: "pipe",
					stdin: input.fd,
					stdout: "ignore",
				}
			);
			const timer = setTimeout(() => tar.kill("SIGKILL"), BACKUP_TIMEOUT_MS);
			try {
				const [stderr, code] = await Promise.all([
					new Response(tar.stderr).text(),
					tar.exited,
				]);
				if (!restoreTarSucceeded(code, stderr)) {
					throw new Error(lastLine(stderr) || `tar exited ${code}`);
				}
			} finally {
				clearTimeout(timer);
			}
		} finally {
			await input.close();
		}
		const [skipped] = await runFsOps(owner, [
			{ dir: dataDir, jail: dataDir, op: "sanitize" },
		]);
		if (typeof skipped === "number" && skipped > 0) {
			log.warn("restore dropped unsafe entries", { skipped });
		}
	}

	async delete(id: string): Promise<{ ok: true }> {
		this.assertId(id);
		if (this.activeId === id) {
			throw new AgentError("busy", "Backup is being created or restored");
		}
		if (this.transfersInFlight.has(id)) {
			throw new AgentError("busy", "Backup is being copied offsite");
		}
		const meta = await this.readMeta(id);
		if (!meta) {
			throw new AgentError("not_found", "Backup not found");
		}
		await rm(this.archivePath(id), { force: true });
		await rm(`${this.archivePath(id)}.partial`, { force: true });
		await rm(this.metaPath(id), { force: true });
		return { ok: true };
	}

	/**
	 * v4 F2 `backup.upload`: PUT parts of a ready local backup to presigned
	 * UploadPart URLs (UPLOAD_PART_CONCURRENCY at a time, retried with
	 * backoff) and return their ETags exactly as S3 sent them.
	 */
	async upload(params: BackupUploadInput): Promise<BackupUploadResult> {
		this.assertId(params.id);
		const meta = await this.readMeta(params.id);
		if (!meta) {
			throw new AgentError("not_found", "Backup not found");
		}
		if (meta.status !== "ready" && meta.status !== "restoring") {
			throw new AgentError("busy", `Backup is ${meta.status}`);
		}
		const path = this.archivePath(params.id);
		const sizeBytes = await stat(path).then(
			(st) => st.size,
			() => {
				throw new AgentError("not_found", "Backup archive is missing");
			}
		);
		const plan = planMultipartParts(sizeBytes);
		if (params.partSizeBytes !== plan.partSizeBytes) {
			throw new AgentError(
				"invalid_params",
				`partSizeBytes must be ${plan.partSizeBytes} for an archive of ${sizeBytes} bytes`
			);
		}
		const seen = new Set<number>();
		const parts: UploadJob["parts"] = [];
		for (const part of params.parts) {
			if (part.partNumber > plan.partCount || seen.has(part.partNumber)) {
				throw new AgentError(
					"invalid_params",
					`Invalid part number ${part.partNumber} (the archive has ${plan.partCount} parts)`
				);
			}
			seen.add(part.partNumber);
			await assertTransferUrl(
				part.url,
				this.options.allowInsecureTransfers ?? false
			);
			const start = (part.partNumber - 1) * plan.partSizeBytes;
			parts.push({
				end: Math.min(sizeBytes, start + plan.partSizeBytes),
				partNumber: part.partNumber,
				start,
				url: part.url,
			});
		}
		this.transfersInFlight.add(params.id);
		try {
			const outcome = await (this.options.transfers ?? defaultTransfers).upload(
				{
					attempts: UPLOAD_PART_ATTEMPTS,
					backoffMs: this.options.uploadRetryBaseMs ?? UPLOAD_RETRY_BASE_MS,
					concurrency: UPLOAD_PART_CONCURRENCY,
					kind: "upload",
					parts,
					partTimeoutMs: UPLOAD_PART_TIMEOUT_MS,
					path,
				}
			);
			return { parts: outcome.parts, sizeBytes };
		} finally {
			this.transfersInFlight.delete(params.id);
		}
	}

	/**
	 * v4 F2 `backup.fetch`: download a remote backup (presigned GET) into the
	 * backups dir, verify its size and sha256, then register it like a
	 * finished `backup.create` (metadata + `backup` event).
	 */
	async fetch(params: BackupFetchInput): Promise<Backup> {
		if (!ID_PATTERN.test(params.id)) {
			throw new AgentError("invalid_params", "Invalid backup id");
		}
		const archive = this.archivePath(params.id);
		if (
			this.transfersInFlight.has(params.id) ||
			this.activeId === params.id ||
			(await this.readMeta(params.id)) ||
			(await stat(archive).then(
				() => true,
				() => false
			))
		) {
			throw new AgentError("already_exists", "The backup already exists");
		}
		await mkdir(this.options.backupDir, { recursive: true });
		const existing = await this.pruneFailed(await this.all());
		if (existing.length >= MAX_BACKUPS) {
			throw new AgentError(
				"busy",
				`Backup limit reached (${MAX_BACKUPS}); delete an old backup first`
			);
		}
		await this.assertSpaceForFetch(params.sizeBytes);
		await assertTransferUrl(
			params.url,
			this.options.allowInsecureTransfers ?? false
		);
		const temp = `${archive}${FETCH_SUFFIX}`;
		this.transfersInFlight.add(params.id);
		try {
			await rm(temp, { force: true });
			const outcome = await (this.options.transfers ?? defaultTransfers).fetch({
				idleTimeoutMs: FETCH_IDLE_TIMEOUT_MS,
				kind: "fetch",
				maxBytes: params.sizeBytes,
				path: temp,
				url: params.url,
			});
			if (outcome.sizeBytes !== params.sizeBytes) {
				throw new AgentError(
					"invalid_params",
					`Downloaded ${outcome.sizeBytes} bytes, expected ${params.sizeBytes}`
				);
			}
			if (params.sha256 && outcome.sha256 !== params.sha256) {
				throw new AgentError(
					"invalid_params",
					"Checksum mismatch: the downloaded backup is corrupt"
				);
			}
			await rename(temp, archive);
			const meta: Metadata = {
				createdAt: params.createdAt,
				gameId: this.options.game.config?.gameId ?? null,
				id: params.id,
				name: params.name,
				...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
				sha256: outcome.sha256,
				sizeBytes: outcome.sizeBytes,
				status: "ready",
			};
			await this.update(meta);
			return toBackup(meta);
		} finally {
			await rm(temp, { force: true });
			this.transfersInFlight.delete(params.id);
		}
	}

	/** `disk_full` unless the downloaded archive fits with headroom. */
	private async assertSpaceForFetch(sizeBytes: number): Promise<void> {
		await this.options.disk?.assertNotFull("download a backup");
		const sample =
			this.options.diskUsage ??
			(async (dir: string) => diskUsageFrom(await statfs(dir)));
		const usage = await sample(this.options.backupDir).catch(() => null);
		const needed = Math.ceil(sizeBytes * BACKUP_FREE_SPACE_FACTOR);
		if (usage && usage.freeBytes < needed) {
			throw new AgentError(
				"disk_full",
				`Not enough free disk space to download the backup (${formatBytes(usage.freeBytes)} free, ${formatBytes(needed)} needed)`
			);
		}
	}

	async restore(id: string): Promise<{ ok: true }> {
		this.assertId(id);
		if (this.activeId) {
			throw new AgentError("busy", "Another backup operation is in progress");
		}
		const meta = await this.readMeta(id);
		if (!meta) {
			throw new AgentError("not_found", "Backup not found");
		}
		if (meta.status !== "ready") {
			throw new AgentError("busy", `Backup is ${meta.status}`);
		}
		await stat(this.archivePath(id)).catch(() => {
			throw new AgentError("not_found", "Backup archive is missing");
		});
		this.activeId = id;
		try {
			await this.update({ ...meta, status: "restoring" });
			await this.options.game.exclusive(async (ops) => {
				const wasRunning = this.options.game.isRunning;
				await ops.stop();
				this.options.game.systemLine(`Restoring backup "${meta.name}"...`);
				try {
					await this.swapIn(id);
					this.options.game.systemLine("Backup restored.");
				} finally {
					if (wasRunning) {
						await ops
							.start()
							.catch((error) =>
								log.error("restart after restore failed", error)
							);
					}
				}
			});
			await this.update({ ...meta, error: undefined, status: "ready" });
			return { ok: true };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.options.game.systemLine(`Restore failed: ${message}`);
			await this.update({
				...meta,
				error: `Restore failed: ${message}`,
				status: "ready",
			});
			throw new AgentError("internal", `Restore failed: ${message}`, {
				cause: error,
			});
		} finally {
			this.activeId = null;
		}
	}

	/** Move current data aside, extract the backup, roll back on failure. */
	private async swapIn(id: string): Promise<void> {
		const { dataDir } = this.options;
		await mkdir(dataDir, { recursive: true });
		const parent = dirname(dataDir);
		const suffix = randomId(6);
		let aside = join(parent, `${RESTORE_MOVING}${suffix}`);
		await mkdir(aside, { recursive: true });
		const moved: string[] = [];
		let extracting = false;
		try {
			for (const name of await readdir(dataDir)) {
				await rename(join(dataDir, name), join(aside, name));
				moved.push(name);
			}
			const next = join(parent, `${RESTORE_EXTRACTING}${suffix}`);
			await rename(aside, next);
			aside = next;
			extracting = true;
			await this.extractInto(id, dataDir);
		} catch (error) {
			log.error("restore failed, rolling back", error);
			// Before extraction starts dataDir holds only original entries.
			if (extracting) {
				for (const name of await readdir(dataDir).catch(() => [] as string[])) {
					await rm(join(dataDir, name), { force: true, recursive: true });
				}
			}
			for (const name of moved) {
				await rename(join(aside, name), join(dataDir, name));
			}
			await rm(aside, { force: true, recursive: true });
			throw error;
		}
		const done = join(parent, `${RESTORE_DONE}${suffix}`);
		await rename(aside, done);
		await rm(done, { force: true, recursive: true });
	}
}

async function writeAll(
	handle: Awaited<ReturnType<typeof open>>,
	chunk: Uint8Array
): Promise<void> {
	let written = 0;
	while (written < chunk.byteLength) {
		const { bytesWritten } = await handle.write(
			chunk,
			written,
			chunk.byteLength - written
		);
		written += bytesWritten;
	}
}
