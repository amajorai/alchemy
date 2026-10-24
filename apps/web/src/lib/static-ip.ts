import { type GameServerDto, hasStaticIp } from "@alchemy/shared/api";
import {
	formatCents,
	type Plan,
	STATIC_IP_ADDON,
	subscriptionMonthlyCents,
} from "@alchemy/shared/plans";

import { formatRate } from "@/lib/format";
import type { BillingMode } from "@/lib/plans-view";

/**
 * Static IP + wake-on-connect add-on (v5 B2). Without it a server has no
 * Floating IP: its IP address may change every time it wakes, and players
 * cannot wake it by joining (auto-wake needs the stable address the waker
 * answers on). Trials never get it.
 */

export const STATIC_IP_TITLE = "Static IP + wake-on-connect";

/** One-line explanation used by the wizard toggle and the settings card. */
export const STATIC_IP_DESCRIPTION =
	"Keeps the same IP address across hibernation and lets players wake the server just by joining.";

/** What happens without the add-on (honest copy, shown next to the toggle). */
export const WITHOUT_STATIC_IP_NOTE =
	"Without it the server's IP address may change each time it wakes from hibernation, and auto-wake on connect is unavailable.";

/** Statuses in which turning the add-on on or off restarts the server. */
const RESTART_STATUSES = new Set<GameServerDto["status"]>([
	"provisioning",
	"installing",
	"active",
	"waking",
	"unreachable",
	"error",
]);

/**
 * Whether a Static IP change restarts the server: the Floating IP is part
 * of the VM's boot config, so a running server is hibernated and woken
 * again (the API queues it); a hibernated one only gets a network update.
 */
export function staticIpChangeRestarts(
	server: Pick<GameServerDto, "status">
): boolean {
	return RESTART_STATUSES.has(server.status);
}

/** Confirmation text for turning the add-on on or off. */
export function staticIpConfirmText(input: {
	billingNote: string;
	enable: boolean;
	restarts: boolean;
}): string {
	const restart = input.restarts
		? "The server restarts to apply this (players are disconnected for a few minutes). "
		: "";
	if (input.enable) {
		return `${restart}A static IP is created and your server moves to it, so the address changes once, then stays the same across hibernation. ${input.billingNote}`;
	}
	return `${restart}The static IP is released and the server gets a new address. After that the address may change each time it wakes, and auto-wake on connect is turned off.`;
}

/** Connect card note for servers without the add-on. */
export function addressMayChangeNote(
	server: Pick<GameServerDto, "platformHostname">
): string {
	return server.platformHostname
		? "No static IP: the address may change when the server wakes. Share the hostname rather than the raw IP; after a wake it can take a few minutes to point at the new address."
		: "No static IP: the address may change when the server wakes. Check here for the current address after each wake.";
}

/** Price of the add-on in a billing mode ("+$4.99/mo", "+$0.007/h"). */
export function staticIpPriceLabel(billingMode: BillingMode): string {
	if (billingMode === "usage") {
		return `+${formatRate(STATIC_IP_ADDON.priceHourlyCents)}/h`;
	}
	return `+${formatCents(STATIC_IP_ADDON.priceMonthlyCents)}/mo`;
}

/** Fine print under the price: how the add-on is billed. */
export function staticIpBillingNote(billingMode: BillingMode): string {
	if (billingMode === "free") {
		return "Free during beta.";
	}
	if (billingMode === "usage") {
		return "Billed for every hour the server exists, running or hibernated.";
	}
	return "Billed monthly with the plan.";
}

/**
 * Subscription mode: the add-on chosen at create is a second Polar
 * checkout after the plan's (shown by the wizard summary).
 */
export const STATIC_IP_SECOND_CHECKOUT_NOTE =
	"The static IP is billed in a second checkout right after the plan's.";

/** Label of the button that opens the add-on's pending checkout. */
export const COMPLETE_STATIC_IP_CHECKOUT = "Complete Static IP checkout";

/** Why the add-on's checkout is still pending (success page, settings card). */
export const STATIC_IP_PENDING_NOTE =
	"You chose the static IP add-on, but its checkout isn't paid yet. Until it is, the server has no static IP and auto-wake stays off.";

/**
 * Whether the add-on chosen at create still needs its own checkout
 * (`staticIpPending` is only set by v5 APIs, and only when true).
 */
export function staticIpCheckoutPending(
	server: Pick<GameServerDto, "staticIpPending">
): boolean {
	return server.staticIpPending === true;
}

/** Whether the deploy wizard offers the add-on (not for trials, needs API support). */
export function staticIpOffered(input: {
	addonAvailable: boolean | undefined;
	trial: boolean;
}): boolean {
	return input.addonAvailable === true && !input.trial;
}

/** Monthly price of plan + add-on (subscription mode). */
export function monthlyTotalCents(plan: Plan, staticIp: boolean): number {
	return subscriptionMonthlyCents(plan, { staticIp });
}

/** Hourly running price of plan + add-on (usage mode). */
export function runningHourlyCents(plan: Plan, staticIp: boolean): number {
	return (
		plan.priceHourlyCents + (staticIp ? STATIC_IP_ADDON.priceHourlyCents : 0)
	);
}

/** Hourly hibernated price of plan + add-on (usage mode). */
export function hibernatedHourlyCents(plan: Plan, staticIp: boolean): number {
	return (
		plan.priceHibernatedHourlyCents +
		(staticIp ? STATIC_IP_ADDON.priceHourlyCents : 0)
	);
}

/**
 * Why auto-wake cannot be turned on for this server, or null when it can
 * (the waker must also serve the location; checked separately).
 */
export function autoWakeBlockedReason(
	server: Pick<GameServerDto, "staticIp" | "trial">
): string | null {
	if (server.trial) {
		return "Free trial servers don't wake on connect. Upgrade to add a static IP.";
	}
	if (!hasStaticIp(server)) {
		return "Auto-wake needs the Static IP add-on: players reach a sleeping server through its static IP.";
	}
	return null;
}
