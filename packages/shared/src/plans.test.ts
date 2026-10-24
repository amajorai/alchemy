import { describe, expect, test } from "bun:test";

import {
	EU_LOCATIONS,
	LOCATION_LIST,
	PLAN_LIST,
	PLANS,
	planAvailableIn,
} from "./plans";

describe("plan locations", () => {
	test("cost-optimized CX plans are only offered in EU locations", () => {
		for (const plan of PLAN_LIST) {
			if (!plan.hetznerServerType.startsWith("cx")) {
				continue;
			}
			expect(plan.locations.length).toBeGreaterThan(0);
			for (const location of plan.locations) {
				expect(EU_LOCATIONS as readonly string[]).toContain(location);
			}
		}
	});

	test("every location has at least one plan", () => {
		for (const location of LOCATION_LIST) {
			expect(PLAN_LIST.some((plan) => planAvailableIn(plan, location.id))).toBe(
				true
			);
		}
	});

	test("planAvailableIn", () => {
		expect(planAvailableIn(PLANS.spark, "fsn1")).toBe(true);
		expect(planAvailableIn(PLANS.spark, "ash")).toBe(false);
		expect(planAvailableIn(PLANS.inferno, "sin")).toBe(true);
	});
});
