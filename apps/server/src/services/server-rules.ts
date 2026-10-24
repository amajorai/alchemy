import type {
	GameServerDoc,
	GameServerFields,
} from "@alchemy/db/models/game-server.model";
import type { CapacityUnavailableDetails } from "@alchemy/shared/availability";
import { type GameDefinition, getGame } from "@alchemy/shared/games";
import {
	isLocationOpen,
	LOCATIONS,
	type LocationId,
	type Plan,
} from "@alchemy/shared/plans";

import { ApiHttpError } from "../lib/errors";
import type { HetznerAvailability } from "../lib/hetzner-availability";
import type { CapacityGauge } from "./capacity-gauge";

/** 400 `plan_not_sellable` (v5 B1). */
export const planNotSellable = (plan: Plan) =>
	new ApiHttpError(
		400,
		"plan_not_sellable",
		`${plan.name} is no longer offered to new servers`,
		{ planId: plan.id, successorPlanId: plan.successorPlanId ?? null }
	);

/** 409 `capacity_unavailable` with `CapacityUnavailableDetails`. */
export function capacityUnavailable(
	details: CapacityUnavailableDetails
): ApiHttpError {
	const { city } = LOCATIONS[details.location];
	const messages: Record<CapacityUnavailableDetails["reason"], string> = {
		account_limit: "We are at capacity right now; please try again later",
		region_closed: `${city} is not open yet; join the waitlist to hear when it is`,
		sold_out: `This plan is sold out in ${city} right now; pick another location or join the waitlist`,
	};
	return new ApiHttpError(
		409,
		"capacity_unavailable",
		messages[details.reason],
		details
	);
}

export interface SellDeps {
	availability: Pick<HetznerAvailability, "inStock">;
	capacity: Pick<CapacityGauge, "blockingResource">;
}

/**
 * v5 B1/B3/B5: whether a new server (create, checkout, trial upgrade) of
 * `plan` may be sold in `location`, checked before any Polar call:
 * the plan is sellable (400 `plan_not_sellable`), the location is open,
 * Hetzner has stock and the account is below its limits (409
 * `capacity_unavailable` with `region_closed` / `sold_out` /
 * `account_limit`).
 */
export async function assertCanSell(
	deps: SellDeps,
	input: {
		location: LocationId;
		plan: Plan;
		/** Skip the account-limit check (no new resources, e.g. a checkout of an existing record). */
		skipCapacity?: boolean;
		staticIp: boolean;
	}
): Promise<void> {
	const { location, plan } = input;
	if (!plan.sellable) {
		throw planNotSellable(plan);
	}
	if (!isLocationOpen(location)) {
		throw capacityUnavailable({
			location,
			planId: plan.id,
			reason: "region_closed",
		});
	}
	if (!(await deps.availability.inStock(plan.id, location))) {
		throw capacityUnavailable({
			location,
			planId: plan.id,
			reason: "sold_out",
		});
	}
	if (input.skipCapacity) {
		return;
	}
	const blocking = await deps.capacity.blockingResource({
		staticIp: input.staticIp,
		volumeGb: plan.volumeGb,
	});
	if (blocking) {
		throw capacityUnavailable({
			location,
			planId: plan.id,
			reason: "account_limit",
		});
	}
}

/** 409/400 `eula_required` with the game's EULA as details. */
export function eulaRequired(
	game: GameDefinition,
	status: 400 | 409 = 409
): ApiHttpError {
	return new ApiHttpError(
		status,
		"eula_required",
		status === 400
			? `Accept the ${game.eula?.name ?? "game's license"} to create this server`
			: `Accept the ${game.eula?.name ?? "game's license"} before starting the server`,
		{ eula: game.eula }
	);
}

/**
 * v5 B7: a user-initiated start, restart, redeploy, reinstall or version
 * change of a server whose game has an EULA needs it accepted (servers
 * created before v5 are prompted here once). Automatic starts (wake on
 * connect, schedules) are not gated.
 */
export function assertEulaAccepted(
	server: Pick<GameServerFields, "eula" | "gameId">
): void {
	const game = getGame(server.gameId);
	if (game?.eula && !server.eula?.acceptedAt) {
		throw eulaRequired(game);
	}
}

/** Whether the server already left the free trial (paid plan). */
export function isTrialServer(server: Pick<GameServerDoc, "trial">): boolean {
	return server.trial?.active === true;
}
