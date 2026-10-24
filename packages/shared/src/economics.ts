import { z } from "zod";

import {
	EU_LOCATIONS,
	type LocationId,
	PLAN_LIST,
	type Plan,
	type PlanId,
	STATIC_IP_ADDON,
	USAGE_MINIMUM_MONTHLY_CENTS,
} from "./plans";

/**
 * Unit economics (v5 H4). Every price in `plans.ts` must be re-checkable
 * against Hetzner's live `GET /v1/pricing`:
 *
 *   HCLOUD_TOKEN=… bun scripts/check-unit-economics.ts
 *
 * parses the response with {@link HetznerPricingResponseSchema}, converts
 * it with {@link costAssumptionsFromPricing} and prints
 * {@link marginReport}; it exits non-zero when {@link marginViolations}
 * finds a sellable plan (or the Static IP add-on) whose margin is below
 * {@link MIN_SELLABLE_MARGIN}. {@link COST_ASSUMPTIONS} is the offline
 * snapshot the unit tests use.
 *
 * Definitions (all prices and costs in USD cents, excluding VAT):
 * - gross margin = (price − cost) / price, before payment fees;
 * - net margin = (price × (1 − POLAR_FEE.pct) − POLAR_FEE.fixedCents − cost)
 *   / that same net price, after Polar's fee on a monthly invoice;
 * - a running hour costs the server type's hourly price, its primary IPv4
 *   and the Volume; a hibernated hour costs the Volume only (the Floating
 *   IP is the add-on); a month has {@link HOURS_PER_MONTH} hours and a VM
 *   running all month is capped at the type's monthly price.
 */

/** Hours in a billing month (365 × 24 / 12). */
export const HOURS_PER_MONTH = 730;

/** Polar's fee per invoice (v5 backlog: 7% + 50¢). */
export const POLAR_FEE = { fixedCents: 50, pct: 0.07 } as const;

/** Minimum gross margin of every sellable price (user decision for v5). */
export const MIN_SELLABLE_MARGIN = 0.1;

/** H4 unit-test floor: net margin of a sellable plan running all month. */
export const MIN_FULL_MONTH_NET_MARGIN = 0.05;

/** H4 unit-test floor: every usage rate is at least this multiple of its cost. */
export const MIN_USAGE_RATE_MARKUP = 1.15;

/** EUR → USD rate used for live prices, with a safety buffer (H4). */
export const EUR_TO_USD_BUFFERED = 1.19;

export interface ServerTypeCost {
	hourlyCents: number;
	monthlyCents: number;
}

export interface CostAssumptions {
	/** ISO date the prices were read. */
	asOf: string;
	/** Floating IPv4, per month (the Static IP add-on's cost). */
	floatingIpv4MonthlyCents: number;
	/** Primary IPv4 of a VM, per month (billed hourly while the VM exists). */
	primaryIpv4MonthlyCents: number;
	/** Per Hetzner server type name (`cx23`, …). */
	serverTypes: Record<string, ServerTypeCost>;
	source: "snapshot" | "live";
	/** Volume storage per GB-month. */
	volumeGbMonthlyCents: number;
}

/**
 * Snapshot of Hetzner prices on 2026-10-24 in USD excluding VAT (backlog
 * section 2; the Volume price is unconfirmed). Re-check with the script
 * before creating Polar prices; the most expensive launch location wins.
 */
export const COST_ASSUMPTIONS: CostAssumptions = {
	asOf: "2026-10-24",
	floatingIpv4MonthlyCents: 307,
	primaryIpv4MonthlyCents: 60,
	serverTypes: {
		ccx23: { hourlyCents: 20, monthlyCents: 12_500 },
		ccx33: { hourlyCents: 34.4, monthlyCents: 21_500 },
		cx23: { hourlyCents: 1.08, monthlyCents: 658 },
		cx33: { hourlyCents: 1.63, monthlyCents: 1040 },
		cx43: { hourlyCents: 2.96, monthlyCents: 1887 },
		cx53: { hourlyCents: 5.32, monthlyCents: 3619 },
	},
	source: "snapshot",
	volumeGbMonthlyCents: 6.6,
};

export interface PlanCosts {
	/** A hibernated hour: the Volume only. */
	hibernatedHourlyCents: number;
	/** A month at the duty cycle (server and primary IP while running, Volume always). */
	monthlyCents: number;
	/** A running hour: server type + primary IPv4 + Volume. */
	runningHourlyCents: number;
}

