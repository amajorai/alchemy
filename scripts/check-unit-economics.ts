/**
 * Unit-economics gate (v5 H4, user decision: every price re-checkable).
 * Reads Hetzner's live prices (`GET /v1/pricing`, a read-only token is
 * enough), converts them with `costAssumptionsFromPricing` (net prices, the
 * most expensive EU launch location, EUR → USD with the 1.19 buffer) and
 * prints cost vs price and the margin of every plan and the Static IP
 * add-on, plus the per-minute Polar meter prices.
 *
 *   HCLOUD_TOKEN=… bun scripts/check-unit-economics.ts
 *   bun scripts/check-unit-economics.ts --snapshot        # offline, COST_ASSUMPTIONS
 *   bun scripts/check-unit-economics.ts --json            # machine-readable
 *   … --eur-to-usd 1.12 --min-margin 0.15
 *
 * Exits 1 when any SELLABLE price (monthly, running/h, hibernated/h, both
 * add-on prices) has a gross margin, (price − cost) / price, below
 * `MIN_SELLABLE_MARGIN` (10%) or `--min-margin`; 2 on a usage or API
 * error. Non-sellable (retired) plans are reported but never fail it.
 */

import type { FetchLike } from "../packages/infra/src/hetzner-api";
import { hetznerGet } from "../packages/infra/src/hetzner-api";
import {
	COST_ASSUMPTIONS,
	type CostAssumptions,
	costAssumptionsFromPricing,
	EUR_TO_USD_BUFFERED,
	HetznerPricingResponseSchema,
	type MarginViolation,
	MIN_SELLABLE_MARGIN,
	marginReport,
	marginViolations,
} from "../packages/shared/src/economics";
import {
	PLAN_LIST,
	pricePerMinuteCents,
	STATIC_IP_ADDON,
	USAGE_MINIMUM_EVENT_NAME,
} from "../packages/shared/src/plans";

export interface UnitEconomicsArgs {
	eurToUsd: number;
	json: boolean;
	minMargin: number;
	snapshot: boolean;
}

const USAGE =
	"Usage: bun scripts/check-unit-economics.ts [--snapshot] [--json] [--eur-to-usd <rate>] [--min-margin <fraction>]";

const readNumber = (flag: string, value: string | undefined): number => {
	const number = Number(value);
	if (value === undefined || !Number.isFinite(number) || number <= 0) {
		throw new Error(`${flag} needs a positive number\n${USAGE}`);
	}
	return number;
};

export function parseUnitEconomicsArgs(argv: string[]): UnitEconomicsArgs {
	const args: UnitEconomicsArgs = {
		eurToUsd: EUR_TO_USD_BUFFERED,
		json: false,
		minMargin: MIN_SELLABLE_MARGIN,
		snapshot: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--snapshot") {
			args.snapshot = true;
		} else if (flag === "--json") {
			args.json = true;
		} else if (flag === "--eur-to-usd") {
			i += 1;
			args.eurToUsd = readNumber(flag, argv[i]);
		} else if (flag === "--min-margin") {
			i += 1;
			args.minMargin = readNumber(flag, argv[i]);
			if (args.minMargin >= 1) {
				throw new Error(`--min-margin is a fraction (0.10 = 10%)\n${USAGE}`);
			}
		} else {
			throw new Error(`Unknown argument "${flag}"\n${USAGE}`);
		}
	}
	return args;
}

/** Live cost assumptions from `GET /v1/pricing`. */
export async function fetchLiveCostAssumptions(options: {
	eurToUsd: number;
	fetch?: FetchLike;
	now?: Date;
	token: string;
}): Promise<CostAssumptions> {
	const body = await hetznerGet("/pricing", {
		fetch: options.fetch,
		token: options.token,
	});
	const parsed = HetznerPricingResponseSchema.safeParse(body);
	if (!parsed.success) {
		throw new Error(
			`Unexpected Hetzner /v1/pricing response: ${parsed.error.issues
				.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
				.join("; ")}`
		);
	}
	return costAssumptionsFromPricing(parsed.data, {
		asOf: (options.now ?? new Date()).toISOString().slice(0, 10),
		eurToUsd: options.eurToUsd,
	});
}

const percent = (value: number): string =>
	Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "n/a";

/** One line per violation, e.g. `spark running_hourly_gross 8.2% < 10.0%`. */
export const formatViolations = (violations: MarginViolation[]): string[] =>
	violations.map(
		(violation) =>
			`${violation.subject} ${violation.metric} ${percent(violation.margin)} < ${percent(violation.minimum)}`
	);

/** Per-minute meter prices for Polar (cents/60), so its meters match plans.ts. */
export const meterPriceLines = (): string[] => [
	"Polar meter prices (cents per minute):",
	...PLAN_LIST.filter((plan) => plan.sellable).map(
		(plan) =>
			`  ${plan.id.padEnd(9)} running ${pricePerMinuteCents(plan.priceHourlyCents).toFixed(5)}  hibernated ${pricePerMinuteCents(plan.priceHibernatedHourlyCents).toFixed(5)}`
	),
	`  ${STATIC_IP_ADDON.id.padEnd(9)} exists  ${pricePerMinuteCents(STATIC_IP_ADDON.priceHourlyCents).toFixed(5)}`,
	`  minimum   ${USAGE_MINIMUM_EVENT_NAME} sum(metadata.cents) at 1.00000 per unit`,
];

export interface UnitEconomicsResult {
	assumptions: CostAssumptions;
	exitCode: number;
	output: string;
	violations: MarginViolation[];
}

/** The whole check, with injectable env/fetch (tests). */
export async function runUnitEconomics(options: {
	argv: string[];
	env: Record<string, string | undefined>;
	fetch?: FetchLike;
	now?: Date;
}): Promise<UnitEconomicsResult> {
	const args = parseUnitEconomicsArgs(options.argv);
	let assumptions: CostAssumptions;
	if (args.snapshot) {
		assumptions = COST_ASSUMPTIONS;
	} else {
		const token = options.env.HCLOUD_TOKEN?.trim();
		if (!token) {
			throw new Error(
				"HCLOUD_TOKEN is required (a read-only token is enough); use --snapshot to check the committed COST_ASSUMPTIONS offline"
			);
		}
		assumptions = await fetchLiveCostAssumptions({
			eurToUsd: args.eurToUsd,
			fetch: options.fetch,
			now: options.now,
			token,
		});
	}
	const violations = marginViolations(assumptions, args.minMargin);
	const exitCode = violations.length > 0 ? 1 : 0;
	const output = args.json
		? JSON.stringify(
				{
					assumptions,
					minMargin: args.minMargin,
					ok: exitCode === 0,
					violations,
				},
				null,
				2
			)
		: [
				marginReport(assumptions),
				"",
				...meterPriceLines(),
				"",
				violations.length > 0
					? [
							`FAIL: ${violations.length} sellable price(s) below the ${percent(args.minMargin)} gross margin:`,
							...formatViolations(violations).map((line) => `  ${line}`),
						].join("\n")
					: `OK: every sellable price has at least ${percent(args.minMargin)} gross margin.`,
			].join("\n");
	return { assumptions, exitCode, output, violations };
}

if (import.meta.main) {
	try {
		const result = await runUnitEconomics({
			argv: process.argv.slice(2),
			env: process.env,
		});
		console.log(result.output);
		process.exit(result.exitCode);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
}
