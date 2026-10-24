import { lstat, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";
import type {
	WorldInfo,
	WorldLayout,
	WorldsResponse,
} from "@alchemy/shared/worlds";
import {
	DEFAULT_WORLD_NAME,
	isValidWorldName,
	MAX_WORLDS,
	WORLD_LEVEL_VARIABLE,
} from "@alchemy/shared/worlds";
import { type ArchiveKind, archiveKind, extractArchive } from "./archive";
import { AgentError, toAgentError } from "./errors";
import type { FileManager } from "./fs";
import { createLogger } from "./log";
import { levelDatSeed } from "./nbt";
import {
	type FsOp,
	runFsRead,
	spawnIdentity,
	type WorldDirScan,
	type WorldScan,
} from "./owned";
import { isInternalName } from "./paths";
import { lowPriorityPrefix } from "./transfer";
import { exec, randomId } from "./util";

const log = createLogger("worlds");

/** level.dat files above this are not read (seed reported as null). */
export const LEVEL_DAT_MAX_BYTES = 1024 * 1024;
/** Deepest `level.dat` an import looks for (`saves/x/level.dat` is depth 2). */
export const IMPORT_MAX_DEPTH = 8;
/** Directories `worldScan` looks at. */
const SCAN_MAX_DIRS = 1000;
const DU_TIMEOUT_MS = 10 * 60_000;
const PROPERTIES_FILE = "server.properties";
const BEDROCK_WORLDS_DIR = "worlds";
const NETHER_SUFFIX = "_nether";
const END_SUFFIX = "_the_end";
const NETHER_DIM = "DIM-1";
const END_DIM = "DIM1";
const IMPORT_PREFIX = ".alchemy-import-";
const MCWORLD_EXT = /\.mcworld$/i;
const CONTROL_CHARS = /[\p{Cc}]/u;
const PROPERTY_LINE = /^\s*([^\s=:#!][^=:]*?)\s*[=:]\s?(.*)$/;
const LINE_SPLIT = /\r?\n/;
const ESCAPE = /\\(u[0-9a-fA-F]{4}|.)/g;
const DU_LINE = /^(\d+)\t(.+)$/;
/** itzg `TYPE`s that use Bukkit-style split dimension directories. */
const SPLIT_TYPES = new Set(["PAPER", "PURPUR", "SPIGOT", "BUKKIT", "FOLIA"]);

type WorldGame = "java" | "bedrock";

// ---------------------------------------------------------------------------
// server.properties
// ---------------------------------------------------------------------------

function unescapeProperty(value: string): string {
	return value.replace(ESCAPE, (_match, escaped: string) => {
		if (escaped.length === 5) {
			return String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
		}
		const map: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
		return map[escaped] ?? escaped;
	});
}

function escapePropertyValue(value: string): string {
	const escaped = value.replaceAll("\\", "\\\\");
	return escaped.startsWith(" ") ? `\\${escaped}` : escaped;
}

/** Value of `key` in a Java properties text (last occurrence wins), or null. */
export function getProperty(text: string | null, key: string): string | null {
	let found: string | null = null;
	for (const line of (text ?? "").split(LINE_SPLIT)) {
		const match = PROPERTY_LINE.exec(line);
		if (match && match[1] === key) {
			found = unescapeProperty(match[2] ?? "");
		}
	}
	return found;
}

/**
 * Set `updates` in a properties text, keeping every other line (comments
 * included) as it is; missing keys are appended.
 */
export function setProperties(
	text: string | null,
	updates: Record<string, string>
): string {
	const pending = new Map(Object.entries(updates));
	const lines = (text ?? "").split(LINE_SPLIT);
	if (lines.at(-1) === "") {
		lines.pop();
	}
	const out: string[] = [];
	for (const line of lines) {
		const key = PROPERTY_LINE.exec(line)?.[1];
		if (key !== undefined && Object.hasOwn(updates, key)) {
			if (pending.has(key)) {
				out.push(`${key}=${escapePropertyValue(updates[key] ?? "")}`);
				pending.delete(key);
			}
			continue;
		}
		out.push(line);
	}
	for (const [key, value] of pending) {
		out.push(`${key}=${escapePropertyValue(value)}`);
	}
	return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------

function worldGame(config: GameRuntimeConfig | null): WorldGame {
	if (config?.gameId === "minecraft-java") {
		return "java";
	}
	if (config?.gameId === "minecraft-bedrock") {
		return "bedrock";
	}
	throw new AgentError(
		"unsupported",
		"World management is only available for Minecraft servers"
	);
}

/**
 * The layout the server uses: Bedrock, or for Java the itzg `TYPE` (Paper,
 * Purpur, Spigot: split dimension dirs; vanilla and mod loaders: `DIM-1`
 * inside the world). Without a `TYPE` the active world on disk decides,
 * then the catalog default (Paper).
 */
export function serverLayout(
	config: GameRuntimeConfig | null,
	scan: WorldScan,
	active: string
): WorldLayout {
	if (worldGame(config) === "bedrock") {
		return "bedrock";
	}
	const type = (config?.env.TYPE ?? "").trim().toUpperCase();
	if (type !== "") {
		return SPLIT_TYPES.has(type) ? "java-split" : "java-vanilla";
	}
	const names = new Set(scan.dirs.map((dir) => dir.name));
	if (names.has(`${active}${NETHER_SUFFIX}`)) {
		return "java-split";
	}
	const world = scan.dirs.find((dir) => dir.name === active);
	if (world?.hasDimNether || world?.hasDimEnd) {
		return "java-vanilla";
	}
	return "java-split";
}

function activeWorldName(
	game: WorldGame,
	config: GameRuntimeConfig | null,
	properties: string | null
): string {
	const key = game === "java" ? "minecraft-java" : "minecraft-bedrock";
	const fromProperties = getProperty(properties, "level-name")?.trim();
	const fromEnv = config?.env[WORLD_LEVEL_VARIABLE[key]]?.trim();
	return fromProperties || fromEnv || DEFAULT_WORLD_NAME[key];
}

/** Root-relative path of a world. */
function worldPath(game: WorldGame, name: string): string {
	return game === "bedrock" ? `${BEDROCK_WORLDS_DIR}/${name}` : name;
}

/** Root-relative paths that belong to a world (split dims included). */
function worldPaths(game: WorldGame, name: string): string[] {
	return game === "bedrock"
		? [worldPath(game, name)]
		: [name, `${name}${NETHER_SUFFIX}`, `${name}${END_SUFFIX}`];
}

function isSplitDimension(name: string, dirNames: Set<string>): boolean {
	for (const suffix of [NETHER_SUFFIX, END_SUFFIX]) {
		if (name.endsWith(suffix) && dirNames.has(name.slice(0, -suffix.length))) {
			return true;
		}
	}
	return false;
}

function seedOf(scan: WorldDirScan): string | null {
	const data = scan.levelDat?.data;
	return data ? levelDatSeed(Buffer.from(data, "base64")) : null;
}

/** Turn a scan into the `world.list` answer (sizes not filled in). */
export function describeWorlds(
	game: WorldGame,
	config: GameRuntimeConfig | null,
	scan: WorldScan
): WorldsResponse {
	const active = activeWorldName(game, config, scan.properties);
	const layout = serverLayout(config, scan, active);
	const dirNames = new Set(scan.dirs.map((dir) => dir.name));
	const worlds: WorldInfo[] = [];
	for (const dir of scan.dirs) {
		const isActive = dir.name === active;
		if (
			!(isValidWorldName(dir.name) && (dir.levelDat || isActive)) ||
			isInternalName(dir.name) ||
			(game === "java" && isSplitDimension(dir.name, dirNames))
		) {
			continue;
		}
		const dimensionPaths =
			game === "java"
				? [`${dir.name}${NETHER_SUFFIX}`, `${dir.name}${END_SUFFIX}`].filter(
						(name) => dirNames.has(name)
					)
				: [];
		let worldLayout: WorldLayout = "bedrock";
		if (game === "java") {
			worldLayout = dimensionPaths.length > 0 ? "java-split" : "java-vanilla";
		}
		worlds.push({
			active: isActive,
			dimensionPaths,
			layout: worldLayout,
			modifiedAt: dir.levelDat?.mtimeMs ?? null,
			name: dir.name,
			path: worldPath(game, dir.name),
			seed: seedOf(dir),
			sizeBytes: null,
		});
	}
	worlds.sort((a, b) =>
		a.active === b.active
			? a.name.localeCompare(b.name, "en", { numeric: true })
			: Number(b.active) - Number(a.active)
	);
	return {
		active: dirNames.has(active) ? active : null,
		layout,
		worlds: worlds.slice(0, MAX_WORLDS),
	};
}

/**
 * Pick the world root among `level.dat` directories found at the same
 * (shallowest) depth: one candidate, or for Java a Bukkit-style export
 * (`X`, `X_nether`, `X_the_end` side by side). Returns the root and
 * whether it came with split dimension siblings.
 */
export function pickImportRoot(
	game: WorldGame,
	candidates: string[]
): { root: string; split: boolean } {
	if (candidates.length === 0) {
		throw new AgentError(
			"invalid_params",
			"No world found: the upload has no level.dat"
		);
	}
	if (candidates.length === 1) {
		return { root: candidates[0] as string, split: false };
	}
	if (game === "java") {
		const set = new Set(candidates);
		const roots = candidates.filter((candidate) =>
			candidates.every(
				(other) =>
					other === candidate ||
					other === `${candidate}${NETHER_SUFFIX}` ||
					other === `${candidate}${END_SUFFIX}`
			)
		);
		if (roots.length === 1 && set.size <= 3) {
			return { root: roots[0] as string, split: true };
		}
	}
	throw new AgentError(
		"invalid_params",
		`The upload contains more than one world (${candidates.slice(0, 3).join(", ")}); import them one at a time`
	);
}

async function isDirectory(abs: string): Promise<boolean> {
	try {
		return (await lstat(abs)).isDirectory();
	} catch {
		return false;
	}
}

async function exists(abs: string): Promise<boolean> {
	try {
		await lstat(abs);
		return true;
	} catch {
		return false;
	}
}

function assertSeed(seed: string): void {
	if (CONTROL_CHARS.test(seed)) {
		throw new AgentError(
			"invalid_params",
			"The seed contains control characters"
		);
	}
}

export interface WorldManagerOptions {
	files: FileManager;
	game: {
		readonly config: GameRuntimeConfig | null;
		exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
		readonly isRunning: boolean;
	};
}

/**
 * World management on the data root (v4 F8, feature "worlds"). Reads and
 * every mutation run in the owned helper as the game's uid; mutations of
 * the world set run under the power lock and are refused (`busy`) while the
 * game runs, except deleting a world that is not active.
 */
export class WorldManager {
	private readonly options: WorldManagerOptions;

	constructor(options: WorldManagerOptions) {
		this.options = options;
	}

	private get files(): FileManager {
		return this.options.files;
	}

	private async wrap<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (error) {
			throw toAgentError(error);
		}
	}

	private async scan(game: WorldGame): Promise<WorldScan> {
		const dir = await this.files.resolve(
			game === "bedrock" ? BEDROCK_WORLDS_DIR : ""
		);
		const properties = await this.files.resolve(PROPERTIES_FILE);
		return await runFsRead<WorldScan>(this.files.owner(), {
			dir: dir.abs,
			max: SCAN_MAX_DIRS,
			maxLevelBytes: LEVEL_DAT_MAX_BYTES,
			op: "worldScan",
			properties: properties.abs,
		});
	}

	private async current(): Promise<{
		game: WorldGame;
		response: WorldsResponse;
		scan: WorldScan;
	}> {
		const game = worldGame(this.options.game.config);
		const scan = await this.scan(game);
		return {
			game,
			response: describeWorlds(game, this.options.game.config, scan),
			scan,
		};
	}

	list(sizes = false): Promise<WorldsResponse> {
		return this.wrap(async () => {
			const { game, response } = await this.current();
			if (sizes) {
				await this.fillSizes(game, response);
			}
			return response;
		});
	}

	/** `du -sb` of every world (split dims included) as the owner, low priority. */
	private async fillSizes(
		game: WorldGame,
		response: WorldsResponse
	): Promise<void> {
		const root = (await this.files.resolve("")).abs;
		const rels = response.worlds.flatMap((world) => [
			world.path,
			...(game === "java" ? world.dimensionPaths : []),
		]);
		if (rels.length === 0) {
			return;
		}
		const result = await exec(
			[...lowPriorityPrefix(), "du", "-sb", "--", ...rels],
			{
				...spawnIdentity(this.files.owner()),
				cwd: root,
				timeoutMs: DU_TIMEOUT_MS,
			}
		);
		const sizes = new Map<string, number>();
		for (const line of result.stdout.split("\n")) {
			const match = DU_LINE.exec(line);
			if (match) {
				sizes.set(match[2] as string, Number(match[1]));
			}
		}
		for (const world of response.worlds) {
			const parts = [world.path, ...world.dimensionPaths];
			const known = parts.filter((part) => sizes.has(part));
			if (sizes.has(world.path)) {
				world.sizeBytes = known.reduce(
					(total, part) => total + (sizes.get(part) ?? 0),
					0
				);
			}
		}
	}

	/** Run `fn` under the power lock with the game stopped. */
	private stopped<T>(action: string, fn: () => Promise<T>): Promise<T> {
		return this.wrap(() =>
			this.options.game.exclusive(() => {
				if (this.options.game.isRunning) {
					throw new AgentError("busy", `Stop the server before you ${action}`);
				}
				return fn();
			})
		);
	}

	private async writeProperties(
		scan: WorldScan,
		updates: Record<string, string>
	): Promise<void> {
		await this.files.writeText(
			PROPERTIES_FILE,
			setProperties(scan.properties, updates)
		);
	}

	private async removeWorld(game: WorldGame, name: string): Promise<void> {
		const ops: FsOp[] = [];
		for (const rel of worldPaths(game, name)) {
			const target = await this.files.resolve(rel, false);
			ops.push({ op: "remove", path: target.abs });
		}
		await this.files.runOps(ops);
	}

	activate(name: string): Promise<WorldsResponse> {
		return this.stopped("switch worlds", async () => {
			const { response, scan } = await this.current();
			if (!response.worlds.some((world) => world.name === name)) {
				throw new AgentError("not_found", `World "${name}" not found`);
			}
			await this.writeProperties(scan, { "level-name": name });
			return (await this.current()).response;
		});
	}

	/**
	 * Delete a world (default: the active one) so the game generates a new
	 * one on its next start, and point `level-name` at it; `seed` sets
	 * `level-seed` ("" clears it).
	 */
	reset(name?: string, seed?: string): Promise<WorldsResponse> {
		return this.stopped("reset the world", async () => {
			if (seed !== undefined) {
				assertSeed(seed);
			}
			const { game, response, scan } = await this.current();
			const active = activeWorldName(
				game,
				this.options.game.config,
				scan.properties
			);
			const target = name ?? active;
			if (
				target !== active &&
				!response.worlds.some((world) => world.name === target)
			) {
				throw new AgentError("not_found", `World "${target}" not found`);
			}
			await this.removeWorld(game, target);
			await this.writeProperties(scan, {
				"level-name": target,
				...(seed === undefined ? {} : { "level-seed": seed }),
			});
			log.info("world reset", { name: target });
			return (await this.current()).response;
		});
	}

	/** Remove a world that is not the active one (allowed while running). */
	delete(name: string): Promise<WorldsResponse> {
		return this.wrap(async () => {
			const { game, response } = await this.current();
			const world = response.worlds.find((entry) => entry.name === name);
			if (!world) {
				throw new AgentError("not_found", `World "${name}" not found`);
			}
			if (world.active) {
				throw new AgentError(
					"invalid_params",
					"The active world cannot be deleted; switch to another world or reset it"
				);
			}
			await this.removeWorld(game, name);
			return (await this.current()).response;
		});
	}

	/**
	 * Import an uploaded archive (.zip/.tar(.gz)/.tgz for Java, .mcworld for
	 * Bedrock) or directory as world `name`, converting between the vanilla
	 * and split layouts. The source is removed afterwards.
	 */
	import(
		path: string,
		name: string,
		activate: boolean
	): Promise<WorldsResponse> {
		return this.stopped("import a world", async () => {
			const { game, response, scan } = await this.current();
			await this.files.assertDiskNotFull("import a world");
			const root = (await this.files.resolve("")).abs;
			for (const rel of worldPaths(game, name)) {
				if (await exists(join(root, rel))) {
					throw new AgentError(
						"already_exists",
						`A world or directory named "${rel}" already exists`
					);
				}
			}
			const source = await this.files.resolve(path);
			if (source.rel === "") {
				throw new AgentError("invalid_path", "Choose an archive or a folder");
			}
			const worldDirs = response.worlds.flatMap((world) => [
				world.path,
				...world.dimensionPaths,
			]);
			if (
				worldDirs.some(
					(dir) => source.rel === dir || source.rel.startsWith(`${dir}/`)
				)
			) {
				throw new AgentError(
					"invalid_params",
					"That folder already is a world; activate it instead"
				);
			}
			const st = await stat(source.abs).catch(() => {
				throw new AgentError("not_found", "The upload was not found");
			});
			const layout = serverLayout(
				this.options.game.config,
				scan,
				activeWorldName(game, this.options.game.config, scan.properties)
			);
			if (st.isDirectory()) {
				await this.importFrom(game, layout, source.abs, root, name);
			} else {
				await this.importArchive(game, layout, source.abs, root, name);
			}
			if (activate) {
				await this.writeProperties((await this.current()).scan, {
					"level-name": name,
				});
			}
			log.info("world imported", { layout, name });
			return (await this.current()).response;
		});
	}

	private async importArchive(
		game: WorldGame,
		layout: WorldLayout,
		archive: string,
		root: string,
		name: string
	): Promise<void> {
		const kind = importArchiveKind(game, archive);
		const staging = join(root, `${IMPORT_PREFIX}${randomId()}`);
		await this.files.runOps([{ mode: 0o755, op: "mkdir", path: staging }]);
		try {
			await extractArchive(this.files, {
				archive,
				destination: staging,
				kind,
				root,
			});
			await this.importFrom(game, layout, staging, root, name, {
				cleanupOnError: true,
			});
			await this.files.runOps([{ op: "remove", path: archive }]);
		} finally {
			await this.files.runOps([{ op: "remove", path: staging }]);
		}
	}

	/**
	 * Move the world found below `searchDir` into place as `name`. Every move
	 * is a rename inside the data root, run as the owner in one helper call.
	 */
	private async importFrom(
		game: WorldGame,
		layout: WorldLayout,
		searchDir: string,
		root: string,
		name: string,
		options: { cleanupOnError?: boolean } = {}
	): Promise<void> {
		const candidates = await runFsRead<string[]>(this.files.owner(), {
			dir: searchDir,
			maxDepth: IMPORT_MAX_DEPTH,
			op: "findLevelRoots",
		});
		const picked = pickImportRoot(game, candidates);
		const worldRoot =
			picked.root === "" ? searchDir : join(searchDir, picked.root);
		const ops = await planImportMoves({
			game,
			layout,
			name,
			root,
			splitSiblings: picked.root !== "",
			worldRoot,
		});
		try {
			await this.files.runOps(ops);
		} catch (error) {
			if (options.cleanupOnError) {
				await this.removeWorld(game, name).catch(() => undefined);
			}
			throw error;
		}
		if (worldRoot !== searchDir && (await exists(searchDir))) {
			await this.files.runOps([{ op: "remove", path: searchDir }]);
		}
	}
}

function importArchiveKind(game: WorldGame, archive: string): ArchiveKind {
	const isMcworld = MCWORLD_EXT.test(archive);
	if (game === "bedrock") {
		if (!isMcworld) {
			throw new AgentError(
				"invalid_params",
				"Bedrock worlds are imported from .mcworld files"
			);
		}
		return "zip";
	}
	const kind = isMcworld ? null : archiveKind(archive);
	if (!kind) {
		throw new AgentError(
			"invalid_params",
			"Upload the world as .zip, .tar.gz, .tgz or .tar"
		);
	}
	return kind;
}

export interface ImportMovePlan {
	game: WorldGame;
	layout: WorldLayout;
	name: string;
	/** Real data root. */
	root: string;
	/** Look for `<root>_nether` / `<root>_the_end` next to the world root. */
	splitSiblings: boolean;
	/** Absolute world root (contains level.dat). */
	worldRoot: string;
}

/**
 * The renames that put an imported world in place, converting
 * vanilla (`DIM-1` / `DIM1` inside) <-> split (`<name>_nether/DIM-1`,
 * `<name>_the_end/DIM1`) to the server's layout.
 */
export async function planImportMoves(plan: ImportMovePlan): Promise<FsOp[]> {
	const { game, name, root, worldRoot } = plan;
	if (game === "bedrock") {
		const worlds = join(root, BEDROCK_WORLDS_DIR);
		return [
			{ op: "mkdirp", path: worlds },
			{ from: worldRoot, op: "rename", to: join(worlds, name) },
		];
	}
	const target = join(root, name);
	const parent = dirname(worldRoot);
	const base = basename(worldRoot);
	const sibling = (suffix: string) => join(parent, `${base}${suffix}`);
	const nether = plan.splitSiblings ? sibling(NETHER_SUFFIX) : null;
	const end = plan.splitSiblings ? sibling(END_SUFFIX) : null;
	const ops: FsOp[] = [{ from: worldRoot, op: "rename", to: target }];
	const dims: [string | null, string, string][] = [
		[nether, NETHER_SUFFIX, NETHER_DIM],
		[end, END_SUFFIX, END_DIM],
	];
	for (const [siblingDir, suffix, dim] of dims) {
		const hasSibling = siblingDir !== null && (await isDirectory(siblingDir));
		const insideDim = join(worldRoot, dim);
		if (plan.layout === "java-split") {
			const splitDir = join(root, `${name}${suffix}`);
			if (hasSibling && siblingDir) {
				ops.push({ from: siblingDir, op: "rename", to: splitDir });
			} else if (await isDirectory(insideDim)) {
				ops.push(
					{ op: "mkdirp", path: splitDir },
					{ from: join(target, dim), op: "rename", to: join(splitDir, dim) }
				);
			}
		} else if (
			hasSibling &&
			siblingDir &&
			!(await isDirectory(insideDim)) &&
			(await isDirectory(join(siblingDir, dim)))
		) {
			ops.push({
				from: join(siblingDir, dim),
				op: "rename",
				to: join(target, dim),
			});
		}
	}
	return ops;
}