export interface MarginPair {
	gross: number;
	net: number;
}

export interface PlanMargin {
	costs: PlanCosts;
	/** Fraction of the month the server runs (1 = always on). */
	dutyCycle: number;
	hibernatedHourlyGross: number;
	planId: PlanId;
	runningHourlyGross: number;
	sellable: boolean;
	/** Monthly subscription price against the month's cost. */
	subscription: MarginPair;
	/** Usage billing for the month (with the usage minimum) against its cost. */
	usage: MarginPair;
}

/** (price − cost) / price; −Infinity for a non-positive price. */
export function grossMargin(priceCents: number, costCents: number): number {
	return priceCents > 0
		? (priceCents - costCents) / priceCents
		: Number.NEGATIVE_INFINITY;
}

/** Margin after Polar's fee on one invoice of `priceCents`. */
export function netMargin(priceCents: number, costCents: number): number {
	const net = priceCents * (1 - POLAR_FEE.pct) - POLAR_FEE.fixedCents;
	return net > 0 ? (net - costCents) / net : Number.NEGATIVE_INFINITY;
}

function serverTypeCost(
	plan: Plan,
	assumptions: CostAssumptions
): ServerTypeCost {
	const cost = assumptions.serverTypes[plan.hetznerServerType];
	if (!cost) {
		throw new Error(
			`No cost for server type ${plan.hetznerServerType} (plan ${plan.id})`
		);
	}
	return cost;
}

/** Hetzner costs of a plan at a duty cycle (0–1). */
export function planCosts(
	plan: Plan,
	assumptions: CostAssumptions,
	dutyCycle = 1
): PlanCosts {
	const duty = Math.min(1, Math.max(0, dutyCycle));
	const server = serverTypeCost(plan, assumptions);
	const volumeMonthly = plan.volumeGb * assumptions.volumeGbMonthlyCents;
	const volumeHourly = volumeMonthly / HOURS_PER_MONTH;
	const ipHourly = assumptions.primaryIpv4MonthlyCents / HOURS_PER_MONTH;
	const serverMonth = Math.min(
		server.hourlyCents * HOURS_PER_MONTH * duty,
		server.monthlyCents
	);
	return {
		hibernatedHourlyCents: volumeHourly,
		monthlyCents:
			serverMonth + assumptions.primaryIpv4MonthlyCents * duty + volumeMonthly,
		runningHourlyCents: server.hourlyCents + ipHourly + volumeHourly,
	};
}

/** Margins of a plan's prices (H4 `planMargin(plan, assumptions, { dutyCycle })`). */
export function planMargin(
	plan: Plan,
	assumptions: CostAssumptions = COST_ASSUMPTIONS,
	options: { dutyCycle?: number } = {}
): PlanMargin {
	const dutyCycle = Math.min(1, Math.max(0, options.dutyCycle ?? 1));
	const costs = planCosts(plan, assumptions, dutyCycle);
	const usageRevenue = Math.max(
		USAGE_MINIMUM_MONTHLY_CENTS,
		plan.priceHourlyCents * HOURS_PER_MONTH * dutyCycle +
			plan.priceHibernatedHourlyCents * HOURS_PER_MONTH * (1 - dutyCycle)
	);
	return {
		costs,
		dutyCycle,
		hibernatedHourlyGross: grossMargin(
			plan.priceHibernatedHourlyCents,
			costs.hibernatedHourlyCents
		),
		planId: plan.id,
		runningHourlyGross: grossMargin(
			plan.priceHourlyCents,
			costs.runningHourlyCents
		),
		sellable: plan.sellable,
		subscription: {
			gross: grossMargin(plan.priceMonthlyCents, costs.monthlyCents),
			net: netMargin(plan.priceMonthlyCents, costs.monthlyCents),
		},
		usage: {
			gross: grossMargin(usageRevenue, costs.monthlyCents),
			net: netMargin(usageRevenue, costs.monthlyCents),
		},
	};
}

export interface StaticIpMargin {
	hourlyGross: number;
	monthly: MarginPair;
}

/** Margins of the Static IP add-on (B2) against the Floating IPv4 price. */
export function staticIpMargin(
	assumptions: CostAssumptions = COST_ASSUMPTIONS
): StaticIpMargin {
	const monthlyCost = assumptions.floatingIpv4MonthlyCents;
	return {
		hourlyGross: grossMargin(
			STATIC_IP_ADDON.priceHourlyCents,
			monthlyCost / HOURS_PER_MONTH
		),
		monthly: {
			gross: grossMargin(STATIC_IP_ADDON.priceMonthlyCents, monthlyCost),
			net: netMargin(STATIC_IP_ADDON.priceMonthlyCents, monthlyCost),
		},
	};
}

