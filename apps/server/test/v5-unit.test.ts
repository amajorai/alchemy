import { describe, expect, test } from "bun:test";
import {
	CONSENT_REQUIRED_CODE,
	consentRecord,
	SIGN_UP_EMAIL_PATH,
	signUpConsentProblem,
	USER_CONSENT_FIELDS,
} from "@alchemy/auth";
import type { GameServerDto } from "@alchemy/shared/api";
import { HetznerServerTypesResponseSchema } from "@alchemy/shared/availability";
import { LEGAL_VERSION } from "@alchemy/shared/legal";
import { PLAN_LIST, PLANS } from "@alchemy/shared/plans";
import { vmRoundUpMinutes } from "../src/billing/usage";
import {
	minimumShortfallCents,
	monthRange,
	previousMonth,
	recordCents,
} from "../src/billing/usage-minimum";
import { parseE2eConfig } from "../src/config";
import { plansForClient } from "../src/lib/client-capabilities";
import type { HetznerReader } from "../src/lib/hetzner-api";
import { HetznerAvailability } from "../src/lib/hetzner-availability";
import { HetznerBudget } from "../src/lib/hetzner-budget";
import {
	buildRuntimeConfig,
	cs2PublicAddressArgs,
} from "../src/lib/runtime-config";
import {
	AlchemyDriver,
	isSshNotReady,
	stackHasStableIp,
	volumeFloorFor,
} from "../src/provisioner/drivers/alchemy";
import type {
	DriverContext,
	DriverServer,
} from "../src/provisioner/drivers/types";
import {
	classifyJobError,
	isAccountLimitError,
	isNoStockError,
} from "../src/provisioner/error-class";
import { orderClaimCandidates } from "../src/provisioner/queue";
import {
	CAPACITY_WAKE_DELAYS_MS,
	capacityRetryDelayMs,
	vmLifetimeFields,
} from "../src/provisioner/worker";
import { filterFrame } from "../src/routes/socket";
import { GameFirewallResolver } from "../src/services/game-firewalls";
import { zoneLocations } from "../src/services/wakers";
import { idleHibernateDue } from "../src/tunnel/agent-hooks";

const MINUTE = 60_000;

const server = (fields: Partial<DriverServer> = {}): DriverServer =>
	({
		_id: { toString: () => "s1" },
		agent: { features: [] },
		autoWake: { enabled: true },
		desiredState: "running",
		extraPorts: [],
		gameId: "minecraft-java",
		hetzner: {},
		location: "fsn1",
		planId: "ember",
		slug: "mc-abc123",
		status: "active",
		trial: null,
		...fields,
	}) as unknown as DriverServer;

const ctx = (fields: Partial<DriverContext> = {}): DriverContext =>
	({
		action: "redeploy",
		agentToken: "t".repeat(43),
		log: () => undefined,
		scope: null,
		server: server(),
		signal: new AbortController().signal,
		updateServer: () => Promise.resolve(),
		waitForAgent: () => Promise.resolve(true),
		...fields,
	}) as DriverContext;

const driver = (
	options: Partial<ConstructorParameters<typeof AlchemyDriver>[0]> = {}
) =>
	new AlchemyDriver({
		controlPlaneUrl: "https://api.test",
		dnsZone: null,
		hcloudToken: "x",
		repoRoot: "/tmp",
		resolveWakerServerId: () => Promise.resolve("4242"),
		sshKeys: null,
		...options,
	});

