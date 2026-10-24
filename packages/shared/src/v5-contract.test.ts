import { describe, expect, test } from "bun:test";

import {
	ACCOUNT_DELETION_GRACE_DAYS,
	AccountDeletionStatusDtoSchema,
	accountPurgeAt,
	deletionConfirmationMatches,
	RequestAccountDeletionInputSchema,
} from "./account-deletion";
import {
	AccountDtoSchema,
	AccountExportDtoSchema,
	CatalogFeaturesSchema,
	CLIENT_CAPABILITIES_HEADER,
	CreateServerInputSchema,
	dtoForClient,
	formatClientCapabilities,
	type GameServerDto,
	GameServerDtoSchema,
	GameServerStackEnvSchema,
	hasStaticIp,
	parseClientCapabilities,
	UpdateServerInputSchema,
} from "./api";
import {
	CAPACITY_REFUSE_RATIO,
	CapacityGaugeDtoSchema,
	capacityBlockingResource,
	capacityGaugeEntry,
	capacityLevel,
	capacityNeededForServer,
	HETZNER_LIMIT_ENV,
	HetznerServerTypesResponseSchema,
	isPlanInStock,
	JoinWaitlistInputSchema,
	PlanAvailabilityResponseSchema,
	planAvailabilityFromServerTypes,
} from "./availability";
import {
	COST_ASSUMPTIONS,
	costAssumptionsFromPricing,
	HetznerPricingResponseSchema,
	MIN_FULL_MONTH_NET_MARGIN,
	MIN_SELLABLE_MARGIN,
	MIN_USAGE_RATE_MARKUP,
	marginReport,
	marginViolations,
	planCosts,
	planMargin,
	staticIpMargin,
} from "./economics";
import {
	eulaEnvAllowed,
	GAME_LIST,
	GAMES,
	gameRequiresEula,
	MINECRAFT_EULA,
	missingPublicPlayVariables,
	resolveGameEnv,
} from "./games";
import {
	consentStatus,
	LEGAL_DOCUMENT_LIST,
	LEGAL_TEMPLATE_BANNER,
	LEGAL_VERSION,
	LegalVersionSchema,
	legalConfigFromEnv,
	missingLegalPlaceholders,
	needsConsent,
	renderLegalTemplate,
	SignUpConsentSchema,
	showLegalTemplateBanner,
} from "./legal";
import { NOTIFICATION_EVENT_INFO, NOTIFICATION_EVENTS } from "./notifications";
import { API_ROUTES, buildOpenApiDocument, V5_ROUTES } from "./openapi";
import {
	billedRunningMinutes,
	COMING_SOON_LOCATIONS,
	idleHibernateAtMinutes,
	isLocationOpen,
	isPlanSellable,
	LAUNCH_LOCATIONS,
	LAUNCH_WAKER_NETWORK_ZONES,
	LEGACY_PLAN_IDS,
	LegacyPlanIdSchema,
	LOCATION_LIST,
	legacyPlanId,
	networkZoneOf,
	PLAN_LIST,
	PLANS,
	PlanIdSchema,
	PlanSchema,
	planSellableIn,
	pricePerMinuteCents,
	SELLABLE_PLAN_LIST,
	STATIC_IP_ADDON,
	serverLimits,
	subscriptionMonthlyCents,
	TRIAL,
	USAGE_MINIMUM_MONTHLY_CENTS,
	usageRateCents,
	validatePlanChange,
	volumeFloorGb,
} from "./plans";

const java = GAMES["minecraft-java"];

function serverDto(overrides: Partial<GameServerDto> = {}): GameServerDto {
	return GameServerDtoSchema.parse({
		agentConnected: false,
		autoHibernate: { enabled: true, idleMinutes: 15 },
		billing: {
			currentPeriodEnd: null,
			mode: "subscription",
			subscriptionId: null,
		},
		connectAddress: null,
		createdAt: "2026-10-24T00:00:00.000Z",
		gameId: "minecraft-java",
		hostname: null,
		id: "srv_1",
		ipv4: null,
		ipv6: null,
		lastSeenAt: null,
		location: "nbg1",
		name: "SMP",
		planId: "spark",
		powerState: null,
		slug: "mc-abc123",
		status: "active",
		statusMessage: null,
		updatedAt: "2026-10-24T00:00:00.000Z",
		variables: {},
		...overrides,
	});
}

