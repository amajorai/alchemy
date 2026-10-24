/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
	CLIENT_CAPABILITIES_HEADER,
	formatClientCapabilities,
	type GameServerDto,
} from "@alchemy/shared/api";
import { GAME_LIST } from "@alchemy/shared/games";
import {
	LOCATION_LIST,
	PLAN_LIST,
	planSupportsGame,
} from "@alchemy/shared/plans";

import { wakesOnConnect } from "../lib/api";
import { type CatalogBody, isOffered, recommendedOffers } from "../lib/catalog";
import {
	addressNote,
	CAPABILITIES_HEADER,
	CAPABILITIES_VALUE,
	eulaPending,
	hasStaticIp,
	LOCATION_ZONES,
	wakerServes,
} from "../lib/format";

function catalog(): CatalogBody {
	return {
		billingMode: "subscription",
		games: GAME_LIST,
		plans: PLAN_LIST.map((plan) => ({
			...plan,
			supportedGames: GAME_LIST.filter((game) =>
				planSupportsGame(plan, game)
			).map((game) => game.id),
		})),
		wakerLocations: [],
	};
}

function hibernated(overrides: Partial<GameServerDto> = {}): GameServerDto {
	return {
		autoWake: { enabled: true },
		location: "fsn1",
		status: "hibernated",
		...overrides,
	} as GameServerDto;
}

describe("contract mirrors", () => {
	test("the capability header matches the shared contract", () => {
		expect(CAPABILITIES_HEADER).toBe(CLIENT_CAPABILITIES_HEADER);
		expect(CAPABILITIES_VALUE).toBe(formatClientCapabilities());
	});

	test("the zone table matches the shared locations", () => {
		const shared = Object.fromEntries(
			LOCATION_LIST.map((location) => [location.id, location.networkZone])
		);
		expect(LOCATION_ZONES).toEqual(shared);
	});
});

describe("sellable offers", () => {
	test("retired plans are never offered", () => {
		const offers = recommendedOffers(catalog());
		expect(offers.length).toBe(GAME_LIST.length);
		for (const offer of offers) {
			expect(["inferno", "titan"]).not.toContain(offer.planId);
		}
		expect(offers.find((offer) => offer.gameId === "cs2")?.planId).toBe(
			"blaze"
		);
	});

	test("plans without the flag (older APIs) count as sold", () => {
		expect(
			isOffered({
				id: "spark",
				memoryMb: 4096,
				name: "Spark",
				priceHourlyCents: 1,
				priceMonthlyCents: 100,
				vcpu: 2,
			})
		).toBe(true);
	});
});

describe("static IP and wake-on-connect", () => {
	test("absent staticIp means a pre-v5 server with a static address", () => {
		expect(hasStaticIp({})).toBe(true);
		expect(addressNote({})).toBeNull();
		expect(addressNote({ staticIp: true })).toBeNull();
		expect(addressNote({ staticIp: false })).toContain("may change");
	});

	test("one EU waker serves every EU location", () => {
		expect(wakerServes("hel1", ["nbg1"])).toBe(true);
		expect(wakerServes("ash", ["nbg1"])).toBe(false);
		expect(wakerServes("fsn1", undefined)).toBe(false);
		expect(wakesOnConnect(hibernated(), ["nbg1"])).toBe(true);
	});

	test("no wake-on-connect without the Static IP add-on", () => {
		expect(wakesOnConnect(hibernated({ staticIp: false }), ["fsn1"])).toBe(
			false
		);
	});
});

describe("EULA", () => {
	test("only a required EULA is pending", () => {
		expect(eulaPending({})).toBe(false);
		expect(eulaPending({ eula: null })).toBe(false);
		expect(eulaPending({ eula: "yes" })).toBe(false);
		expect(eulaPending({ eula: { required: false } })).toBe(false);
		expect(eulaPending({ eula: { required: true } })).toBe(true);
	});
});