describe("v5 B2 stack env: per-server static IP", () => {
	test("pre-v5 servers keep the Floating IP; new servers only with the add-on; trials never", () => {
		expect(driver().stackEnv(ctx()).GS_STABLE_IP).toBe("true");
		expect(
			driver().stackEnv(ctx({ server: server({ staticIp: false }) }))
				.GS_STABLE_IP
		).toBe("false");
		expect(
			driver().stackEnv(ctx({ server: server({ staticIp: true }) }))
				.GS_STABLE_IP
		).toBe("true");
		const trial = server({
			staticIp: true,
			trial: { active: true } as never,
		});
		expect(driver().stackEnv(ctx({ server: trial })).GS_STABLE_IP).toBe(
			"false"
		);
		// The platform switch wins over the add-on.
		expect(
			driver({ stableIp: false }).stackEnv(
				ctx({ server: server({ staticIp: true }) })
			).GS_STABLE_IP
		).toBe("false");
		expect(stackHasStableIp({ staticIp: undefined, trial: null }, true)).toBe(
			true
		);
	});

	test("no waker without the add-on", async () => {
		const sleeping = (fields: Partial<DriverServer>) =>
			ctx({
				action: "hibernate",
				server: server({ status: "hibernating", ...fields }),
			});
		expect(await driver().wakerFor(sleeping({ staticIp: true }))).toBe("4242");
		expect(await driver().wakerFor(sleeping({ staticIp: false }))).toBeNull();
		expect(
			await driver().wakerFor(
				sleeping({ staticIp: true, trial: { active: true } as never })
			)
		).toBeNull();
	});

	test("capacity fallback type and shared Firewall reach the stack env", async () => {
		const env = driver().stackEnv(
			ctx({ action: "wake", server: server({ serverTypeOverride: "cpx32" }) }),
			null,
			"777"
		);
		expect(env.GS_SERVER_TYPE).toBe("cpx32");
		expect(env.GS_FIREWALL_ID).toBe("777");
		expect(
			driver().stackEnv(
				ctx({ server: server({ serverTypeOverride: "bad type" }) })
			).GS_SERVER_TYPE
		).toBeUndefined();
		const ids = driver({
			resolveGameFirewallId: (gameId) =>
				Promise.resolve(gameId === "minecraft-java" ? "12" : null),
		});
		expect(await ids.firewallFor(ctx())).toBe("12");
		expect(
			await ids.firewallFor(ctx({ server: server({ gameId: "cs2" }) }))
		).toBeNull();
		const broken = driver({
			resolveGameFirewallId: () => Promise.reject(new Error("down")),
		});
		// A failed lookup must not fall back to a per-server Firewall.
		await expect(broken.firewallFor(ctx())).rejects.toThrow("down");
	});
});

describe("v5 B1 volume floor", () => {
	test("a Volume with a null stored size is floored at its pre-v5 size", () => {
		const existing = ctx({
			action: "wake",
			server: server({
				hetzner: { volumeGb: null, volumeId: "99" } as never,
				planId: "ember",
			}),
		});
		expect(volumeFloorFor(existing)).toBe(40);
		expect(PLANS.ember.volumeGb).toBeLessThan(40);
		// A brand-new server gets the plan's (smaller) size.
		expect(
			volumeFloorFor(
				ctx({ action: "deploy", server: server({ planId: "ember" }) })
			)
		).toBe(PLANS.ember.volumeGb);
		// A known size is never shrunk.
		expect(
			volumeFloorFor(
				ctx({ server: server({ hetzner: { volumeGb: 120 } as never }) })
			)
		).toBe(120);
	});
});

describe("v5 B4 game firewall resolver", () => {
	test("env ids win; label lookups are cached and survive failures", async () => {
		const fixed = new GameFirewallResolver({
			configured: "minecraft-java=11,cs2=22",
		});
		expect(await fixed.idFor("cs2")).toBe("22");
		expect(await fixed.idFor("tf2")).toBeNull();
		expect(() => new GameFirewallResolver({ configured: "nope=1" })).toThrow();
		let now = 0;
		let calls = 0;
		let fail = false;
		const lookup = new GameFirewallResolver({
			configured: null,
			lookup: () => {
				calls += 1;
				return fail
					? Promise.reject(new Error("api down"))
					: Promise.resolve({ "minecraft-java": "5" });
			},
			now: () => now,
		});
		expect(await lookup.idFor("minecraft-java")).toBe("5");
		expect(await lookup.idFor("minecraft-java")).toBe("5");
		expect(calls).toBe(1);
		now = 11 * MINUTE;
		fail = true;
		expect(await lookup.idFor("minecraft-java")).toBe("5");
		expect(calls).toBe(2);
		expect(
			await new GameFirewallResolver({ configured: null }).idFor("cs2")
		).toBeNull();
	});
});