describe("v5 plans (B1)", () => {
	test("pricing table is applied exactly", () => {
		const table = PLAN_LIST.map((plan) => [
			plan.id,
			plan.hetznerServerType,
			plan.volumeGb,
			plan.priceMonthlyCents,
			plan.priceHourlyCents,
			plan.priceHibernatedHourlyCents,
			plan.sellable,
		]);
		expect(table).toEqual([
			["spark", "cx23", 15, 999, 1.9, 0.3, true],
			["ember", "cx33", 30, 1799, 2.9, 0.4, true],
			["blaze", "cx43", 80, 3299, 5.5, 1.1, true],
			["colossus", "cx53", 160, 6499, 10, 2.2, true],
			["inferno", "ccx23", 100, 14_999, 25, 1.1, false],
			["titan", "ccx33", 200, 24_999, 41, 2.6, false],
		]);
		expect(PLANS.colossus).toMatchObject({ memoryMb: 32_768, vcpu: 16 });
		expect(PLANS.inferno.recommendedFor).toEqual(["minecraft-java"]);
	});

	test("sellable list, successors and the cheapest-first order", () => {
		expect(SELLABLE_PLAN_LIST.map((plan) => plan.id)).toEqual([
			"spark",
			"ember",
			"blaze",
			"colossus",
		]);
		expect(PLANS.inferno.successorPlanId).toBe("blaze");
		expect(PLANS.titan.successorPlanId).toBe("colossus");
		for (const plan of PLAN_LIST) {
			if (plan.successorPlanId) {
				expect(PLANS[plan.successorPlanId].sellable).toBe(true);
			}
		}
		expect(isPlanSellable("titan")).toBe(false);
		expect(isPlanSellable("colossus")).toBe(true);
		expect(isPlanSellable("nope")).toBe(false);
		for (const game of GAME_LIST) {
			expect(PLANS[game.recommendedPlan].sellable).toBe(true);
		}
	});

	test("sellable defaults to true for plans from older APIs", () => {
		const { sellable: _sellable, ...old } = PLANS.spark;
		expect(PlanSchema.parse(old).sellable).toBe(true);
	});

	test("plan ids: legacy ids keep their order, colossus is gated for old clients", () => {
		expect(PlanIdSchema.options.slice(0, LEGACY_PLAN_IDS.length)).toEqual([
			...LEGACY_PLAN_IDS,
		]);
		expect(PlanIdSchema.options).toContain("colossus");
		expect(LegacyPlanIdSchema.safeParse("colossus").success).toBe(false);
		for (const id of PlanIdSchema.options) {
			const legacy = legacyPlanId(id);
			expect(LegacyPlanIdSchema.safeParse(legacy).success).toBe(true);
			expect(PLANS[legacy].memoryMb).toBe(PLANS[id].memoryMb);
		}
	});

	test("launch is EU-only; other regions are coming soon", () => {
		expect([...LAUNCH_LOCATIONS]).toEqual(["fsn1", "nbg1", "hel1"]);
		for (const location of LOCATION_LIST) {
			expect(location.comingSoon).toBe(!isLocationOpen(location.id));
			const sellableHere = SELLABLE_PLAN_LIST.some((plan) =>
				planSellableIn(plan, location.id)
			);
			expect(sellableHere).toBe(!location.comingSoon);
		}
		expect([...COMING_SOON_LOCATIONS].sort()).toEqual(["ash", "hil", "sin"]);
		expect(planSellableIn(PLANS.titan, "fsn1")).toBe(false);
		expect(planSellableIn(PLANS.colossus, "hel1")).toBe(true);
		expect(planSellableIn(PLANS.colossus, "ash")).toBe(false);
	});

	test("one EU waker serves every launch location", () => {
		expect([...LAUNCH_WAKER_NETWORK_ZONES]).toEqual(["eu-central"]);
		for (const location of LAUNCH_LOCATIONS) {
			expect(networkZoneOf(location)).toBe("eu-central");
		}
		expect(networkZoneOf("sin")).toBe("ap-southeast");
	});

	test("plan changes: retired targets refused, moving away allowed", () => {
		const toTitan = validatePlanChange({
			current: PLANS.blaze,
			game: java,
			location: "fsn1",
			target: PLANS.titan,
		});
		expect(toTitan.ok ? null : toTitan.code).toBe("not_sellable");
		const successor = validatePlanChange({
			current: PLANS.titan,
			currentVolumeGb: 200,
			game: java,
			location: "fsn1",
			target: PLANS.colossus,
		});
		expect(successor).toEqual({
			keepsLargerVolume: true,
			ok: true,
			serverTypeChanges: true,
			volumeGrows: false,
		});
		const down = validatePlanChange({
			current: PLANS.inferno,
			currentVolumeGb: 100,
			game: java,
			location: "fsn1",
			target: PLANS.ember,
		});
		expect(down.ok ? null : down.code).toBe("volume_shrink");
		const usOnly = validatePlanChange({
			current: PLANS.inferno,
			game: java,
			location: "ash",
			target: PLANS.blaze,
		});
		expect(usOnly.ok ? null : usOnly.code).toBe("unavailable_in_location");
	});

	test("an existing Volume is never shrunk by the new, smaller plan sizes", () => {
		expect(
			volumeFloorGb({
				planId: "spark",
				storedVolumeGb: null,
				volumeExists: false,
			})
		).toBe(15);
		expect(
			volumeFloorGb({
				planId: "spark",
				storedVolumeGb: null,
				volumeExists: true,
			})
		).toBe(20);
		expect(
			volumeFloorGb({
				planId: "ember",
				storedVolumeGb: undefined,
				volumeExists: true,
			})
		).toBe(40);
		expect(
			volumeFloorGb({
				planId: "blaze",
				storedVolumeGb: 120,
				volumeExists: true,
			})
		).toBe(120);
		expect(
			volumeFloorGb({ planId: "blaze", storedVolumeGb: 40, volumeExists: true })
		).toBe(80);
		expect(
			volumeFloorGb({
				planId: "colossus",
				storedVolumeGb: null,
				volumeExists: true,
			})
		).toBe(160);
	});
});