export interface MarginViolation {
	margin: number;
	metric:
		| "subscription_gross"
		| "running_hourly_gross"
		| "hibernated_hourly_gross"
		| "static_ip_monthly_gross"
		| "static_ip_hourly_gross";
	minimum: number;
	/** A plan id, or `STATIC_IP_ADDON.id`. */
	subject: PlanId | typeof STATIC_IP_ADDON.id;
}

/**
 * Every sellable price whose gross margin is below `minimum` (default
 * {@link MIN_SELLABLE_MARGIN}): each sellable plan's monthly price
 * (running all month), running and hibernated hourly rates, and both
 * Static IP add-on prices. Empty = the lineup passes.
 */
export function marginViolations(
	assumptions: CostAssumptions = COST_ASSUMPTIONS,
	minimum: number = MIN_SELLABLE_MARGIN,
	plans: readonly Plan[] = PLAN_LIST
): MarginViolation[] {
	const violations: MarginViolation[] = [];
	const check = (
		subject: MarginViolation["subject"],
		metric: MarginViolation["metric"],
		margin: number
	) => {
		if (!(margin >= minimum)) {
			violations.push({ margin, metric, minimum, subject });
		}
	};
	for (const plan of plans) {
		if (!plan.sellable) {
			continue;
		}
		const margin = planMargin(plan, assumptions);
		check(plan.id, "subscription_gross", margin.subscription.gross);
		check(plan.id, "running_hourly_gross", margin.runningHourlyGross);
		check(plan.id, "hibernated_hourly_gross", margin.hibernatedHourlyGross);
	}
	const ip = staticIpMargin(assumptions);
	check(STATIC_IP_ADDON.id, "static_ip_monthly_gross", ip.monthly.gross);
	check(STATIC_IP_ADDON.id, "static_ip_hourly_gross", ip.hourlyGross);
	return violations;
}

function percent(value: number): string {
	return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "n/a";
}