describe("v5 B3 availability", () => {
	const types = HetznerServerTypesResponseSchema.parse({
		server_types: [
			{
				locations: [
					{ available: false, name: "fsn1" },
					{ available: true, name: "nbg1" },
				],
				name: PLANS.ember.hetznerServerType,
			},
			{
				locations: [{ available: true, name: "fsn1" }],
				memory: PLANS.ember.memoryMb / 1024,
				name: "cpx32",
			},
		],
	}).server_types;
	const reader = (fail = { now: false }): HetznerReader & { reads: number } => {
		const state = {
			count: () => Promise.resolve(0),
			get: () => Promise.resolve({}),
			list: () => {
				state.reads += 1;
				return fail.now
					? Promise.reject(new Error("down"))
					: Promise.resolve(types as unknown[]);
			},
			reads: 0,
		};
		return state;
	};

	test("live stock is cached, then served as cached when Hetzner fails", async () => {
		let now = 1_000_000;
		const fail = { now: false };
		const source = reader(fail);
		const availability = new HetznerAvailability({
			now: () => now,
			reader: source,
		});
		expect(await availability.inStock("ember", "fsn1")).toBe(false);
		expect(await availability.inStock("ember", "nbg1")).toBe(true);
		expect(source.reads).toBe(1);
		expect((await availability.availability()).source).toBe("live");
		now += 11 * MINUTE;
		fail.now = true;
		const stale = await availability.availability();
		expect(stale.source).toBe("cached");
		expect(stale.plans.ember).toEqual(["nbg1"]);
	});

	test("without a token every plan location is reported (static)", async () => {
		const result = await new HetznerAvailability().availability();
		expect(result.source).toBe("static");
		expect(result.plans.spark).toEqual([...PLANS.spark.locations]);
	});

	test("the CPX fallback has the plan's memory and is in stock in the location", async () => {
		const availability = new HetznerAvailability({ reader: reader() });
		const fallback = await availability.fallbackServerType(PLANS.ember, "fsn1");
		// Infra's candidates for the plan, in stock in that location.
		expect(fallback).toBe("cpx32");
		expect(
			await availability.fallbackServerType(PLANS.ember, "hel1")
		).toBeNull();
		expect(
			await new HetznerAvailability().fallbackServerType(PLANS.ember, "fsn1")
		).toBeNull();
	});

	test("capacity errors: stock waits, account limits never retry", () => {
		const stock = "hcloud: resource_unavailable: server type cx33 unavailable";
		expect(isNoStockError(stock)).toBe(true);
		expect(isAccountLimitError(stock)).toBe(false);
		expect(classifyJobError(stock)).toBe("provider_capacity");
		const limit = "hcloud: resource_limit_exceeded (servers)";
		expect(isAccountLimitError(limit)).toBe(true);
		expect(isNoStockError(limit)).toBe(false);
		expect(classifyJobError("PreconditionFailed: placement")).toBe(
			"provider_capacity"
		);
		expect(capacityRetryDelayMs(1)).toBe(5 * MINUTE);
		expect(capacityRetryDelayMs(2)).toBe(15 * MINUTE);
		expect(capacityRetryDelayMs(3)).toBe(60 * MINUTE);
		expect(capacityRetryDelayMs(9)).toBe(60 * MINUTE);
		expect(CAPACITY_WAKE_DELAYS_MS).toHaveLength(3);
	});
});

describe("v5 H3 whole-hour metering", () => {
	test("VM lifetimes round up to whole hours", () => {
		const at = (minutes: number) => ({
			createdAt: new Date(0),
			endedAt: new Date(minutes * MINUTE),
		});
		expect(vmRoundUpMinutes(at(10))).toBe(50);
		expect(vmRoundUpMinutes(at(60))).toBe(0);
		expect(vmRoundUpMinutes(at(70))).toBe(50);
		expect(vmRoundUpMinutes(at(0))).toBe(60);
	});

	test("VM jobs record vmCreatedAt; removals queue a round-up in usage mode", () => {
		const startedAt = new Date(1000);
		const doc = {
			_id: { toString: () => "srv" },
			billing: { mode: "usage" },
			planId: "ember",
			userId: "u1",
			vmCreatedAt: null,
		} as never;
		expect(
			vmLifetimeFields({ action: "wake", scope: null, startedAt }, doc).set
		).toEqual({ vmCreatedAt: startedAt, wakeCapacity: null });
		const ended = vmLifetimeFields(
			{ action: "hibernate", scope: null, startedAt },
			{ ...(doc as object), vmCreatedAt: new Date(0) } as never,
			new Date(10 * MINUTE)
		);
		expect(ended.set).toEqual({
			serverTypeOverride: null,
			vmCreatedAt: null,
			wakeCapacity: null,
		});
		expect(ended.roundUp?.id).toBe("srv:vm:0");
		// Subscription billing: no round-up; network jobs: nothing.
		expect(
			vmLifetimeFields({ action: "destroy", scope: null, startedAt }, {
				...(doc as object),
				billing: { mode: "subscription" },
				vmCreatedAt: new Date(0),
			} as never).roundUp
		).toBeNull();
		expect(
			vmLifetimeFields({ action: "redeploy", scope: "network", startedAt }, doc)
				.set
		).toEqual({});
	});

	test("idle hibernate waits for the end of the VM's billed hour", () => {
		const now = 30 * MINUTE;
		const created = new Date(0);
		// Idle timeout ran out at minute 20: hibernate at minute 55.
		expect(idleHibernateDue(created, 20 * 60, 10, now)).toBe(false);
		expect(idleHibernateDue(created, 45 * 60, 10, 55 * MINUTE)).toBe(true);
		expect(idleHibernateDue(null, 600, 10, now)).toBe(true);
	});
});