describe("v5 static IP, trial and usage (B2, H3)", () => {
	test("static IP add-on", () => {
		expect(STATIC_IP_ADDON).toMatchObject({
			polarSlug: "static-ip",
			priceHourlyCents: 0.7,
			priceMonthlyCents: 499,
		});
		expect(subscriptionMonthlyCents(PLANS.spark, { staticIp: true })).toBe(
			1498
		);
		expect(subscriptionMonthlyCents(PLANS.spark, { staticIp: false })).toBe(
			999
		);
		expect(usageRateCents(PLANS.ember, "static_ip")).toBe(0.7);
		expect(usageRateCents(PLANS.ember, "running")).toBe(2.9);
		expect(usageRateCents(PLANS.ember, "hibernated")).toBe(0.4);
		expect(pricePerMinuteCents(6)).toBe(0.1);
	});

	test("trial values: 12 h, deleted after 7 days, no static IP or auto-wake", () => {
		expect(TRIAL).toMatchObject({
			autoWake: false,
			deletionWarningDays: 2,
			freeHours: 12,
			inactiveDeleteDays: 7,
			staticIp: false,
		});
		expect(serverLimits(PLANS.spark, true).staticIpAllowed).toBe(false);
		expect(serverLimits(PLANS.spark, false).staticIpAllowed).toBe(true);
	});

	test("usage minimum and whole-hour VM billing", () => {
		expect(USAGE_MINIMUM_MONTHLY_CENTS).toBe(300);
		expect(billedRunningMinutes(10)).toBe(60);
		expect(billedRunningMinutes(60)).toBe(60);
		expect(billedRunningMinutes(70)).toBe(120);
		expect(billedRunningMinutes(0)).toBe(0);
		expect(billedRunningMinutes(Number.NaN)).toBe(0);
		expect(idleHibernateAtMinutes(0)).toBe(55);
		expect(idleHibernateAtMinutes(10)).toBe(55);
		expect(idleHibernateAtMinutes(55)).toBe(55);
		expect(idleHibernateAtMinutes(56)).toBe(115);
	});

	test("DTO and inputs: staticIp is optional, absent means a pre-v5 Floating IP", () => {
		expect(hasStaticIp(serverDto())).toBe(true);
		expect(hasStaticIp(serverDto({ staticIp: false }))).toBe(false);
		expect(UpdateServerInputSchema.parse({ staticIp: true }).staticIp).toBe(
			true
		);
		const create = CreateServerInputSchema.parse({
			gameId: "tf2",
			location: "fsn1",
			name: "Pub",
			planId: "ember",
		});
		expect(create.staticIp).toBeUndefined();
	});
});

