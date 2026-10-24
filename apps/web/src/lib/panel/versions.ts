import {
	isDowngrade,
	MINECRAFT_SERVER_TYPES,
	type MinecraftServerType,
	type MinecraftVersion,
} from "@alchemy/shared/versions";

/** Version switcher helpers (v4 F7). */

export const SERVER_TYPE_LABELS: Record<MinecraftServerType, string> = {
	FABRIC: "Fabric",
	FORGE: "Forge",
	NEOFORGE: "NeoForge",
	PAPER: "Paper",
	PURPUR: "Purpur",
	QUILT: "Quilt",
	VANILLA: "Vanilla",
};

/** Moving-target versions itzg resolves on every start. */
export const LATEST_VERSION = "LATEST";
export const SNAPSHOT_VERSION = "SNAPSHOT";

export function asServerType(
	value: string | undefined
): MinecraftServerType | null {
	const upper = value?.toUpperCase();
	return (MINECRAFT_SERVER_TYPES as readonly string[]).includes(upper ?? "")
		? (upper as MinecraftServerType)
		: null;
}

/** Selectable versions: supported ones, newest first (the API already sorts). */
export function selectableVersions(
	versions: readonly MinecraftVersion[]
): MinecraftVersion[] {
	return versions.filter((version) => version.supported);
}

/**
 * The version a choice resolves to for the downgrade check: "LATEST" means
 * the catalog's newest stable version; "SNAPSHOT" has no fixed order.
 */
export function resolvedTarget(
	choice: string,
	latest: string | null
): string | null {
	if (choice === LATEST_VERSION) {
		return latest;
	}
	if (choice === SNAPSHOT_VERSION) {
		return null;
	}
	return choice;
}

/** Whether switching to `choice` moves the world to an older game version. */
export function needsDowngradeConfirmation(
	lastRunVersion: string | null,
	choice: string,
	latest: string | null
): boolean {
	const target = resolvedTarget(choice, latest);
	return target !== null && isDowngrade(lastRunVersion, target);
}

export function sameSelection(
	current: { type: string; configured: string },
	next: { type: MinecraftServerType; version: string }
): boolean {
	return (
		current.type.toUpperCase() === next.type &&
		initialVersionChoice(current.configured).toUpperCase() ===
			next.version.toUpperCase()
	);
}

/** Initial select value for a configured `VERSION` ("" or "latest" = LATEST). */
export function initialVersionChoice(configured: string): string {
	const trimmed = configured.trim();
	if (!trimmed || trimmed.toUpperCase() === LATEST_VERSION) {
		return LATEST_VERSION;
	}
	return trimmed.toUpperCase() === SNAPSHOT_VERSION
		? SNAPSHOT_VERSION
		: trimmed;
}