describe("v5 usage minimum", () => {
	test("months, cents and shortfalls", () => {
		expect(previousMonth(new Date("2026-03-01T00:30:00Z"))).toBe("2026-02");
		expect(previousMonth(new Date("2026-01-15T00:00:00Z"))).toBe("2025-12");
		const { end, start } = monthRange("2026-02");
		expect(start.toISOString()).toBe("2026-02-01T00:00:00.000Z");
		expect(end.toISOString()).toBe("2026-03-01T00:00:00.000Z");
		const cents = recordCents({
			minutesHibernated: 60,
			minutesRunning: 60,
			minutesStaticIp: 60,
			planId: "spark",
			userId: "u",
		});
		expect(cents).toBeCloseTo(
			PLANS.spark.priceHourlyCents +
				PLANS.spark.priceHibernatedHourlyCents +
				0.7
		);
		expect(minimumShortfallCents(120.2)).toBe(180);
		expect(minimumShortfallCents(400)).toBe(0);
	});
});

describe("v5 M3 Hetzner budget", () => {
	test("below the reserve only wakes are admitted, until the reset", () => {
		let now = 0;
		const budget = new HetznerBudget({ now: () => now, reserve: 300 });
		expect(budget.isStale()).toBe(true);
		expect(budget.admittedActions()).toBeNull();
		budget.observe(
			new Headers({
				"RateLimit-Limit": "3600",
				"RateLimit-Remaining": "120",
				"RateLimit-Reset": "600",
			})
		);
		expect(budget.admittedActions()).toEqual(["wake"]);
		expect(budget.isStale()).toBe(false);
		now = 601_000;
		expect(budget.admittedActions()).toBeNull();
		budget.observe(new Headers({ "RateLimit-Remaining": "2000" }));
		expect(budget.admittedActions()).toBeNull();
		budget.observe(new Headers());
		expect(budget.current()?.remaining).toBe(2000);
	});

	test("claim order filters heads by action", () => {
		const id = (n: number) => ({ toString: () => `s${n}` }) as never;
		const candidates = [
			{
				_id: id(1),
				action: "deploy",
				createdAt: new Date(1),
				runAfter: new Date(0),
				serverId: id(1),
			},
			{
				_id: id(2),
				action: "wake",
				createdAt: new Date(2),
				runAfter: new Date(0),
				serverId: id(2),
			},
			{
				_id: id(3),
				action: "wake",
				createdAt: new Date(3),
				runAfter: new Date(0),
				serverId: id(1),
			},
		] as never[];
		const all = orderClaimCandidates(candidates, new Date(10));
		expect(all).toHaveLength(2);
		const wakes = orderClaimCandidates(candidates, new Date(10), ["wake"]);
		// Server 1's head is a deploy: its queued wake must wait behind it.
		expect(wakes.map((c) => (c as { action: string }).action)).toEqual([
			"wake",
		]);
		expect(wakes[0]?.serverId.toString()).toBe("s2");
	});
});

describe("v5 H13 SSH retry", () => {
	test("detects SSH that is not up yet", () => {
		expect(isSshNotReady("ssh exited 255")).toBe(true);
		expect(
			isSshNotReady("connect to host 1.2.3.4 port 22: Connection refused")
		).toBe(true);
		expect(isSshNotReady("kex_exchange_identification: banner exchange")).toBe(
			true
		);
		expect(isSshNotReady("resource_unavailable")).toBe(false);
	});
});

describe("v5 client gating", () => {
	test("pre-v5 clients never see Colossus (catalog and frames)", () => {
		const legacy = plansForClient(PLAN_LIST, new Set());
		expect(legacy.map((plan) => plan.id)).not.toContain("colossus");
		expect(
			plansForClient(PLAN_LIST, new Set(["plans-v5"] as const)).map((p) => p.id)
		).toContain("colossus");
		const dto = {
			access: null,
			pendingPlanId: null,
			planId: "colossus",
		} as unknown as GameServerDto;
		const access = { permissions: [], role: "owner" } as never;
		const old = filterFrame({ server: dto, type: "server" }, access, new Set());
		expect(old?.type === "server" && old.server.planId).toBe("titan");
		const fresh = filterFrame(
			{ server: dto, type: "server" },
			access,
			new Set(["plans-v5"] as const)
		);
		expect(fresh?.type === "server" && fresh.server.planId).toBe("colossus");
	});
});