describe("v5 unit economics (H4)", () => {
	test("the snapshot lineup clears every margin gate", () => {
		expect(marginViolations(COST_ASSUMPTIONS)).toEqual([]);
		for (const plan of SELLABLE_PLAN_LIST) {
			const margin = planMargin(plan);
			const costs = planCosts(plan, COST_ASSUMPTIONS);
			expect(margin.subscription.net).toBeGreaterThanOrEqual(
				MIN_FULL_MONTH_NET_MARGIN
			);
			expect(margin.subscription.gross).toBeGreaterThanOrEqual(
				MIN_SELLABLE_MARGIN
			);
			expect(plan.priceHourlyCents).toBeGreaterThanOrEqual(
				costs.runningHourlyCents * MIN_USAGE_RATE_MARKUP
			);
			expect(plan.priceHibernatedHourlyCents).toBeGreaterThanOrEqual(
				costs.hibernatedHourlyCents * MIN_USAGE_RATE_MARKUP
			);
		}
		const ip = staticIpMargin();
		expect(ip.monthly.gross).toBeGreaterThan(MIN_SELLABLE_MARGIN);
		expect(ip.hourlyGross).toBeGreaterThan(MIN_SELLABLE_MARGIN);
	});

	test("half-duty margins are higher than full-month ones", () => {
		const full = planMargin(PLANS.spark);
		const half = planMargin(PLANS.spark, COST_ASSUMPTIONS, { dutyCycle: 0.5 });
		expect(half.subscription.net).toBeGreaterThan(full.subscription.net);
		expect(half.costs.monthlyCents).toBeLessThan(full.costs.monthlyCents);
	});

	test("a price below cost is reported, retired plans are not gated", () => {
		const cheap = { ...PLANS.spark, priceMonthlyCents: 700 };
		const violations = marginViolations(COST_ASSUMPTIONS, MIN_SELLABLE_MARGIN, [
			cheap,
			PLANS.titan,
		]);
		expect(violations.map((v) => [v.subject, v.metric])).toEqual([
			["spark", "subscription_gross"],
		]);
	});

	test("live pricing is converted (net, EUR→USD, most expensive location)", () => {
		const price = (location: string, hourly: string, monthly: string) => ({
			location,
			price_hourly: { gross: "0", net: hourly },
			price_monthly: { gross: "0", net: monthly },
		});
		const response = HetznerPricingResponseSchema.parse({
			pricing: {
				currency: "EUR",
				floating_ips: [{ prices: [price("fsn1", "0", "3.00")], type: "ipv4" }],
				primary_ips: [
					{ prices: [price("nbg1", "0.0008", "0.50")], type: "ipv4" },
				],
				server_types: PLAN_LIST.map((plan) => ({
					name: plan.hetznerServerType,
					prices: plan.locations.flatMap((location) => [
						price(location, "0.01", location === "hel1" ? "6.00" : "5.00"),
					]),
				})),
				vat_rate: "19.00",
				volume: { price_per_gb_month: { gross: "0", net: "0.05" } },
			},
		});
		const live = costAssumptionsFromPricing(response, {
			asOf: "2026-10-24",
			eurToUsd: 1.2,
		});
		expect(live.source).toBe("live");
		const rounded = Object.fromEntries(
			Object.entries(live.serverTypes).map(([name, cost]) => [
				name,
				[
					Math.round(cost.hourlyCents * 100) / 100,
					Math.round(cost.monthlyCents),
				],
			])
		);
		expect(rounded.cx23).toEqual([1.2, 720]);
		expect(live.floatingIpv4MonthlyCents).toBeCloseTo(360);
		expect(live.primaryIpv4MonthlyCents).toBeCloseTo(60);
		expect(live.volumeGbMonthlyCents).toBeCloseTo(6);
		expect(() =>
			costAssumptionsFromPricing(
				{
					...response,
					pricing: { ...response.pricing, server_types: [] },
				},
				{ asOf: "2026-10-24" }
			)
		).toThrow("no cx");
		const report = marginReport(live);
		for (const plan of PLAN_LIST) {
			expect(report).toContain(plan.id);
		}
		expect(report).toContain(STATIC_IP_ADDON.id);
	});
});

