/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
	CLIENT_CAPABILITIES_HEADER,
	type GameServerDto,
} from "@alchemy/shared/api";
import { GAME_LIST } from "@alchemy/shared/games";
import { LEGAL_VERSION, SignUpConsentSchema } from "@alchemy/shared/legal";
import { PLANS } from "@alchemy/shared/plans";

import {
	plansForGame,
	plansForServer,
	recommendedOffers,
	recommendedPlanFor,
} from "../lib/plans";
import {
	acceptTermsBody,
	accountSettingsUrl,
	addressNotice,
	canConfirmDeletion,
	capabilityHeaders,
	consentRequired,
	deletionScheduledMessage,
	eulaNotice,
	exportFileName,
	hibernatedAddressLine,
	LEGAL_LINKS,
	parseConsent,
	parseDeletionStatus,
	serverPanelUrl,
	signUpConsent,
	wakerServes,
	webAppUrl,
	withCapabilitiesQuery,
} from "../lib/v5";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-10-24T12:00:00.000Z");

describe("client capabilities", () => {
	test("REST requests announce plans-v5", () => {
		expect(capabilityHeaders()).toEqual({
			[CLIENT_CAPABILITIES_HEADER]: "plans-v5",
		});
	});

	test("the WebSocket URL carries caps", () => {
		expect(
			withCapabilitiesQuery("wss://api.example.com/api/servers/a/ws")
		).toBe("wss://api.example.com/api/servers/a/ws?caps=plans-v5");
		expect(withCapabilitiesQuery("wss://h/ws?ticket=x")).toBe(
			"wss://h/ws?ticket=x&caps=plans-v5"
		);
	});
});

describe("sellable plans only", () => {
	test("offers never include retired plans", () => {
		for (const game of GAME_LIST) {
			for (const plan of plansForGame(game.id)) {
				expect(plan.sellable).toBe(true);
			}
			expect(recommendedPlanFor(game.id)?.sellable).toBe(true);
		}
		for (const offer of recommendedOffers()) {
			expect(offer.plan.sellable).toBe(true);
		}
	});

	test("CS2 is offered on Blaze and Colossus", () => {
		expect(plansForGame("cs2").map((plan) => plan.id)).toEqual([
			"blaze",
			"colossus",
		]);
	});

	test("a server on a retired plan still sees its own plan", () => {
		const ids = plansForServer("cs2", "titan").map((plan) => plan.id);
		expect(ids).toEqual(["blaze", "colossus", "titan"]);
		expect(plansForServer("cs2", "blaze").map((plan) => plan.id)).toEqual([
			"blaze",
			"colossus",
		]);
		expect(plansForServer("cs2", null)).toEqual(plansForGame("cs2"));
		expect(plansForServer("cs2", "unknown-plan")).toEqual(plansForGame("cs2"));
	});

	test("Colossus is a known plan", () => {
		expect(PLANS.colossus.sellable).toBe(true);
	});
});

describe("static IP notices", () => {
	test("pre-v5 servers and servers with the add-on show nothing", () => {
		expect(addressNotice({})).toBeNull();
		expect(addressNotice({ staticIp: true })).toBeNull();
		expect(hibernatedAddressLine({})).toContain("keep their files and address");
	});

	test("servers without the add-on warn that the address may change", () => {
		expect(addressNotice({ staticIp: false })).toContain(
			"may change when the server wakes"
		);
		expect(hibernatedAddressLine({ staticIp: false })).toContain(
			"may change on wake"
		);
	});

	test("trial servers explain why there is no static IP", () => {
		const trial = {
			deletionScheduledAt: null,
			freeHoursRemaining: 5,
			freeHoursTotal: 12,
		} as unknown as NonNullable<GameServerDto["trial"]>;
		expect(addressNotice({ staticIp: false, trial })).toContain("Free servers");
	});
});

describe("Minecraft EULA notice", () => {
	test("no notice without a pending EULA", () => {
		expect(eulaNotice({})).toBeNull();
		expect(eulaNotice({ eula: null })).toBeNull();
		expect(
			eulaNotice({
				eula: {
					acceptedAt: "2026-10-24T00:00:00.000Z",
					acceptedBy: "u1",
					required: false,
					url: "https://aka.ms/MinecraftEULA",
				},
			})
		).toBeNull();
	});

	test("a required EULA links to the EULA and the web panel", () => {
		const view = eulaNotice({
			eula: {
				acceptedAt: null,
				acceptedBy: null,
				required: true,
				url: "https://aka.ms/MinecraftEULA",
			},
		});
		expect(view?.eulaUrl).toBe("https://aka.ms/MinecraftEULA");
		expect(view?.message).toContain("web panel");
	});

	test("an unexpected EULA url falls back to Mojang's", () => {
		const view = eulaNotice({
			eula: {
				acceptedAt: null,
				acceptedBy: null,
				required: true,
				url: "javascript:alert(1)",
			},
		});
		expect(view?.eulaUrl).toBe("https://aka.ms/MinecraftEULA");
	});

	test("malformed eula values are ignored", () => {
		expect(
			eulaNotice({ eula: "yes" } as unknown as Pick<GameServerDto, "eula">)
		).toBeNull();
	});
});

