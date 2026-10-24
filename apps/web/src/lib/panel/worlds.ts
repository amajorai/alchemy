import type { GameId } from "@alchemy/shared/games";
import {
	isValidWorldName,
	WORLD_IMPORT_EXTENSIONS,
	WORLD_NAME_MAX_CHARS,
} from "@alchemy/shared/worlds";

/** Worlds tab helpers (v4 F8). */

/** Where imported archives are uploaded before `world.import` (relative to the data root). */
export const WORLD_UPLOAD_DIR = "uploads";

const FALLBACK_WORLD_NAME = "imported-world";
const UNSAFE_NAME_CHARS = /[^\w .-]/g;
const WHITESPACE_RUN = /\s+/g;
const DOT_RUN = /\.{2,}/g;
const LEADING_NON_ALNUM = /^[^A-Za-z0-9]+/;

/** Archive extension of a file name (longest match first), or null. */
export function worldArchiveExtension(fileName: string): string | null {
	const lower = fileName.toLowerCase();
	const sorted = [...WORLD_IMPORT_EXTENSIONS].sort(
		(a, b) => b.length - a.length
	);
	return sorted.find((extension) => lower.endsWith(extension)) ?? null;
}

/** Whether a file can be imported as a world on this game (.mcworld is Bedrock only). */
export function isImportableWorldFile(
	fileName: string,
	gameId: GameId
): boolean {
	const extension = worldArchiveExtension(fileName);
	if (!extension) {
		return false;
	}
	return extension !== ".mcworld" || gameId === "minecraft-bedrock";
}

/** Accept attribute of the file picker. */
export function worldFileAccept(gameId: GameId): string {
	return WORLD_IMPORT_EXTENSIONS.filter(
		(extension) => extension !== ".mcworld" || gameId === "minecraft-bedrock"
	).join(",");
}

/** A safe world name derived from the archive name ("My World (1).zip" -> "My World (1)" -> "My World 1"). */
export function worldNameFromFile(fileName: string): string {
	const extension = worldArchiveExtension(fileName);
	const base = extension ? fileName.slice(0, -extension.length) : fileName;
	const cleaned = base
		.replace(UNSAFE_NAME_CHARS, " ")
		.replace(WHITESPACE_RUN, " ")
		.replace(DOT_RUN, ".")
		.replace(LEADING_NON_ALNUM, "")
		.trim()
		.slice(0, WORLD_NAME_MAX_CHARS)
		.trim();
	return isValidWorldName(cleaned) ? cleaned : FALLBACK_WORLD_NAME;
}

/** `name`, or `name-2`, `name-3`, … when taken. */
export function uniqueWorldName(
	name: string,
	existing: readonly string[]
): string {
	const taken = new Set(existing.map((item) => item.toLowerCase()));
	if (!taken.has(name.toLowerCase())) {
		return name;
	}
	for (let index = 2; index < 1000; index += 1) {
		const suffix = `-${index}`;
		const candidate = `${name.slice(0, WORLD_NAME_MAX_CHARS - suffix.length)}${suffix}`;
		if (!taken.has(candidate.toLowerCase())) {
			return candidate;
		}
	}
	return name;
}

/** Path the upload lands at (`uploads/<file>`), preferring what the API reports. */
export function uploadedWorldPath(
	fileName: string,
	uploaded: readonly string[] | undefined
): string {
	return uploaded?.[0] ?? `${WORLD_UPLOAD_DIR}/${fileName}`;
}