describe("v5 availability, waitlist and capacity (B3, B5, M5)", () => {
	const now = new Date("2026-10-24T12:00:00Z");

	test("stock is read from server_types locations[].available", () => {
		const response = HetznerServerTypesResponseSchema.parse({
			server_types: [
				{
					locations: [
						{ available: true, name: "fsn1" },
						{ available: true, name: "nbg1" },
						{ available: false, name: "hel1" },
					],
					name: "cx23",
				},
				{
					locations: [
						{
							available: true,
							deprecation: { unavailable_after: "2026-10-01T00:00:00Z" },
							name: "fsn1",
						},
						{ name: "nbg1" },
					],
					name: "cx33",
				},
				{
					deprecation: { unavailable_after: "2026-09-01T00:00:00Z" },
					locations: [{ available: true, name: "fsn1" }],
					name: "cx43",
				},
			],
		});
		const map = planAvailabilityFromServerTypes(response, now);
		expect(map.spark).toEqual(["fsn1", "nbg1"]);
		expect(map.ember).toEqual(["nbg1"]);
		expect(map.blaze).toEqual([]);
		expect(map.colossus).toEqual([]);
		const dto = PlanAvailabilityResponseSchema.parse({
			checkedAt: now.toISOString(),
			plans: { ...map, future: ["fsn1"] },
			source: "live",
		});
		expect(isPlanInStock(dto, "spark", "nbg1")).toBe(true);
		expect(isPlanInStock(dto, "spark", "hel1")).toBe(false);
		expect(isPlanInStock(dto, "unknown", "fsn1")).toBe(false);
	});

	test("waitlist input normalizes the email and rejects junk", () => {
		const input = JoinWaitlistInputSchema.parse({
			email: "  Player@Example.COM ",
			location: "ash",
			reason: "region_coming_soon",
		});
		expect(input.email).toBe("player@example.com");
		expect(
			JoinWaitlistInputSchema.safeParse({
				email: "nope",
				location: "ash",
				reason: "region_coming_soon",
			}).success
		).toBe(false);
	});

	test("capacity gauge: alert at 80%, refuse new creates at 90%", () => {
		expect(capacityLevel(79, 100)).toBe("ok");
		expect(capacityLevel(80, 100)).toBe("alert");
		expect(capacityLevel(90, 100)).toBe("refuse");
		expect(capacityLevel(5, null)).toBe("unknown");
		const gauge = CapacityGaugeDtoSchema.parse({
			checkedAt: now.toISOString(),
			refusingCreates: false,
			resources: [
				capacityGaugeEntry("servers", 88, 100),
				capacityGaugeEntry("floating_ips", 149, null),
				capacityGaugeEntry("volume_gb", 9000, 10_240),
			],
		});
		const needed = capacityNeededForServer({ staticIp: true, volumeGb: 15 });
		expect(capacityBlockingResource(gauge, needed)).toBeNull();
		const full = {
			resources: [capacityGaugeEntry("servers", 89, 100)],
		};
		expect(capacityBlockingResource(full, needed)).toBe("servers");
		expect(CAPACITY_REFUSE_RATIO).toBe(0.9);
		expect(Object.keys(HETZNER_LIMIT_ENV).sort()).toEqual(
			[
				"firewalls",
				"floating_ips",
				"primary_ips",
				"servers",
				"volume_gb",
				"volumes",
			].sort()
		);
	});
});

