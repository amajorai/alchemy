/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { ApiRequestError } from "../api";
import { newKeyDialogMayClose } from "../api-keys-view";
import { syncFiltersFromUrl } from "../dashboard";
import { proxyHeaders, visitorIp } from "../public-status-proxy";
import {
	hasQuietHoursSchedules,
	missingQuietHoursSchedules,
	quietHoursSchedules,
} from "./metrics";
import { subdomainReleaseNotice } from "./network";
import { trialUpgradeCheckoutUrl } from "./plan-change";

const CHECKOUT_URL = "https://polar.sh/checkout/abc";
const PAYMENT_REQUIRED = 402;

describe("trial upgrade checkout", () => {
	test("402 checkout_required with a checkout URL returns the URL", () => {
		const error = new ApiRequestError(
			PAYMENT_REQUIRED,
			"checkout_required",
			"Complete the checkout to upgrade from the free trial",
			{ checkoutUrl: CHECKOUT_URL }
		);
		expect(trialUpgradeCheckoutUrl(error)).toBe(CHECKOUT_URL);
	});

	test("other codes and non-API errors return null", () => {
		const other = new ApiRequestError(409, "conflict", "Busy", {
			checkoutUrl: CHECKOUT_URL,
		});
		expect(trialUpgradeCheckoutUrl(other)).toBeNull();
		expect(trialUpgradeCheckoutUrl(new Error("boom"))).toBeNull();
		expect(trialUpgradeCheckoutUrl(null)).toBeNull();
	});

	test("missing or non-string details return null", () => {
		for (const details of [
			undefined,
			null,
			"text",
			{},
			{ checkoutUrl: 42 },
			{ checkoutUrl: "" },
		]) {
			const error = new ApiRequestError(
				PAYMENT_REQUIRED,
				"checkout_required",
				"Checkout",
				details
			);
			expect(trialUpgradeCheckoutUrl(error)).toBeNull();
		}
	});
});

describe("public status visitor forwarding", () => {
	const reader = (values: Record<string, string>) => ({
		get: (name: string) => values[name] ?? null,
	});

	test("takes the last X-Forwarded-For entry, then X-Real-IP", () => {
		expect(
			visitorIp(reader({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }))
		).toBe("203.0.113.7");
		expect(visitorIp(reader({ "x-real-ip": "2001:db8::1" }))).toBe(
			"2001:db8::1"
		);
		expect(
			visitorIp(
				reader({ "x-forwarded-for": "not-an-ip", "x-real-ip": "198.51.100.2" })
			)
		).toBe("198.51.100.2");
		expect(visitorIp(reader({}))).toBeNull();
	});

	test("sends headers only with both a secret and an IP", () => {
		expect(proxyHeaders(undefined, "203.0.113.7")).toEqual({});
		expect(proxyHeaders("", "203.0.113.7")).toEqual({});
		expect(proxyHeaders("s3cret-value-long", null)).toEqual({});
		expect(proxyHeaders("s3cret-value-long", "203.0.113.7")).toEqual({
			"x-alchemy-client-ip": "203.0.113.7",
			"x-alchemy-proxy-secret": "s3cret-value-long",
		});
	});
});

describe("new API key dialog", () => {
	test("ignores accidental dismissal, allows explicit closes", () => {
		expect(newKeyDialogMayClose("escape-key")).toBe(false);
		expect(newKeyDialogMayClose("outside-press")).toBe(false);
		expect(newKeyDialogMayClose("focus-out")).toBe(false);
		expect(newKeyDialogMayClose("close-press")).toBe(true);
	});
});

describe("dashboard URL sync", () => {
	test("keeps state when the URL matches, adopts the URL otherwise", () => {
		const typing = { q: "foo ", status: "all" as const };
		expect(syncFiltersFromUrl(typing, { q: "foo", status: "all" })).toBe(
			typing
		);
		const sleeping = { q: "", status: "sleeping" as const };
		const bare = { q: "", status: "all" as const };
		expect(syncFiltersFromUrl(sleeping, bare)).toBe(bare);
	});
});

describe("quiet-hours schedules", () => {
	const window = {
		endHour: 9,
		hours: 7,
		startHour: 2,
		timezone: "Europe/Berlin",
	};
	const [hibernate, wake] = quietHoursSchedules(window);

	test("a half-created pair stays visible and only the rest is created", () => {
		const partial = [{ name: hibernate.name }];
		expect(hasQuietHoursSchedules(partial)).toBe(false);
		expect(missingQuietHoursSchedules(window, partial)).toEqual([wake]);
		expect(missingQuietHoursSchedules(window, undefined)).toEqual([
			hibernate,
			wake,
		]);
		expect(
			missingQuietHoursSchedules(window, [
				{ name: hibernate.name },
				{ name: wake.name },
			])
		).toEqual([]);
	});
});

describe("subdomain release notice", () => {
	test("mentions the status page only when it is enabled", () => {
		expect(subdomainReleaseNotice("castle", false)).not.toContain("/s/");
		expect(subdomainReleaseNotice("castle", true)).toContain("/s/castle");
	});
});
