import type { GameDefinition, GameVariable } from "@alchemy/shared/games";
import type { InstalledMod, ModVersion } from "@alchemy/shared/mods";

/** Mods tab helpers (F4). */

const COMPACT = new Intl.NumberFormat("en", {
	maximumFractionDigits: 1,
	notation: "compact",
});

export function formatCount(value: number): string {
	return COMPACT.format(value);
}

const VERSION_TYPE_RANK: Record<ModVersion["versionType"], number> = {
	alpha: 2,
	beta: 1,
	release: 0,
};

/** Versions sorted like the server picks one: release > beta > alpha, then newest. */
export function sortVersions(versions: readonly ModVersion[]): ModVersion[] {
	return [...versions].sort((a, b) => {
		const rank =
			VERSION_TYPE_RANK[a.versionType] - VERSION_TYPE_RANK[b.versionType];
		if (rank !== 0) {
			return rank;
		}
		return b.datePublished.localeCompare(a.datePublished);
	});
}

/** The version the server would install when none is chosen. */
export function preferredVersion(
	versions: readonly ModVersion[]
): ModVersion | null {
	return sortVersions(versions)[0] ?? null;
}

/** Whether a newer compatible version than the installed one exists. */
export function updateAvailable(
	mod: InstalledMod,
	versions: readonly ModVersion[] | undefined
): ModVersion | null {
	if (!(mod.modrinth && versions?.length)) {
		return null;
	}
	const best = preferredVersion(versions);
	return best && best.id !== mod.modrinth.versionId ? best : null;
}

/** Variables of a group ("workshop" / "modpack") for a game. */
export function groupVariables(
	game: GameDefinition,
	group: NonNullable<GameVariable["group"]>
): GameVariable[] {
	return game.variables.filter((variable) => variable.group === group);
}

/** Variables shown in Settings (grouped ones live in the Mods tab). */
export function generalVariables(game: GameDefinition): GameVariable[] {
	return game.variables.filter((variable) => variable.group === undefined);
}

export const WORKSHOP_LINKS: Partial<Record<GameDefinition["id"], string>> = {
	cs2: "https://steamcommunity.com/app/730/workshop/",
	tf2: "https://steamcommunity.com/app/440/workshop/",
};

/** Effective value of a variable (override or catalog default). */
export function effectiveVariable(
	game: GameDefinition,
	overrides: Record<string, string>,
	key: string
): string | undefined {
	return overrides[key] ?? game.variables.find((v) => v.key === key)?.default;
}