describe("v5 legal and consent (B6)", () => {
	test("templates keep unset placeholders visible", () => {
		const config = legalConfigFromEnv({
			LEGAL_COMPANY_NAME: " Acme GmbH ",
			LEGAL_CONTACT_EMAIL: "",
		});
		expect(
			renderLegalTemplate(
				"{{COMPANY_NAME}} / {{CONTACT_EMAIL}} / {{OTHER}}",
				config
			)
		).toBe("Acme GmbH / {{CONTACT_EMAIL}} / {{OTHER}}");
		expect(missingLegalPlaceholders(config)).toEqual([
			"JURISDICTION",
			"CONTACT_EMAIL",
			"EFFECTIVE_DATE",
		]);
	});

	test("banner outside production and while placeholders are unset", () => {
		const complete = {
			COMPANY_NAME: "Acme",
			CONTACT_EMAIL: "legal@acme.test",
			EFFECTIVE_DATE: "2026-11-01",
			JURISDICTION: "Germany",
		};
		expect(
			showLegalTemplateBanner({ config: complete, production: false })
		).toBe(true);
		expect(showLegalTemplateBanner({ config: {}, production: true })).toBe(
			true
		);
		expect(
			showLegalTemplateBanner({ config: complete, production: true })
		).toBe(false);
		expect(LEGAL_TEMPLATE_BANNER.toLowerCase()).toContain("counsel");
	});

	test("documents and versions", () => {
		expect(LEGAL_DOCUMENT_LIST.map((doc) => doc.path)).toEqual([
			"/legal/terms",
			"/legal/privacy",
			"/legal/acceptable-use",
			"/legal/refunds",
		]);
		expect(LegalVersionSchema.safeParse(LEGAL_VERSION).success).toBe(true);
		expect(LegalVersionSchema.safeParse("2026-10-24.2").success).toBe(true);
		expect(LegalVersionSchema.safeParse("v1").success).toBe(false);
	});

	test("sign-up consent is required and re-consent follows the version", () => {
		expect(
			SignUpConsentSchema.safeParse({
				acceptTerms: false,
				termsVersion: LEGAL_VERSION,
			}).success
		).toBe(false);
		expect(
			SignUpConsentSchema.safeParse({
				acceptTerms: true,
				termsVersion: LEGAL_VERSION,
			}).success
		).toBe(true);
		expect(needsConsent(LEGAL_VERSION)).toBe(false);
		expect(needsConsent("2020-01-01")).toBe(true);
		expect(needsConsent(null)).toBe(true);
		const at = new Date("2026-10-24T08:00:00Z");
		expect(
			consentStatus({ termsAcceptedAt: at, termsVersion: LEGAL_VERSION })
		).toEqual({
			currentVersion: LEGAL_VERSION,
			required: false,
			termsAcceptedAt: at.toISOString(),
			termsVersion: LEGAL_VERSION,
		});
		expect(
			consentStatus({ termsAcceptedAt: null, termsVersion: undefined }).required
		).toBe(true);
		// A version without an acceptance time is not an auditable consent.
		expect(
			consentStatus({ termsAcceptedAt: null, termsVersion: LEGAL_VERSION })
				.required
		).toBe(true);
	});
});

