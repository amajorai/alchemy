import type { CatalogFeatures } from "@alchemy/shared/api";
import type { GameDefinition } from "@alchemy/shared/games";
import {
	MODPACK_SERVER_TYPES,
	type ModpackPreflight,
	type ModpackSource,
} from "@alchemy/shared/modpacks";

import { effectiveVariable } from "./mods";

/** Modpacks section helpers (v4 F6). */

export const MODPACK_SOURCE_LABELS: Record<ModpackSource, string> = {
	curseforge: "CurseForge",
	ftb: "FTB",
	modrinth: "Modrinth",
};

/** Sources to offer: CurseForge only when the platform has a key. */
export function modpackSources(
	features: Pick<CatalogFeatures, "curseforge">
): ModpackSource[] {
	return features.curseforge
		? ["modrinth", "curseforge", "ftb"]
		: ["modrinth", "ftb"];
}

export interface CurrentModpack {
	packId: string;
	source: ModpackSource;
	versionId: string | null;
}

const PACK_VARIABLES: Record<ModpackSource, { pack: string; version: string }> =
	{
		curseforge: { pack: "CF_SLUG", version: "CF_FILE_ID" },
		ftb: { pack: "FTB_MODPACK_ID", version: "FTB_MODPACK_VERSION_ID" },
		modrinth: { pack: "MODRINTH_MODPACK", version: "MODRINTH_VERSION" },
	};

/** The pack the server runs, read from its startup variables. */
export function currentModpack(
	game: GameDefinition,
	variables: Record<string, string>
): CurrentModpack | null {
	const type = effectiveVariable(game, variables, "TYPE")?.toUpperCase();
	const source = (Object.keys(MODPACK_SERVER_TYPES) as ModpackSource[]).find(
		(key) => MODPACK_SERVER_TYPES[key] === type
	);
	if (!source) {
		return null;
	}
	const names = PACK_VARIABLES[source];
	const packId = effectiveVariable(game, variables, names.pack)?.trim();
	if (!packId) {
		return null;
	}
	const versionId = effectiveVariable(game, variables, names.version)?.trim();
	return { packId, source, versionId: versionId || null };
}

export interface PreflightBar {
	ok: boolean;
	/** 0-100 share of what is available. */
	percent: number;
	text: string;
}

function formatMb(mb: number): string {
	return mb >= 1024 ? `${Number((mb / 1024).toFixed(1))} GB` : `${mb} MB`;
}

function formatGb(bytes: number): string {
	return `${Number((bytes / 1024 ** 3).toFixed(1))} GB`;
}

/** Memory bar: what the pack needs (recommended if known) vs what the plan gives the game. */
export function memoryBar(preflight: ModpackPreflight): PreflightBar {
	const { availableMb, recommendedMb, requiredMb, ok } = preflight.memory;
	const needed = recommendedMb ?? requiredMb;
	return {
		ok,
		percent:
			availableMb > 0 ? Math.min(100, (needed / availableMb) * 100) : 100,
		text: `Needs ${formatMb(needed)}${recommendedMb ? " (recommended)" : ""} · plan has ${formatMb(availableMb)}`,
	};
}

/** Disk bar, or null when the download size or free space is unknown. */
export function diskBar(preflight: ModpackPreflight): PreflightBar | null {
	const { freeBytes, requiredBytes, ok } = preflight.disk;
	if (freeBytes === null || requiredBytes === null) {
		return null;
	}
	return {
		ok,
		percent:
			freeBytes > 0 ? Math.min(100, (requiredBytes / freeBytes) * 100) : 100,
		text: `Needs about ${formatGb(requiredBytes)} · ${formatGb(freeBytes)} free`,
	};
}

/** Whether the install may go ahead: disk always enforced, memory only without `force`. */
export function canInstallModpack(
	preflight: ModpackPreflight,
	force: boolean
): boolean {
	if (!preflight.disk.ok) {
		return false;
	}
	return preflight.memory.ok || force;
}