describe("v5 H5 waker zones", () => {
	test("a waker serves its whole network zone, own location first", () => {
		expect(zoneLocations("hel1")[0]).toBe("hel1");
		expect([...zoneLocations("hel1")].sort()).toEqual(["fsn1", "hel1", "nbg1"]);
		expect(zoneLocations("sin")).toEqual(["sin"]);
	});
});

describe("v5 B6 sign-up consent", () => {
	test("the hook refuses missing or outdated consent", () => {
		expect(signUpConsentProblem({ email: "a@b.c" })).not.toBeNull();
		expect(
			signUpConsentProblem({ acceptTerms: true, termsVersion: "2020-01-01" })
		).toContain("terms changed");
		expect(
			signUpConsentProblem({ acceptTerms: true, termsVersion: LEGAL_VERSION })
		).toBeNull();
		expect(CONSENT_REQUIRED_CODE).toBe("consent_required");
	});

	test("consent fields are server-set, never client input", () => {
		expect(USER_CONSENT_FIELDS.termsVersion.input).toBe(false);
		expect(USER_CONSENT_FIELDS.termsAcceptedAt.input).toBe(false);
		const now = new Date("2026-10-24T08:00:00Z");
		expect(consentRecord(SIGN_UP_EMAIL_PATH, true, now)).toEqual({
			termsAcceptedAt: now,
			termsVersion: LEGAL_VERSION,
		});
		const none = { termsAcceptedAt: null, termsVersion: null };
		expect(consentRecord("/callback/:id", true, now)).toEqual(none);
		expect(consentRecord(undefined, true, now)).toEqual(none);
		expect(consentRecord(SIGN_UP_EMAIL_PATH, false, now)).toEqual(none);
	});
});

describe("v5 e2e seams", () => {
	test("refused in production", () => {
		expect(() =>
			parseE2eConfig({
				E2E_MAIL_SINK_URL: "http://127.0.0.1:9",
				E2E_TEST_ROUTES: undefined,
				NODE_ENV: "production",
				NOTIFY_ALLOW_PRIVATE_HOSTS: undefined,
			} as never)
		).toThrow();
		expect(
			parseE2eConfig({
				E2E_TEST_ROUTES: "1",
				NODE_ENV: "test",
				NOTIFY_ALLOW_PRIVATE_HOSTS: "true",
			} as never)
		).toEqual({ allowPrivateHosts: true, mailSinkUrl: null, testRoutes: true });
	});
});

describe("v5 runtime config (B7 EULA, H1 CS2 address)", () => {
	const base = {
		_id: { toString: () => "65a000000000000000000001" },
		desiredState: "running" as const,
		gameId: "minecraft-java" as const,
		localPort: null,
		planId: "ember" as const,
		variables: new Map<string, string>(),
	};
	const secret = "s".repeat(32);

	test("EULA=TRUE only once accepted (pre-v5 servers keep it)", () => {
		expect(buildRuntimeConfig(base, { secret }).env.EULA).toBe("TRUE");
		expect(
			buildRuntimeConfig(
				{ ...base, eula: { acceptedAt: null, acceptedBy: null } },
				{ secret }
			).env.EULA
		).toBeUndefined();
		expect(
			buildRuntimeConfig(
				{ ...base, eula: { acceptedAt: new Date(), acceptedBy: "u" } },
				{ secret }
			).env.EULA
		).toBe("TRUE");
	});

	test("CS2 with a static IP advertises it to Steam", () => {
		const cs2 = {
			...base,
			gameId: "cs2" as const,
			ipv4: "203.0.113.7",
			planId: "blaze" as const,
		};
		expect(
			cs2PublicAddressArgs({ ...cs2, staticIp: true }, "-tickrate 128")
		).toBe("-tickrate 128 +net_public_adr 203.0.113.7");
		expect(cs2PublicAddressArgs({ ...cs2, staticIp: false }, "")).toBeNull();
		expect(
			cs2PublicAddressArgs(
				{ ...cs2, staticIp: true, trial: { active: true } as never },
				""
			)
		).toBeNull();
	});
});