describe("v5 EULA and GSLT (B7, B10, H10)", () => {
	test("Minecraft games carry the EULA; EULA=TRUE only once accepted", () => {
		for (const game of GAME_LIST) {
			const minecraft = game.id.startsWith("minecraft");
			expect(gameRequiresEula(game)).toBe(minecraft);
			expect(game.env.EULA).toBeUndefined();
			expect(game.firstBootMinutes).toBeGreaterThan(0);
		}
		expect(MINECRAFT_EULA.url).toBe("https://aka.ms/MinecraftEULA");
		expect(
			resolveGameEnv(java, {}, { eulaAccepted: false, memoryMb: 2048 }).EULA
		).toBeUndefined();
		expect(
			resolveGameEnv(java, {}, { eulaAccepted: true, memoryMb: 2048 }).EULA
		).toBe("TRUE");
		// Pre-v5 callers (no flag) keep the old env.
		expect(resolveGameEnv(java, {}, { memoryMb: 2048 }).EULA).toBe("TRUE");
		expect(
			resolveGameEnv(GAMES.tf2, {}, { eulaAccepted: false, memoryMb: 2048 })
				.EULA
		).toBeUndefined();
	});

	test("eulaEnvAllowed: accepted, legacy, or a game without EULA", () => {
		expect(eulaEnvAllowed(java, { eulaAcceptedAt: null, legacy: false })).toBe(
			false
		);
		expect(eulaEnvAllowed(java, { eulaAcceptedAt: null, legacy: true })).toBe(
			true
		);
		expect(
			eulaEnvAllowed(java, { eulaAcceptedAt: new Date(), legacy: false })
		).toBe(true);
		expect(
			eulaEnvAllowed(GAMES.cs2, { eulaAcceptedAt: undefined, legacy: false })
		).toBe(true);
	});

	test("create input: acceptEula must be literally true", () => {
		const base = {
			gameId: "minecraft-java",
			location: "nbg1",
			name: "SMP",
			planId: "ember",
		};
		expect(CreateServerInputSchema.parse(base).acceptEula).toBeUndefined();
		expect(
			CreateServerInputSchema.parse({ ...base, acceptEula: true }).acceptEula
		).toBe(true);
		expect(
			CreateServerInputSchema.safeParse({ ...base, acceptEula: false }).success
		).toBe(false);
		const dto = serverDto({
			eula: {
				acceptedAt: null,
				acceptedBy: null,
				required: true,
				url: MINECRAFT_EULA.url,
			},
		});
		expect(dto.eula?.required).toBe(true);
	});

	test("CS2 warns without a GSLT", () => {
		expect(missingPublicPlayVariables(GAMES.cs2, {}).map((v) => v.key)).toEqual(
			["SRCDS_TOKEN"]
		);
		expect(
			missingPublicPlayVariables(GAMES.cs2, { SRCDS_TOKEN: "abc" })
		).toEqual([]);
		expect(missingPublicPlayVariables(GAMES.tf2, {})).toEqual([]);
	});
});

describe("v5 account deletion and export (H7)", () => {
	test("confirmation and grace period", () => {
		expect(deletionConfirmationMatches(" A@B.test ", "a@b.test")).toBe(true);
		expect(deletionConfirmationMatches("a@c.test", "a@b.test")).toBe(false);
		const requested = new Date("2026-10-24T00:00:00Z");
		expect(accountPurgeAt(requested).getTime() - requested.getTime()).toBe(
			ACCOUNT_DELETION_GRACE_DAYS * 86_400_000
		);
		expect(
			RequestAccountDeletionInputSchema.safeParse({ confirmEmail: "" }).success
		).toBe(false);
	});

	test("account DTO: v4 shape still parses, v5 fields are optional", () => {
		const v4 = {
			isAdmin: false,
			trial: {
				eligible: true,
				freeHoursRemaining: 12,
				freeHoursTotal: 12,
				reason: null,
				serverId: null,
			},
			user: { email: "a@b.test", emailVerified: true, id: "u1", name: "A" },
		};
		expect(AccountDtoSchema.safeParse(v4).success).toBe(true);
		const v5 = AccountDtoSchema.parse({
			...v4,
			consent: consentStatus({ termsAcceptedAt: null, termsVersion: null }),
			deletion: AccountDeletionStatusDtoSchema.parse({
				pendingServerTeardowns: 0,
				purgeAt: null,
				requestedAt: null,
				state: "none",
			}),
		});
		expect(v5.consent?.required).toBe(true);
	});

	test("export document", () => {
		const parsed = AccountExportDtoSchema.safeParse({
			account: {
				createdAt: "2026-01-01T00:00:00.000Z",
				email: "a@b.test",
				emailVerified: true,
				id: "u1",
				name: "A",
				termsAcceptedAt: null,
				termsVersion: null,
			},
			activity: [
				{
					createdAt: "2026-01-01T00:00:00.000Z",
					id: "a1",
					message: "Created",
					metadata: {},
					serverId: "srv_1",
					type: "server.created",
					userId: "u1",
				},
			],
			apiKeys: [],
			billing: { customerId: null, subscriptions: [] },
			exportedAt: "2026-10-24T00:00:00.000Z",
			formatVersion: 1,
			memberships: [],
			notificationChannels: [],
			servers: [serverDto()],
			trial: {
				eligible: false,
				freeHoursRemaining: 0,
				freeHoursTotal: 12,
				reason: "hours_exhausted",
				serverId: null,
			},
		});
		expect(parsed.success).toBe(true);
	});
});

