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
		for (const meta of await this.all()) {
			if (meta.status === "creating") {
				await rm(`${this.archivePath(meta.id)}.partial`, { force: true });
				await this.writeMeta({
					...meta,
					error: "Interrupted",
					status: "failed",
				});
			} else if (meta.status === "restoring") {
				await this.writeMeta({ ...meta, status: "ready" });
			}
		}
		// Drop any stale restore aside directories from a crash mid-restore.
		const parent = dirname(this.options.dataDir);
		try {
			for (const name of await readdir(parent)) {
				if (name.startsWith(".alchemy-restore-")) {
					log.warn("found leftover restore directory", { name });
				}
			}
		} catch {
			// Parent not readable.
		}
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
		const aside = join(dirname(dataDir), `.alchemy-restore-${randomId(6)}`);
		await mkdir(aside, { recursive: true });
		const moved: string[] = [];
		try {
			for (const name of await readdir(dataDir)) {
				await rename(join(dataDir, name), join(aside, name));
				moved.push(name);
			}
			const result = await exec(
				["tar", "-xzf", this.archivePath(id), "-C", dataDir],
				{ timeoutMs: BACKUP_TIMEOUT_MS }
			);
			if (result.code !== 0) {
				throw new Error(lastLine(result.stderr) || `tar exited ${result.code}`);
			}
		} catch (error) {
			log.error("restore failed, rolling back", error);
			for (const name of await readdir(dataDir).catch(() => [] as string[])) {
				await rm(join(dataDir, name), { force: true, recursive: true });
			}
			for (const name of moved) {
				await rename(join(aside, name), join(dataDir, name));
			}
			await rm(aside, { force: true, recursive: true });
			throw error;
		}
		await rm(aside, { force: true, recursive: true });
	}
}
