/**
 * Hetzner server type facts the stacks need without an API call: memory
 * per type (to validate a `GS_SERVER_TYPE` override, v5 B3), the CPX types
 * a capacity fallback wake may use, and the waker type candidates per
 * location (v5 H5). Pure; import via `@alchemy/infra/server-types`.
 *
 * `scripts/hetzner-preflight.ts` compares {@link SERVER_TYPE_MEMORY_MB}
 * with the live `GET /v1/server_types` (`memory`, in GB) so drift shows up.
 */
import type { HetznerServerTypesResponse } from "@alchemy/shared/availability";
import type { LocationId, NetworkZone, Plan } from "@alchemy/shared/plans";

const GB = 1024;

/** Memory (MB) of every Hetzner shared/dedicated x86 type we may run. */
export const SERVER_TYPE_MEMORY_MB: Readonly<Record<string, number>> = {
	// Dedicated vCPU (CCX).
	ccx13: 8 * GB,
	ccx23: 16 * GB,
	ccx33: 32 * GB,
	ccx43: 64 * GB,
	ccx53: 128 * GB,
	ccx63: 192 * GB,
	// Shared vCPU, regional (CPX, first generation: US and Singapore).
	cpx11: 2 * GB,
	// Shared vCPU, regional (CPX, second generation).
	cpx12: 2 * GB,
	cpx21: 4 * GB,
	cpx22: 4 * GB,
	cpx31: 8 * GB,
	cpx32: 8 * GB,
	cpx41: 16 * GB,
	cpx42: 16 * GB,
	cpx51: 32 * GB,
	cpx52: 24 * GB,
	cpx62: 32 * GB,
	// Shared vCPU, cost-optimized (CX, EU only). cx22..cx52 are the
	// pre-2025 names some existing servers still run.
	cx22: 4 * GB,
	cx23: 4 * GB,
	cx32: 8 * GB,
	cx33: 8 * GB,
	cx42: 16 * GB,
	cx43: 16 * GB,
	cx52: 32 * GB,
	cx53: 32 * GB,
};

/** Memory of a type in MB, or undefined for a type this table does not know. */
export const serverTypeMemoryMb = (type: string): number | undefined =>
	SERVER_TYPE_MEMORY_MB[type.toLowerCase()];

/**
 * Validate a `GS_SERVER_TYPE` override for a plan: a known type with at
 * least the plan's memory (the game's `-Xmx`/limits are sized from the
 * plan). Returns an error message, or null when the override is fine.
 */
export const serverTypeOverrideError = (
	type: string,
	plan: Plan
): string | null => {
	const memoryMb = serverTypeMemoryMb(type);
	if (memoryMb === undefined) {
		return `GS_SERVER_TYPE "${type}" is not a known Hetzner server type`;
	}
	if (memoryMb < plan.memoryMb) {
		return `GS_SERVER_TYPE "${type}" has ${memoryMb} MB of memory, less than plan "${plan.id}" (${plan.memoryMb} MB)`;
	}
	return null;
};

/** CPX types in preference order (second generation first). */
const CPX_PREFERENCE = [
	"cpx12",
	"cpx22",
	"cpx32",
	"cpx42",
	"cpx52",
	"cpx62",
	"cpx11",
	"cpx21",
	"cpx31",
	"cpx41",
	"cpx51",
] as const;

/**
 * v5 B3: CPX types with exactly the plan's memory, for a wake whose own
 * type is sold out in the server's location (the provisioner passes one
 * as `GS_SERVER_TYPE`). Never used for new servers.
 */
export const capacityFallbackServerTypes = (plan: Plan): string[] =>
	CPX_PREFERENCE.filter(
		(type) =>
			type !== plan.hetznerServerType &&
			SERVER_TYPE_MEMORY_MB[type] === plan.memoryMb
	);

/**
 * v5 H5: waker VM type candidates per location, first = default. The
 * waker needs ~200 MB, so the smallest type that is in stock wins.
 */
export const WAKER_SERVER_TYPE_CANDIDATES: Readonly<
	Record<LocationId, readonly string[]>
> = {
	ash: ["cpx11", "cpx21"],
	fsn1: ["cx23", "cpx12", "cpx22"],
	hel1: ["cpx12", "cx23", "cpx22"],
	hil: ["cpx11", "cpx21"],
	nbg1: ["cx23", "cpx12", "cpx22"],
	sin: ["cpx12", "cpx11", "cpx22"],
};

/**
 * v5 H5: the waker location of each network zone (one waker serves the
 * whole zone; `PLATFORM_WAKER_LOCATIONS=eu-central` means nbg1).
 */
export const ZONE_WAKER_LOCATION: Readonly<Record<NetworkZone, LocationId>> = {
	"ap-southeast": "sin",
	"eu-central": "nbg1",
	"us-east": "ash",
	"us-west": "hil",
};

const isPast = (value: string | undefined, now: Date): boolean => {
	if (!value) {
		return false;
	}
	const at = Date.parse(value);
	return Number.isFinite(at) && at <= now.getTime();
};

/** Whether `type` can be created in `location` according to the response. */
export const serverTypeInStock = (
	response: HetznerServerTypesResponse,
	type: string,
	location: string,
	now: Date
): boolean => {
	const entry = response.server_types.find(
		(candidate) => candidate.name === type
	);
	if (!entry || isPast(entry.deprecation?.unavailable_after, now)) {
		return false;
	}
	return entry.locations.some(
		(item) =>
			item.name === location &&
			item.available !== false &&
			!isPast(item.deprecation?.unavailable_after, now)
	);
};

/**
 * First candidate in stock in `location`, or the first candidate when
 * none is (the create then fails with Hetzner's own error, which names
 * the type). Without a response (no token), the first candidate.
 */
export const pickServerType = (
	candidates: readonly string[],
	location: string,
	response: HetznerServerTypesResponse | undefined,
	now: Date = new Date()
): string => {
	const [first] = candidates;
	if (first === undefined) {
		throw new Error(`No server type candidates for ${location}`);
	}
	if (!response) {
		return first;
	}
	return (
		candidates.find((type) =>
			serverTypeInStock(response, type, location, now)
		) ?? first
	);
};
