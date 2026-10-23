import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentEvent, Backup } from "@alchemy/shared/protocol";
import { BackupSchema } from "@alchemy/shared/protocol";
import { z } from "zod";
import { AgentError } from "./errors";
import type { GameManager } from "./game";
import { createLogger } from "./log";
import { exec, lastLine, randomId } from "./util";

const log = createLogger("backups");

export const MAX_BACKUPS = 20;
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

const MetadataSchema = BackupSchema.extend({
	gameId: z.string().nullable().optional(),
});
type Metadata = z.infer<typeof MetadataSchema>;

export interface BackupManagerOptions {
	backupDir: string;
	dataDir: string;
	emit: (event: AgentEvent) => void;
	game: GameManager;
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

	async create(name: string): Promise<Backup> {
		if (this.activeId) {
			throw new AgentError("busy", "Another backup operation is in progress");
		}
		await mkdir(this.options.backupDir, { recursive: true });
		const existing = await this.all();
		if (existing.length >= MAX_BACKUPS) {
			throw new AgentError(
				"busy",
				`Backup limit reached (${MAX_BACKUPS}); delete an old backup first`
			);
		}
		const id = `bk_${Date.now().toString(36)}_${randomId(6)}`;
		const meta: Metadata = {
			createdAt: Date.now(),
			gameId: this.options.game.config?.gameId ?? null,
			id,
			name,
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
			const result = await exec(
				[
					"tar",
					"-czf",
					partial,
					"--exclude=*.alchemy-upload-*",
					"--exclude=*.alchemy-tmp-*",
					"--exclude=./.alchemy-extract-*",
					"-C",
					this.options.dataDir,
					".",
				],
				{ timeoutMs: BACKUP_TIMEOUT_MS }
			);
			// Exit 1 = some files changed while being read (live server) - acceptable.
			if (result.code !== 0 && result.code !== 1) {
				throw new Error(lastLine(result.stderr) || `tar exited ${result.code}`);
			}
			await rename(partial, this.archivePath(meta.id));
			const { size } = await stat(this.archivePath(meta.id));
			await this.update({ ...meta, sizeBytes: size, status: "ready" });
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

	async delete(id: string): Promise<{ ok: true }> {
		this.assertId(id);
		if (this.activeId === id) {
			throw new AgentError("busy", "Backup is being created or restored");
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
			const result = await exec(
				["tar", "-xzf", this.archivePath(id), "-C", dataDir],
				{ timeoutMs: BACKUP_TIMEOUT_MS }
			);
			if (result.code !== 0) {
				throw new Error(lastLine(result.stderr) || `tar exited ${result.code}`);
			}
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