describe("web links", () => {
	test("paths resolve against the web URL", () => {
		expect(webAppUrl("https://app.example.com/", "/legal/terms")).toBe(
			"https://app.example.com/legal/terms"
		);
		expect(serverPanelUrl({ id: "abc 1" }, "https://app.example.com")).toBe(
			"https://app.example.com/servers/abc%201"
		);
		expect(accountSettingsUrl("https://app.example.com")).toBe(
			"https://app.example.com/account"
		);
	});

	test("no web URL or a bad one gives no link", () => {
		expect(webAppUrl(undefined, "/account")).toBeNull();
		expect(webAppUrl("  ", "/account")).toBeNull();
		expect(webAppUrl("ftp://example.com", "/account")).toBeNull();
		expect(webAppUrl("not a url", "/account")).toBeNull();
	});

	test("legal links point at the terms and privacy pages", () => {
		expect(LEGAL_LINKS.map((link) => link.path)).toEqual([
			"/legal/terms",
			"/legal/privacy",
		]);
	});
});

describe("consent", () => {
	test("sign-up sends the current legal version", () => {
		const consent = signUpConsent();
		expect(SignUpConsentSchema.parse(consent)).toEqual({
			acceptTerms: true,
			termsVersion: LEGAL_VERSION,
		});
	});

	test("account consent is parsed defensively", () => {
		expect(parseConsent(null)).toBeNull();
		expect(parseConsent({})).toBeNull();
		expect(parseConsent({ consent: { required: "yes" } })).toBeNull();
		const consent = parseConsent({
			consent: {
				currentVersion: "2026-11-01",
				required: true,
				termsAcceptedAt: null,
				termsVersion: "2026-10-24",
			},
		});
		expect(consentRequired(consent)).toBe(true);
		expect(acceptTermsBody(consent)).toEqual({ version: "2026-11-01" });
		expect(acceptTermsBody(null)).toEqual({ version: LEGAL_VERSION });
		expect(consentRequired(null)).toBe(false);
	});
});

describe("account deletion", () => {
	test("the typed email must match, ignoring case and spaces", () => {
		expect(canConfirmDeletion(" Jo@Example.com ", "jo@example.com")).toBe(true);
		expect(canConfirmDeletion("jo@example.co", "jo@example.com")).toBe(false);
		expect(canConfirmDeletion("", "")).toBe(false);
		expect(canConfirmDeletion("jo@example.com", null)).toBe(false);
	});

	test("status bodies from older APIs are ignored", () => {
		expect(parseDeletionStatus(null)).toBeNull();
		expect(parseDeletionStatus({ error: { code: "not_found" } })).toBeNull();
	});

	test("a scheduled deletion shows days left and pending teardowns", () => {
		const status = parseDeletionStatus({
			pendingServerTeardowns: 2,
			purgeAt: new Date(NOW + 13 * DAY_MS + 1000).toISOString(),
			requestedAt: new Date(NOW - DAY_MS).toISOString(),
			state: "scheduled",
		});
		if (!status) {
			throw new Error("status should parse");
		}
		const message = deletionScheduledMessage(status, NOW);
		expect(message).toContain("in 14 days");
		expect(message).toContain("2 servers are still being removed");
	});

	test("no message unless a deletion is scheduled", () => {
		expect(
			deletionScheduledMessage(
				{
					pendingServerTeardowns: 0,
					purgeAt: null,
					requestedAt: null,
					state: "none",
				},
				NOW
			)
		).toBeNull();
	});

	test("export files are named per user and day", () => {
		expect(exportFileName("u1", new Date(NOW))).toBe(
			"alchemy-account-u1-2026-10-24.json"
		);
	});
});

describe("wakers per network zone", () => {
	test("one EU waker serves every EU location", () => {
		expect(wakerServes("fsn1", ["nbg1"])).toBe(true);
		expect(wakerServes("hel1", ["nbg1"])).toBe(true);
		expect(wakerServes("nbg1", ["nbg1"])).toBe(true);
	});

	test("other zones and unknown lists are not served", () => {
		expect(wakerServes("ash", ["nbg1"])).toBe(false);
		expect(wakerServes("hil", ["ash"])).toBe(false);
		expect(wakerServes("fsn1", [])).toBe(false);
		expect(wakerServes("fsn1", undefined)).toBe(false);
		expect(wakerServes("mars1", ["mars1"])).toBe(true);
		expect(wakerServes("mars1", ["nbg1"])).toBe(false);
	});
});
