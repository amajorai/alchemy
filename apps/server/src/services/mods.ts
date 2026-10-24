import { createHash } from "node:crypto";

import { toObjectId } from "@alchemy/db/ids";
import type { GameServerFields } from "@alchemy/db/models/game-server.model";
import {
	InstalledModRecord,
	type InstalledModRecordFields,
} from "@alchemy/db/models/installed-mod.model";
import { GAMES } from "@alchemy/shared/games";
import {
	type InstalledMod,
	isAllowedModDownloadUrl,
	isSafeJarName,
	MAX_MOD_FILE_BYTES,
	type ModTarget,
	type ModVersion,
	modTargetFor,
	type PluginSource,
	primaryModFile,
} from "@alchemy/shared/mods";
import { FILE_CHUNK_BYTES, type FileEntry } from "@alchemy/shared/protocol";

import { ApiHttpError, badRequest, conflict, notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { TunnelHub } from "../tunnel/hub";
import { RpcError, rpcTimeoutFor } from "../tunnel/rpc";
import type { ModrinthClient } from "./modrinth";

const log = createLogger("mods");

const JAR_SUFFIX = /\.jar(\.disabled)?$/;
const DISABLED_SUFFIX = /\.disabled$/;
/** Unknown jars up to this size are identified by sha1 (best effort). */
const IDENTIFY_MAX_BYTES = 50 * 1024 * 1024;
const IDENTIFY_MAX_FILES = 10;

type ServerVariables = Pick<GameServerFields, "gameId" | "variables">;

/** Catalog defaults merged with the server's overrides. */
export function effectiveVariables(
	server: ServerVariables
): Record<string, string> {
	const game = GAMES[server.gameId];
	const overrides =
		server.variables instanceof Map
			? Object.fromEntries(server.variables.entries())
			: { ...((server.variables ?? {}) as Record<string, string>) };
	const out: Record<string, string> = {};
	for (const variable of game?.variables ?? []) {
		out[variable.key] = overrides[variable.key] ?? variable.default;
	}
	return { ...out, ...overrides };
}

/** Why a server has no mod target (shown instead of the mods UI). */
export function unsupportedReason(server: ServerVariables): string {
	if (server.gameId !== "minecraft-java") {
		return "Mods and plugins are available for Minecraft Java servers. Use the workshop variables for Source games.";
	}
	const type = (effectiveVariables(server).TYPE ?? "").toUpperCase();
	if (type === "MODRINTH") {
		return "Mods are managed by the Modrinth modpack.";
	}
	return "Vanilla servers can't load plugins. Switch Server type to Paper or Fabric.";
}

/** The server's mod target, or 409 `mods_unsupported`. */
export async function requireModTarget(
	modrinth: Pick<ModrinthClient, "latestRelease">,
	server: ServerVariables
): Promise<ModTarget> {
	if (server.gameId !== "minecraft-java") {
		throw conflict(unsupportedReason(server), "mods_unsupported");
	}
	const target = modTargetFor(
		server.gameId,
		effectiveVariables(server),
		await modrinth.latestRelease()
	);
	if (!target) {
		throw conflict(unsupportedReason(server), "mods_unsupported");
	}
	return target;
}

/** Whether a Modrinth version can run on the target. */
export function isCompatible(version: ModVersion, target: ModTarget): boolean {
	const loaderOk = version.loaders.some((loader) =>
		target.loaders.includes(loader)
	);
	const versionOk =
		!target.gameVersion || version.gameVersions.includes(target.gameVersion);
	return loaderOk && versionOk;
}

export interface ModInstallPlan {
	file: { filename: string; sha1: string; size: number; url: string };
	path: string;
	projectTitle: string;
	/** v4 F6: where the file comes from (default modrinth). */
	source?: PluginSource;
	version: ModVersion;
}

/**
 * Resolve what to install and validate it server-side (F4): the file must
 * come from cdn.modrinth.com, be a safe `.jar` name and fit the size cap.
 */
export async function planModInstall(
	modrinth: ModrinthClient,
	target: ModTarget,
	input: { projectId: string; versionId?: string }
): Promise<ModInstallPlan> {
	const project = await modrinth.project(input.projectId);
	let version: ModVersion;
	if (input.versionId) {
		version = await modrinth.version(input.versionId);
		if (version.projectId !== project.id) {
			throw badRequest("That version belongs to a different project");
		}
		if (!isCompatible(version, target)) {
			throw badRequest(
				`That version does not support ${target.loaders[0]}${target.gameVersion ? ` ${target.gameVersion}` : ""}`
			);
		}
	} else {
		const versions = await modrinth.versions(project.id, target);
		const [newest] = versions;
		if (!newest) {
			throw notFound(
				`No version of ${project.title} supports this server (${target.loaders.join("/")}${target.gameVersion ? ` ${target.gameVersion}` : ""})`
			);
		}
		version = newest;
	}
	const file = primaryModFile(version);
	if (!file) {
		throw badRequest("That version has no downloadable file");
	}
	if (!isAllowedModDownloadUrl(file.url)) {
		throw badRequest("Only files hosted on cdn.modrinth.com can be installed");
	}
	if (!isSafeJarName(file.filename)) {
		throw badRequest("Only .jar files can be installed");
	}
	if (file.size > MAX_MOD_FILE_BYTES) {
		throw new ApiHttpError(413, "too_large", "That file is too large");
	}
	return {
		file,
		path: `${target.directory}/${file.filename}`,
		projectTitle: project.title,
		version,
	};
}

/** Download the planned file onto the VM and record it. */
export async function installMod(
	deps: { hub: Pick<TunnelHub, "call">; serverId: string; userId: string },
	plan: ModInstallPlan
): Promise<InstalledMod> {
	await deps.hub.call(
		deps.serverId,
		"fs.pull",
		{ path: plan.path, url: plan.file.url },
		{ timeoutMs: rpcTimeoutFor("fs.pull") }
	);
	await InstalledModRecord.findOneAndUpdate(
		{ path: plan.path, serverId: toObjectId(deps.serverId) },
		{
			$set: {
				installedBy: deps.userId,
				projectId: plan.version.projectId,
				sha1: plan.file.sha1,
				source: plan.source ?? "modrinth",
				title: plan.projectTitle,
				versionId: plan.version.id,
				versionNumber: plan.version.versionNumber,
			},
		},
		{ upsert: true }
	).exec();
	const record = {
		projectId: plan.version.projectId,
		title: plan.projectTitle,
		versionId: plan.version.id,
		versionNumber: plan.version.versionNumber,
	};
	const source = plan.source ?? "modrinth";
	return {
		disabled: false,
		fileName: plan.file.filename,
		modifiedAt: Date.now(),
		modrinth: source === "modrinth" ? record : null,
		path: plan.path,
		sizeBytes: plan.file.size,
		source: { kind: source, ...record },
	};
}

/** sha1 of a file on the VM, streamed with `fs.readChunk`. */
export async function remoteSha1(
	hub: Pick<TunnelHub, "call">,
	serverId: string,
	path: string
): Promise<string> {
	const hash = createHash("sha1");
	let offset = 0;
	for (;;) {
		const chunk = await hub.call(serverId, "fs.readChunk", {
			length: FILE_CHUNK_BYTES,
			offset,
			path,
		});
		const bytes = Buffer.from(chunk.data, "base64");
		hash.update(bytes);
		offset += bytes.byteLength;
		if (chunk.eof || bytes.byteLength === 0) {
			break;
		}
	}
	return hash.digest("hex");
}

type RecordLean = InstalledModRecordFields & { _id: unknown };

/** Installed jars of the target directory joined with install records. */
export async function listInstalledMods(
	deps: {
		hub: Pick<TunnelHub, "call">;
		modrinth: ModrinthClient;
		serverId: string;
	},
	target: ModTarget
): Promise<InstalledMod[]> {
	let entries: FileEntry[];
	try {
		({ entries } = await deps.hub.call(deps.serverId, "fs.list", {
			path: target.directory,
		}));
	} catch (error) {
		if (error instanceof RpcError && error.code === "not_found") {
			return [];
		}
		throw error;
	}
	const jars = entries.filter(
		(entry) => entry.type === "file" && JAR_SUFFIX.test(entry.name)
	);
	const records = await InstalledModRecord.find({
		serverId: toObjectId(deps.serverId),
	})
		.lean<RecordLean[]>()
		.exec();
	const byPath = new Map(records.map((record) => [record.path, record]));
	const mods: InstalledMod[] = jars.map((entry) => {
		const enabledPath = entry.path.replace(DISABLED_SUFFIX, "");
		const record = byPath.get(enabledPath) ?? byPath.get(entry.path);
		return {
			disabled: DISABLED_SUFFIX.test(entry.name),
			fileName: entry.name,
			modifiedAt: entry.modifiedAt,
			modrinth:
				record && (record.source ?? "modrinth") === "modrinth"
					? {
							projectId: record.projectId,
							title: record.title,
							versionId: record.versionId,
							versionNumber: record.versionNumber,
						}
					: null,
			path: entry.path,
			sizeBytes: entry.size,
			source: record
				? {
						kind: record.source ?? "modrinth",
						projectId: record.projectId,
						title: record.title,
						versionId: record.versionId,
						versionNumber: record.versionNumber,
					}
				: null,
		};
	});
	await identifyUnknown(deps, mods);
	return mods.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

/** Best effort: identify up to 10 unknown jars by sha1 via Modrinth. */
async function identifyUnknown(
	deps: {
		hub: Pick<TunnelHub, "call">;
		modrinth: ModrinthClient;
		serverId: string;
	},
	mods: InstalledMod[]
): Promise<void> {
	const unknown = mods
		.filter(
			(mod) =>
				!(mod.modrinth || mod.source) && mod.sizeBytes <= IDENTIFY_MAX_BYTES
		)
		.slice(0, IDENTIFY_MAX_FILES);
	if (unknown.length === 0) {
		return;
	}
	try {
		const hashes = new Map<string, InstalledMod>();
		for (const mod of unknown) {
			hashes.set(await remoteSha1(deps.hub, deps.serverId, mod.path), mod);
		}
		const versions = await deps.modrinth.versionsByHash([...hashes.keys()]);
		for (const [sha1, version] of Object.entries(versions)) {
			const mod = hashes.get(sha1);
			if (!mod) {
				continue;
			}
			const project = await deps.modrinth.project(version.projectId);
			mod.modrinth = {
				projectId: version.projectId,
				title: project.title,
				versionId: version.id,
				versionNumber: version.versionNumber,
			};
		}
	} catch (error) {
		log.debug("jar identification skipped", {
			error: errorMessage(error),
			serverId: deps.serverId,
		});
	}
}
