import type { GameServerDto } from "@alchemy/shared/api";
import { getGame } from "@alchemy/shared/games";
import { serverAccess } from "@alchemy/shared/permissions";
import {
	getPlan,
	STATIC_IP_ADDON,
	subscriptionMonthlyCents,
} from "@alchemy/shared/plans";

import { HOURS_PER_MONTH } from "@/lib/format";
import { TRANSITIONAL_STATUSES } from "@/lib/server-status";
import { trialHoursUsedUp } from "@/lib/trial";

/** Dashboard search, filters and summary (v4 U10). */

export const STATUS_FILTERS = [
	"all",
	"running",
	"sleeping",
	"stopped",
	"attention",
] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export const STATUS_FILTER_LABELS: Record<StatusFilter, string> = {
	all: "All",
	attention: "Needs attention",
	running: "Running",
	sleeping: "Sleeping",
	stopped: "Stopped",
};

export interface DashboardFilters {
	q: string;
	status: StatusFilter;
}

const MAX_QUERY_CHARS = 64;

export function parseDashboardFilters(
	params: Pick<URLSearchParams, "get">
): DashboardFilters {
	const status = params.get("status");
	return {
		q: (params.get("q") ?? "").slice(0, MAX_QUERY_CHARS),
		status: (STATUS_FILTERS as readonly string[]).includes(status ?? "")
			? (status as StatusFilter)
			: "all",
	};
}

/** `?q=&status=` with defaults left out ("" when nothing is set). */
export function dashboardQueryString(filters: DashboardFilters): string {
	const params = new URLSearchParams();
	const q = filters.q.trim();
	if (q) {
		params.set("q", q);
	}
	if (filters.status !== "all") {
		params.set("status", filters.status);
	}
	const qs = params.toString();
	return qs ? `?${qs}` : "";
}

/**
 * Filters to use after the URL changed: `prev` when it already serializes to
 * the same query (keeps untrimmed search text and avoids a re-render), else
 * the URL's filters.
 */
export function syncFiltersFromUrl(
	prev: DashboardFilters,
	fromUrl: DashboardFilters
): DashboardFilters {
	return dashboardQueryString(prev) === dashboardQueryString(fromUrl)
		? prev
		: fromUrl;
}

type ServerLike = Pick<
	GameServerDto,
	"status" | "powerState" | "agentConnected"
>;

/** Which filter group a server falls in (transitional servers only show under "all"). */
export function statusGroup(
	server: ServerLike
): Exclude<StatusFilter, "all"> | null {
	switch (server.status) {
		case "hibernated":
		case "hibernating":
		case "waking":
			return "sleeping";
		case "error":
		case "unreachable":
		case "suspended":
		case "pending_payment":
			return "attention";
		case "active":
			if (server.powerState === "crashed") {
				return "attention";
			}
			if (server.powerState === "running" || server.powerState === "starting") {
				return "running";
			}
			return "stopped";
		default:
			return TRANSITIONAL_STATUSES.has(server.status) ? null : "stopped";
	}
}

export function filterServers<
	T extends ServerLike &
		Pick<GameServerDto, "name" | "gameId" | "connectAddress" | "subdomain">,
>(servers: readonly T[], filters: DashboardFilters): T[] {
	const q = filters.q.trim().toLowerCase();
	return servers.filter((server) => {
		if (filters.status !== "all" && statusGroup(server) !== filters.status) {
			return false;
		}
		if (!q) {
			return true;
		}
		const game = getGame(server.gameId);
		return [
			server.name,
			game?.name ?? server.gameId,
			game?.shortName ?? "",
			server.connectAddress ?? "",
			server.subdomain ?? "",
		].some((value) => value.toLowerCase().includes(q));
	});
}

export interface DashboardSummary {
	/** Estimated monthly cost of owned servers in cents; null when billing is off. */
	estimatedMonthlyCents: number | null;
	hibernated: number;
	running: number;
	total: number;
}

/** Monthly estimate of one owned server in its current state. */
export function estimatedMonthlyCents(
	server: Pick<
		GameServerDto,
		"billing" | "planId" | "status" | "trial" | "staticIp"
	>
): number {
	const plan = getPlan(server.planId);
	if (!plan || server.trial || server.billing.mode === "free") {
		return 0;
	}
	if (server.status === "deleting" || server.status === "deleted") {
		return 0;
	}
	// v5 B2: only an explicit `staticIp: true` (v5 API) bills the add-on.
	const addon = server.staticIp === true;
	if (server.billing.mode === "subscription") {
		return subscriptionMonthlyCents(plan, { staticIp: addon });
	}
	const sleeping =
		server.status === "hibernated" || server.status === "suspended";
	const hourly =
		(sleeping ? plan.priceHibernatedHourlyCents : plan.priceHourlyCents) +
		(addon ? STATIC_IP_ADDON.priceHourlyCents : 0);
	return Math.round(hourly * HOURS_PER_MONTH);
}

export function dashboardSummary(
	servers: readonly GameServerDto[],
	billingEnabled: boolean
): DashboardSummary {
	let running = 0;
	let hibernated = 0;
	let cost = 0;
	for (const server of servers) {
		const group = statusGroup(server);
		if (group === "running") {
			running += 1;
		} else if (group === "sleeping") {
			hibernated += 1;
		}
		if (serverAccess(server).role === "owner") {
			cost += estimatedMonthlyCents(server);
		}
	}
	return {
		estimatedMonthlyCents: billingEnabled ? cost : null,
		hibernated,
		running,
		total: servers.length,
	};
}

/**
 * Card footer text: players when running, "Wakes on join" when asleep with
 * auto-wake, "Free hours used up" for an exhausted trial (it cannot wake).
 */
export function cardFooterText(
	server: Pick<GameServerDto, "status" | "powerState" | "autoWake"> &
		Partial<Pick<GameServerDto, "trial">>,
	players: { online: number; max: number } | null,
	wakerAvailable: boolean
): string | null {
	if (server.status === "hibernated" && trialHoursUsedUp(server)) {
		return "Free hours used up";
	}
	if (server.status === "hibernated") {
		return wakerAvailable && server.autoWake?.enabled
			? "Wakes on join"
			: "Asleep";
	}
	if (
		server.status === "active" &&
		server.powerState === "running" &&
		players
	) {
		return `${players.online} / ${players.max} players`;
	}
	return null;
}

/** Whether a card should fetch a player count (running, and the caller may read stats). */
export function wantsPlayerCount(
	server: Pick<
		GameServerDto,
		"status" | "powerState" | "agentConnected" | "access"
	>
): boolean {
	const access = serverAccess(server);
	const canRead =
		access.role === "owner" || access.permissions.includes("console.read");
	return (
		canRead &&
		server.status === "active" &&
		server.agentConnected &&
		server.powerState === "running"
	);
}
