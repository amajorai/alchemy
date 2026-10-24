import {
	AVAILABILITY_CACHE_MS,
	type HetznerServerTypesResponse,
	HetznerServerTypesResponseSchema,
	isPlanInStock,
	type PlanAvailabilityResponse,
	planAvailabilityFromServerTypes,
} from "@alchemy/shared/availability";
import { type LocationId, PLAN_LIST, type Plan } from "@alchemy/shared/plans";

import type { HetznerReader } from "./hetzner-api";
import { createLogger, errorMessage } from "./logger";

const log = createLogger("hetzner-availability");

const MB_PER_GB = 1024;
/** CPX types a capacity fallback may use, most preferred (cheapest) first. */
const CPX_TYPE = /^cpx\d{1,3}$/;

/** Fields of a server type the CPX fallback reads (the schema is loose). */
interface ServerTypeFacts {
	architecture?: string;
	cpu_type?: string;
	memory?: number;
	name: string;
}

interface Snapshot {
	at: number;
	response: HetznerServerTypesResponse;
}

function staticAvailability(
	plans: readonly Plan[]
): Record<string, LocationId[]> {
	return Object.fromEntries(
		plans.map((plan) => [plan.id, [...plan.locations]])
	);
}

/**
 * v5 B3: live Hetzner stock per plan × location, read from
 * `GET /v1/server_types` (`locations[].available`) and cached for
 * `AVAILABILITY_CACHE_MS`. Without a token (local driver) every plan
 * location is reported ("static"); when Hetzner is unreachable the last
 * good read is served ("cached").
 */
export class HetznerAvailability {
	private readonly reader: HetznerReader | null;
	private readonly now: () => number;
	private readonly plans: readonly Plan[];
	private snapshotCache: Snapshot | null = null;
	private inflight: Promise<Snapshot | null> | null = null;

	constructor(
		options: {
			now?: () => number;
			plans?: readonly Plan[];
			reader: HetznerReader | null;
		} = { reader: null }
	) {
		this.reader = options.reader;
		this.now = options.now ?? Date.now;
		this.plans = options.plans ?? PLAN_LIST;
	}

	/** Whether stock comes from Hetzner (false: the static plan locations). */
	get live(): boolean {
		return this.reader !== null;
	}

	/** Drop the cache (a create failed for capacity: re-read on next use). */
	invalidate(): void {
		this.snapshotCache = null;
	}

	/** `GET /api/plans/availability`. */
	async availability(): Promise<PlanAvailabilityResponse> {
		if (!this.reader) {
			return {
				checkedAt: null,
				plans: staticAvailability(this.plans),
				source: "static",
			};
		}
		const fresh = this.isFresh(this.snapshotCache);
		const snapshot = fresh ? this.snapshotCache : await this.refresh();
		if (!snapshot) {
			return {
				checkedAt: null,
				plans: staticAvailability(this.plans),
				source: "static",
			};
		}
		const live = this.isFresh(snapshot);
		return {
			checkedAt: new Date(snapshot.at).toISOString(),
			plans: planAvailabilityFromServerTypes(
				snapshot.response,
				new Date(this.now()),
				this.plans
			),
			source: live ? "live" : "cached",
		};
	}

	/** Whether a plan's server type can be created in a location right now. */
	async inStock(planId: string, location: LocationId): Promise<boolean> {
		return isPlanInStock(await this.availability(), planId, location);
	}

	/**
	 * v5 B3: a CPX type with exactly the plan's memory, x86, in stock in
	 * `location`, for a capacity fallback wake; null when there is none
	 * (or stock is not read from Hetzner).
	 */
	async fallbackServerType(
		plan: Plan,
		location: LocationId
	): Promise<string | null> {
		if (!this.reader) {
			return null;
		}
		const snapshot = this.isFresh(this.snapshotCache)
			? this.snapshotCache
			: await this.refresh();
		if (!snapshot) {
			return null;
		}
		const now = new Date(this.now());
		const candidates = snapshot.response.server_types
			.filter((type) => {
				const facts = type as unknown as ServerTypeFacts;
				return (
					CPX_TYPE.test(type.name) &&
					type.name !== plan.hetznerServerType &&
					(facts.architecture ?? "x86") === "x86" &&
					typeof facts.memory === "number" &&
					Math.round(facts.memory * MB_PER_GB) === plan.memoryMb
				);
			})
			.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
		for (const type of candidates) {
			const stock = planAvailabilityFromServerTypes(
				{ server_types: [type] },
				now,
				[
					{
						...plan,
						hetznerServerType: type.name,
						locations: [location],
					},
				]
			);
			if ((stock[plan.id] ?? []).includes(location)) {
				return type.name;
			}
		}
		return null;
	}

	private isFresh(snapshot: Snapshot | null): snapshot is Snapshot {
		return (
			snapshot !== null && this.now() - snapshot.at < AVAILABILITY_CACHE_MS
		);
	}

	/** Re-read Hetzner (coalesced); the last good snapshot on failure. */
	private refresh(): Promise<Snapshot | null> {
		this.inflight ??= this.read().finally(() => {
			this.inflight = null;
		});
		return this.inflight;
	}

	private async read(): Promise<Snapshot | null> {
		const { reader } = this;
		if (!reader) {
			return null;
		}
		try {
			const types = await reader.list("/server_types", "server_types");
			const response = HetznerServerTypesResponseSchema.parse({
				server_types: types,
			});
			this.snapshotCache = { at: this.now(), response };
			return this.snapshotCache;
		} catch (error) {
			log.warn("server type availability read failed", {
				error: errorMessage(error),
			});
			return this.snapshotCache;
		}
	}
}