function dollars(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Human-readable table (one line per plan plus the add-on) for the
 * unit-economics script: cost vs price and margins at 100% and 50% duty.
 */
export function marginReport(
	assumptions: CostAssumptions = COST_ASSUMPTIONS,
	plans: readonly Plan[] = PLAN_LIST
): string {
	const lines = [
		`Unit economics (${assumptions.source} prices, ${assumptions.asOf}; minimum gross margin ${percent(MIN_SELLABLE_MARGIN)})`,
		"plan      sellable  price/mo  cost/mo   gross    net      run/h gross  hib/h gross  net@50%",
	];
	for (const plan of plans) {
		const full = planMargin(plan, assumptions);
		const half = planMargin(plan, assumptions, { dutyCycle: 0.5 });
		lines.push(
			[
				plan.id.padEnd(9),
				(plan.sellable ? "yes" : "no").padEnd(9),
				dollars(plan.priceMonthlyCents).padEnd(9),
				dollars(full.costs.monthlyCents).padEnd(9),
				percent(full.subscription.gross).padEnd(8),
				percent(full.subscription.net).padEnd(8),
				percent(full.runningHourlyGross).padEnd(12),
				percent(full.hibernatedHourlyGross).padEnd(12),
				percent(half.subscription.net),
			].join(" ")
		);
	}
	const ip = staticIpMargin(assumptions);
	lines.push(
		[
			STATIC_IP_ADDON.id.padEnd(9),
			"yes".padEnd(9),
			dollars(STATIC_IP_ADDON.priceMonthlyCents).padEnd(9),
			dollars(assumptions.floatingIpv4MonthlyCents).padEnd(9),
			percent(ip.monthly.gross).padEnd(8),
			percent(ip.monthly.net).padEnd(8),
			percent(ip.hourlyGross),
		].join(" ")
	);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Hetzner GET /v1/pricing
// ---------------------------------------------------------------------------

/** Hetzner returns prices as decimal strings, e.g. "0.0059663865546218". */
const HetznerPriceSchema = z.looseObject({
	gross: z.string(),
	net: z.string(),
});

const HetznerLocationPriceSchema = z.looseObject({
	location: z.string(),
	price_hourly: HetznerPriceSchema.optional(),
	price_monthly: HetznerPriceSchema,
});

/** The subset of `GET /v1/pricing` the cost model reads (unknown fields pass). */
export const HetznerPricingResponseSchema = z.looseObject({
	pricing: z.looseObject({
		currency: z.string(),
		floating_ips: z
			.array(
				z.looseObject({
					prices: z.array(HetznerLocationPriceSchema),
					type: z.string(),
				})
			)
			.default([]),
		primary_ips: z
			.array(
				z.looseObject({
					prices: z.array(HetznerLocationPriceSchema),
					type: z.string(),
				})
			)
			.default([]),
		server_types: z.array(
			z.looseObject({
				name: z.string(),
				prices: z.array(HetznerLocationPriceSchema),
			})
		),
		volume: z.looseObject({ price_per_gb_month: HetznerPriceSchema }),
	}),
});
export type HetznerPricingResponse = z.infer<
	typeof HetznerPricingResponseSchema
>;

function toUsdCents(value: string, rate: number): number {
	const amount = Number(value);
	if (!Number.isFinite(amount) || amount < 0) {
		throw new Error(`Invalid Hetzner price "${value}"`);
	}
	return amount * rate * 100;
}

function maxPrice(
	prices: readonly z.infer<typeof HetznerLocationPriceSchema>[],
	locations: readonly string[],
	pick: (price: z.infer<typeof HetznerLocationPriceSchema>) => string | null,
	rate: number
): number | null {
	let best: number | null = null;
	for (const price of prices) {
		if (!locations.includes(price.location)) {
			continue;
		}
		const raw = pick(price);
		if (raw === null) {
			continue;
		}
		const cents = toUsdCents(raw, rate);
		best = best === null ? cents : Math.max(best, cents);
	}
	return best;
}

/**
 * Convert a live pricing response into {@link CostAssumptions}: net
 * (excl. VAT) prices, the most expensive of `locations` (default: the EU
 * launch locations), converted with `eurToUsd` when the currency is EUR
 * ({@link EUR_TO_USD_BUFFERED} by default; USD prices are taken as is).
 * Throws when a server type used by a plan has no price there.
 */
export function costAssumptionsFromPricing(
	response: HetznerPricingResponse,
	options: {
		asOf: string;
		eurToUsd?: number;
		locations?: readonly LocationId[];
		plans?: readonly Plan[];
	}
): CostAssumptions {
	const { pricing } = response;
	const currency = pricing.currency.toUpperCase();
	const rate =
		currency === "USD" ? 1 : (options.eurToUsd ?? EUR_TO_USD_BUFFERED);
	const locations: readonly string[] = options.locations ?? EU_LOCATIONS;
	const plans = options.plans ?? PLAN_LIST;
	const serverTypes: Record<string, ServerTypeCost> = {};
	for (const plan of plans) {
		const type = pricing.server_types.find(
			(candidate) => candidate.name === plan.hetznerServerType
		);
		const planLocations = locations.filter((location) =>
			plan.locations.includes(location as LocationId)
		);
		const where = planLocations.length > 0 ? planLocations : plan.locations;
		const hourly = type
			? maxPrice(
					type.prices,
					where,
					(price) => price.price_hourly?.net ?? null,
					rate
				)
			: null;
		const monthly = type
			? maxPrice(type.prices, where, (price) => price.price_monthly.net, rate)
			: null;
		if (hourly === null || monthly === null) {
			throw new Error(
				`Hetzner pricing has no ${plan.hetznerServerType} price in ${where.join(", ")}`
			);
		}
		serverTypes[plan.hetznerServerType] = {
			hourlyCents: hourly,
			monthlyCents: monthly,
		};
	}
	const ipv4 = (list: typeof pricing.floating_ips) =>
		maxPrice(
			list.find((entry) => entry.type === "ipv4")?.prices ?? [],
			locations,
			(price) => price.price_monthly.net,
			rate
		);
	const floating = ipv4(pricing.floating_ips);
	const primary = ipv4(pricing.primary_ips);
	if (floating === null || primary === null) {
		throw new Error("Hetzner pricing has no IPv4 price for the locations");
	}
	return {
		asOf: options.asOf,
		floatingIpv4MonthlyCents: floating,
		primaryIpv4MonthlyCents: primary,
		serverTypes,
		source: "live",
		volumeGbMonthlyCents: toUsdCents(
			pricing.volume.price_per_gb_month.net,
			rate
		),
	};
}