describe("v5 client gating and wire compatibility", () => {
	test("colossus never reaches a client without plans-v5", () => {
		const dto = serverDto({ pendingPlanId: "colossus", planId: "colossus" });
		const old = dtoForClient(dto, parseClientCapabilities(undefined));
		expect(old.planId).toBe("titan");
		expect(old.pendingPlanId).toBe("titan");
		// What a pre-v5 client's schema accepts.
		expect(LegacyPlanIdSchema.safeParse(old.planId).success).toBe(true);
		const current = dtoForClient(
			dto,
			parseClientCapabilities(formatClientCapabilities())
		);
		expect(current).toBe(dto);
		const legacy = serverDto({ pendingPlanId: null });
		expect(dtoForClient(legacy, new Set())).toBe(legacy);
	});

	test("capabilities parse leniently", () => {
		expect([...parseClientCapabilities(" plans-v5 , future-thing,")]).toEqual([
			"plans-v5",
		]);
		expect(CLIENT_CAPABILITIES_HEADER).toBe("X-Alchemy-Client-Capabilities");
	});

	test("catalog features from v4 APIs still parse", () => {
		const v4 = {
			curseforge: false,
			dnsZone: null,
			offsiteBackups: false,
			publicStatus: true,
			sftp: true,
			trial: true,
			turnstileSiteKey: null,
			vanityDomains: false,
		};
		expect(CatalogFeaturesSchema.safeParse(v4).success).toBe(true);
		expect(
			CatalogFeaturesSchema.safeParse({
				...v4,
				legalVersion: LEGAL_VERSION,
				staticIpAddon: true,
				supportDiscordUrl: null,
				supportEmail: "help@example.test",
				waitlist: true,
			}).success
		).toBe(true);
	});

	test("stack env: GS_STABLE_IP, GS_FIREWALL_ID, GS_SERVER_TYPE, GS_IMAGE", () => {
		const base = {
			GS_AGENT_TOKEN: "x".repeat(32),
			GS_CONTROL_PLANE_URL: "https://api.example.com",
			GS_GAME_ID: "minecraft-java",
			GS_LOCATION: "nbg1",
			GS_PLAN_ID: "colossus",
			GS_RUNNING: "true",
			GS_SERVER_ID: "srv_1",
			GS_SLUG: "mc-abc123",
		};
		expect(GameServerStackEnvSchema.safeParse(base).success).toBe(true);
		expect(
			GameServerStackEnvSchema.safeParse({
				...base,
				GS_FIREWALL_ID: "123456",
				GS_IMAGE: "alchemy-golden-ab12",
				GS_SERVER_TYPE: "cpx32",
				GS_STABLE_IP: "false",
			}).success
		).toBe(true);
		for (const bad of [
			{ GS_STABLE_IP: "no" },
			{ GS_FIREWALL_ID: "0" },
			{ GS_FIREWALL_ID: "abc" },
			{ GS_SERVER_TYPE: "CX23" },
			{ GS_IMAGE: "../etc" },
		]) {
			expect(
				GameServerStackEnvSchema.safeParse({ ...base, ...bad }).success
			).toBe(false);
		}
	});

	test("v5 routes are versioned, listed once in API_ROUTES and render into the OpenAPI document", () => {
		const all = API_ROUTES.map((r) => `${r.method} ${r.path}`);
		expect(new Set(all).size).toBe(all.length);
		for (const route of V5_ROUTES) {
			expect(route.since).toBe("v5");
			expect(all).toContain(`${route.method} ${route.path}`);
		}
		const doc = buildOpenApiDocument(API_ROUTES, {
			serverUrl: "https://api.example.com",
			version: "5.0.0",
		}) as { paths: Record<string, Record<string, unknown>> };
		expect(Object.keys(doc.paths)).toContain("/api/plans/availability");
		expect(doc.paths["/api/account/deletion"]).toEqual({
			delete: expect.anything(),
			get: expect.anything(),
			post: expect.anything(),
		});
	});

	test("the capacity wake notification is described", () => {
		expect(NOTIFICATION_EVENTS).toContain("server.wake_failed_capacity");
		expect(
			NOTIFICATION_EVENT_INFO["server.wake_failed_capacity"].severity
		).toBe("critical");
	});
});
