import type { GameServerDto } from "@alchemy/shared/api";
import type { GameDefinition } from "@alchemy/shared/games";
import {
	formatCents,
	type LocationId,
	type Plan,
	type PlanChangeCheck,
	planAvailableIn,
	validatePlanChange,
} from "@alchemy/shared/plans";

import { ApiRequestError } from "@/lib/api";
import { formatMemory, formatRate } from "@/lib/format";

/** Plan change helpers for the Settings → Plan card (F6). */

export interface PlanOption {
	check: PlanChangeCheck;
	plan: Plan;
}

/** Every plan with its validation result against the current one. */
export function planOptions(input: {
	current: Plan;
	game: GameDefinition;
	location: LocationId;
	plans: readonly Plan[];
}): PlanOption[] {
	return input.plans.map((plan) => ({
		check: validatePlanChange({
			current: input.current,
			game: input.game,
			location: input.location,
			target: plan,
		}),
		plan,
	}));
}

export type DiffDirection = "up" | "down" | "same";

export interface PlanDiffRow {
	direction: DiffDirection;
	from: string;
	label: string;
	to: string;
}

function direction(from: number, to: number): DiffDirection {
	if (to > from) {
		return "up";
	}
	return to < from ? "down" : "same";
}

/** Side-by-side spec comparison; price per month or per hour by billing mode. */
export function planDiff(
	current: Plan,
	target: Plan,
	billingMode: GameServerDto["billing"]["mode"],
	/** v5 B1: a move from a retired plan to its successor keeps the larger Volume. */
	keepsLargerVolume = false
): PlanDiffRow[] {
	const targetVolumeGb = keepsLargerVolume
		? Math.max(current.volumeGb, target.volumeGb)
		: target.volumeGb;
	const rows: PlanDiffRow[] = [
		{
			direction: direction(current.vcpu, target.vcpu),
			from: `${current.vcpu} vCPU`,
			label: "CPU",
			to: `${target.vcpu} vCPU`,
		},
		{
			direction: direction(current.memoryMb, target.memoryMb),
			from: formatMemory(current.memoryMb),
			label: "Memory",
			to: formatMemory(target.memoryMb),
		},
		{
			direction: direction(current.diskGb, target.diskGb),
			from: `${current.diskGb} GB`,
			label: "System disk",
			to: `${target.diskGb} GB`,
		},
		{
			direction: direction(current.volumeGb, targetVolumeGb),
			from: `${current.volumeGb} GB`,
			label: "Data volume",
			to: keepsLargerVolume
				? `${targetVolumeGb} GB (kept)`
				: `${targetVolumeGb} GB`,
		},
	];
	if (billingMode === "usage") {
		rows.push({
			direction: direction(current.priceHourlyCents, target.priceHourlyCents),
			from: `${formatRate(current.priceHourlyCents)}/h`,
			label: "Price running",
			to: `${formatRate(target.priceHourlyCents)}/h`,
		});
	} else if (billingMode === "subscription") {
		rows.push({
			direction: direction(current.priceMonthlyCents, target.priceMonthlyCents),
			from: `${formatCents(current.priceMonthlyCents)}/mo`,
			label: "Price",
			to: `${formatCents(target.priceMonthlyCents)}/mo`,
		});
	}
	return rows;
}

/**
 * Plans offered in the plan picker (v5 B1): every plan on sale, plus the
 * current one when it is retired (shown as current, never as a target).
 */
export function planChoices(current: Plan, sellable: readonly Plan[]): Plan[] {
	return current.sellable ? [...sellable] : [current, ...sellable];
}

/**
 * The free move off a retired plan, or null when the plan is on sale or the
 * successor is not sold in the server's location (e.g. Inferno in Ashburn).
 */
export function retiredPlanSuccessor(
	current: Plan,
	lookup: (id: string) => Plan | undefined,
	location: LocationId
): Plan | null {
	if (current.sellable || !current.successorPlanId) {
		return null;
	}
	const successor = lookup(current.successorPlanId);
	if (!(successor?.sellable && planAvailableIn(successor, location))) {
		return null;
	}
	return successor;
}

/** Statuses in which the API accepts a plan change. */
const CHANGEABLE = new Set<GameServerDto["status"]>([
	"active",
	"installing",
	"hibernated",
	"unreachable",
	"error",
]);

export function canChangePlanNow(server: GameServerDto): boolean {
	return CHANGEABLE.has(server.status) && !server.pendingPlanId;
}

/** Text of the confirmation dialog. */
export function planChangeNotice(
	server: GameServerDto,
	target: Plan,
	billingMode: GameServerDto["billing"]["mode"]
): string {
	const billing =
		billingMode === "subscription" ? " Billing is prorated by Polar." : "";
	if (server.status === "hibernated") {
		return `The change applies on next wake: the server starts on ${target.name} the next time it wakes.${billing}`;
	}
	return `Your server will hibernate and restart on ${target.name} (about 2–4 minutes). Players are disconnected during the switch.${billing}`;
}

/**
 * Checkout URL from a 402 `checkout_required` plan change (a trial server
 * under subscription billing must pay through Polar first), else null.
 */
export function trialUpgradeCheckoutUrl(error: unknown): string | null {
	if (
		!(error instanceof ApiRequestError) ||
		error.code !== "checkout_required"
	) {
		return null;
	}
	const { details } = error;
	if (
		typeof details === "object" &&
		details !== null &&
		"checkoutUrl" in details &&
		typeof details.checkoutUrl === "string" &&
		details.checkoutUrl.length > 0
	) {
		return details.checkoutUrl;
	}
	return null;
}
