/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { GameServerDto } from "@alchemy/shared/api";
import { CreateApiKeyInputSchema } from "@alchemy/shared/api-keys";
import {
	type FleetAgentDto,
	FleetRedeployInputSchema,
	type FleetRolloutDto,
} from "@alchemy/shared/fleet";
import { GAMES } from "@alchemy/shared/games";
import { PLANS, TRIAL } from "@alchemy/shared/plans";
import { availableActions } from "@/components/server-power-actions";
import {
	buildCreateInput,
	type DeployDraft,
	defaultVariables,
	deploySearchParams,
	initialDeployState,
	withTrial,
} from "../app/deploy/deploy-state";
import {
	buildRedeployInput,
	DEFAULT_REDEPLOY_FORM,
	filterAgents,
	haltedReasonText,
	rolloutActions,
	rolloutProgress,
	shortBuildId,
} from "./admin";
import {
	buildCreateKeyInput as buildKey,
	DEFAULT_KEY_DRAFT,
	keyStatus,
	maskedKey,
	scopeSummary,
} from "./api-keys-view";
import { gameNamesSentence, READY_IN } from "./copy";
import {
	cardFooterText,
	dashboardQueryString,
	dashboardSummary,
	estimatedMonthlyCents,
	filterServers,
	parseDashboardFilters,
	statusGroup,
	wantsPlayerCount,
} from "./dashboard";
import { HOURS_PER_MONTH } from "./format";
import { isTransitionalState, stateDescription } from "./public-status";
import {
	formatFreeHours,
	trialBannerView,
	trialHoursUsedUp,
	trialUnavailableText,
} from "./trial";

function server(partial: Partial<GameServerDto>): GameServerDto {
	return {
		agentConnected: true,
		autoHibernate: { enabled: true, idleMinutes: 15 },
		billing: {
			currentPeriodEnd: null,
			mode: "subscription",
			subscriptionId: null,
		},
		connectAddress: "castle.play.example.com",
		createdAt: "2026-01-01T00:00:00.000Z",
		gameId: "minecraft-java",
		hostname: null,
		id: "s1",
		ipv4: "1.2.3.4",
		ipv6: null,
		lastSeenAt: null,
		location: "fsn1",
		name: "Castle",
		planId: "ember",
		powerState: "running",
		slug: "abc123",
		status: "active",
		statusMessage: null,
		updatedAt: "2026-01-01T00:00:00.000Z",
		variables: {},
		...partial,
	};
}

describe("dashboard (U10)", () => {
	test("filters round-trip through the URL", () => {
		const filters = parseDashboardFilters(
			new URLSearchParams("q=castle&status=sleeping")
		);
		expect(filters).toEqual({ q: "castle", status: "sleeping" });
		expect(dashboardQueryString(filters)).toBe("?q=castle&status=sleeping");
		expect(dashboardQueryString({ q: " ", status: "all" })).toBe("");
		expect(
			parseDashboardFilters(new URLSearchParams("status=bogus")).status
		).toBe("all");
	});

	test("status groups", () => {
		expect(statusGroup(server({}))).toBe("running");
		expect(statusGroup(server({ powerState: "stopped" }))).toBe("stopped");
		expect(statusGroup(server({ powerState: "crashed" }))).toBe("attention");
		expect(statusGroup(server({ status: "hibernated" }))).toBe("sleeping");
		expect(statusGroup(server({ status: "error" }))).toBe("attention");
		expect(statusGroup(server({ status: "provisioning" }))).toBeNull();
	});

	test("search matches name, game and address", () => {
		const list = [
			server({ id: "a", name: "Castle" }),
			server({
				connectAddress: "1.2.3.4:27015",
				gameId: "cs2",
				id: "b",
				name: "Dust",
				status: "hibernated",
			}),
		];
		expect(
			filterServers(list, { q: "cs2", status: "all" }).map((s) => s.id)
		).toEqual(["b"]);
		expect(
			filterServers(list, { q: "play.example", status: "all" }).map((s) => s.id)
		).toEqual(["a"]);
		expect(
			filterServers(list, { q: "", status: "sleeping" }).map((s) => s.id)
		).toEqual(["b"]);
	});

	test("summary counts and owner-only monthly estimate", () => {
		const { ember } = PLANS;
		const list = [
			server({ id: "a" }),
			server({
				billing: {
					currentPeriodEnd: null,
					mode: "usage",
					subscriptionId: null,
				},
				id: "b",
				status: "hibernated",
			}),
			server({
				access: { permissions: ["console.read"], role: "member" },
				id: "c",
			}),
			server({
				id: "d",
				trial: { deletionScheduledAt: null, freeHoursRemaining: 3 },
			}),
		];
		const summary = dashboardSummary(list, true);
		expect(summary.running).toBe(3);
		expect(summary.hibernated).toBe(1);
		expect(summary.estimatedMonthlyCents).toBe(
			ember.priceMonthlyCents +
				Math.round(ember.priceHibernatedHourlyCents * HOURS_PER_MONTH)
		);
		expect(dashboardSummary(list, false).estimatedMonthlyCents).toBeNull();
		expect(estimatedMonthlyCents(server({ status: "deleting" }))).toBe(0);
	});

	test("card footer: players or wakes on join", () => {
		expect(cardFooterText(server({}), { max: 20, online: 3 }, false)).toBe(
			"3 / 20 players"
		);
		expect(
			cardFooterText(
				server({ autoWake: { enabled: true }, status: "hibernated" }),
				null,
				true
			)
		).toBe("Wakes on join");
		expect(
			cardFooterText(
				server({
					status: "hibernated",
					trial: { deletionScheduledAt: null, freeHoursRemaining: 0 },
				}),
				null,
				true
			)
		).toBe("Free hours used up");
		expect(trialHoursUsedUp(server({}))).toBe(false);
		expect(
			availableActions(
				server({
					status: "hibernated",
					trial: { deletionScheduledAt: null, freeHoursRemaining: 0 },
				})
			)
		).toEqual([]);
		expect(availableActions(server({ status: "hibernated" }))).toEqual([
			"wake",
		]);
		expect(
			trialHoursUsedUp(
				server({
					trial: { deletionScheduledAt: null, freeHoursRemaining: 0.5 },
				})
			)
		).toBe(false);
		expect(cardFooterText(server({ status: "hibernated" }), null, true)).toBe(
			"Asleep"
		);
		expect(
			cardFooterText(server({ powerState: "stopped" }), null, true)
		).toBeNull();
		expect(wantsPlayerCount(server({}))).toBe(true);
		expect(
			wantsPlayerCount(
				server({ access: { permissions: ["files.read"], role: "member" } })
			)
		).toBe(false);
		expect(wantsPlayerCount(server({ powerState: "stopped" }))).toBe(false);
	});
});

describe("trial (F10)", () => {
	test("hours formatting rounds down", () => {
		expect(formatFreeHours(0)).toBe("no hours");
		expect(formatFreeHours(0.5)).toBe("30 minutes");
		expect(formatFreeHours(1)).toBe("1 hour");
		expect(formatFreeHours(12.79)).toBe("12.7 hours");
	});

	test("unavailable reasons", () => {
		expect(trialUnavailableText(undefined)).toBeNull();
		expect(trialUnavailableText({ eligible: true, reason: null })).toBeNull();
		expect(
			trialUnavailableText({ eligible: false, reason: "email_unverified" })
		).toContain("Verify");
		expect(
			trialUnavailableText({ eligible: false, reason: "already_has_trial" })
		).toContain("already");
		expect(
			trialUnavailableText({ eligible: false, reason: "email_used" })
		).toContain("email address");
		expect(
			trialUnavailableText({ eligible: false, reason: "network_limit" })
		).toContain("network");
	});

	test("banner tones", () => {
		const now = Date.parse("2026-10-24T00:00:00.000Z");
		expect(
			trialBannerView(
				{ deletionScheduledAt: null, freeHoursRemaining: 10 },
				now
			).tone
		).toBe("default");
		expect(
			trialBannerView({ deletionScheduledAt: null, freeHoursRemaining: 1 }, now)
				.tone
		).toBe("warning");
		expect(
			trialBannerView({ deletionScheduledAt: null, freeHoursRemaining: 0 }, now)
				.title
		).toBe("Free hours used up");
		const deleting = trialBannerView(
			{
				deletionScheduledAt: "2026-10-27T12:00:00.000Z",
				freeHoursRemaining: 5,
			},
			now
		);
		expect(deleting.tone).toBe("danger");
		expect(deleting.description).toContain("4 days");
	});

	test("deploy wizard trial drafts", () => {
		const draft: DeployDraft = {
			gameId: "minecraft-java",
			location: "ash",
			name: "My trial",
			planId: "blaze",
			variables: defaultVariables(GAMES["minecraft-java"]),
		};
		const trial = withTrial(draft, true);
		expect(trial.planId).toBe(TRIAL.planId);
		// The trial plan is not sold in every region: incompatible picks are cleared.
		expect(trial.location).toBeNull();
		// v5 B7: Minecraft also needs the EULA accepted.
		const built = buildCreateInput({
			...trial,
			acceptEula: true,
			location: "fsn1",
		});
		expect(built.ok && built.input.trial).toBe(true);
		expect(
			buildCreateInput({ ...trial, gameId: "cs2", location: "fsn1" }).ok
		).toBe(false);
		expect(
			deploySearchParams({ ...trial, location: "fsn1" }, 3).get("trial")
		).toBe("1");
		const restored = initialDeployState(
			new URLSearchParams("game=minecraft-java&trial=1&location=fsn1"),
			() => "Suggested"
		);
		expect(restored.draft.trial).toBe(true);
		expect(restored.draft.planId).toBe(TRIAL.planId);
		const ineligible = initialDeployState(
			new URLSearchParams("game=tf2&trial=1"),
			() => "Suggested"
		);
		expect(ineligible.draft.trial).toBeFalsy();
		expect(withTrial(trial, false).trial).toBe(false);
	});
});

describe("copy (U9)", () => {
	test("game list sentence from the catalog", () => {
		expect(gameNamesSentence([{ name: "A" }])).toBe("A");
		expect(
			gameNamesSentence([{ name: "A" }, { name: "B" }, { name: "C" }])
		).toBe("A, B and C");
		// v5 H10: no "about a minute" promise for wakes.
		expect(READY_IN).toBe("a few minutes");
	});
});

describe("API keys (F3)", () => {
	test("builds a valid input and adds owner permissions only for owner keys", () => {
		const result = buildKey({ ...DEFAULT_KEY_DRAFT, name: " Bot " });
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.input.name).toBe("Bot");
		expect(CreateApiKeyInputSchema.safeParse(result.input).success).toBe(true);
		expect(result.input.scope.permissions).not.toContain("billing");
		const owner = buildKey({
			...DEFAULT_KEY_DRAFT,
			name: "Owner",
			ownerKey: true,
		});
		expect(owner.ok && owner.input.scope.permissions).toContain("delete");
	});

	test("rejects empty names, servers and permissions", () => {
		expect(buildKey({ ...DEFAULT_KEY_DRAFT, name: "" }).ok).toBe(false);
		expect(buildKey({ ...DEFAULT_KEY_DRAFT, name: "x", servers: [] }).ok).toBe(
			false
		);
		expect(
			buildKey({ ...DEFAULT_KEY_DRAFT, name: "x", permissions: [] }).ok
		).toBe(false);
	});

	test("scope summary, status and masking", () => {
		const names = new Map([["s1", "Castle"]]);
		expect(
			scopeSummary(
				{ ownerKey: false, permissions: ["console.read"], serverIds: ["s1"] },
				names
			)
		).toEqual({ permissions: "1 permission", servers: "Castle" });
		expect(
			scopeSummary(
				{
					ownerKey: true,
					permissions: [
						"console.read",
						"console.write",
						"power",
						"files.read",
						"files.write",
						"backups",
						"settings",
						"schedules",
						"players",
						"mods",
						"billing",
						"delete",
					],
					serverIds: "*",
				},
				names
			)
		).toEqual({ permissions: "Full owner access", servers: "All servers" });
		const now = Date.parse("2026-10-24T00:00:00.000Z");
		expect(
			keyStatus({ enabled: true, expiresAt: "2026-10-01T00:00:00.000Z" }, now)
		).toBe("expired");
		expect(keyStatus({ enabled: false, expiresAt: null }, now)).toBe(
			"disabled"
		);
		expect(maskedKey("agc_k3J9x2")).toBe("agc_k3J9x2…");
		expect(maskedKey(null)).toBe("agc_…");
	});
});

describe("operator fleet (F4)", () => {
	const agent = (partial: Partial<FleetAgentDto>): FleetAgentDto => ({
		agent: null,
		agentConnected: true,
		gameId: "minecraft-java",
		lastSeenAt: null,
		location: "fsn1",
		name: "Castle",
		outdated: false,
		ownerEmail: "jay@example.com",
		planId: "ember",
		serverId: "s1",
		slug: "mc-abc",
		status: "active",
		...partial,
	});

	test("client filters", () => {
		const agents = [
			agent({ outdated: true, serverId: "a" }),
			agent({
				agent: {
					buildId: "b1",
					connectedAt: "2026-10-01T00:00:00.000Z",
					egress: "missing",
					egressCheckedAt: null,
					features: [],
					hostname: "h",
					protocolVersion: 3,
					version: "4.0.0",
				},
				name: "Other",
				serverId: "b",
			}),
		];
		const base = { egressMissing: false, outdatedOnly: false, q: "" };
		expect(
			filterAgents(agents, { ...base, outdatedOnly: true }).map(
				(a) => a.serverId
			)
		).toEqual(["a"]);
		expect(
			filterAgents(agents, { ...base, egressMissing: true }).map(
				(a) => a.serverId
			)
		).toEqual(["b"]);
		expect(filterAgents(agents, { ...base, q: "other" })).toHaveLength(1);
		expect(filterAgents(agents, { ...base, q: "jay@" })).toHaveLength(2);
	});

	test("redeploy form validation", () => {
		const ok = buildRedeployInput(DEFAULT_REDEPLOY_FORM, true);
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(FleetRedeployInputSchema.safeParse(ok.input).success).toBe(true);
			expect(ok.input.dryRun).toBe(true);
		}
		expect(
			buildRedeployInput({ ...DEFAULT_REDEPLOY_FORM, batchSize: "0" }, false).ok
		).toBe(false);
		expect(
			buildRedeployInput(
				{ ...DEFAULT_REDEPLOY_FORM, canaryPercent: "80" },
				false
			).ok
		).toBe(false);
		expect(
			buildRedeployInput(
				{ ...DEFAULT_REDEPLOY_FORM, batchIntervalSeconds: "1.5" },
				false
			).ok
		).toBe(false);
	});

	test("rollout progress and actions", () => {
		const rollout: FleetRolloutDto = {
			batches: [
				{
					failed: 0,
					index: 0,
					runAfter: null,
					servers: 1,
					status: "succeeded",
					succeeded: 1,
				},
				{
					failed: 1,
					index: 1,
					runAfter: null,
					servers: 3,
					status: "failed",
					succeeded: 2,
				},
			],
			createdAt: "2026-10-24T00:00:00.000Z",
			createdBy: "ops@example.com",
			haltedReason: "failure_threshold",
			id: "r1",
			input: FleetRedeployInputSchema.parse({}),
			status: "halted",
			targetBuildId: "abcdef0123456789",
			total: 8,
			updatedAt: "2026-10-24T00:00:00.000Z",
		};
		expect(rolloutProgress(rollout)).toEqual({
			done: 4,
			failed: 1,
			percent: 50,
			total: 8,
		});
		expect(rolloutActions("halted")).toEqual({
			cancel: true,
			halt: false,
			resume: true,
		});
		expect(rolloutActions("completed").cancel).toBe(false);
		expect(haltedReasonText("manual")).toContain("operator");
		expect(shortBuildId("abcdef0123456789")).toBe("abcdef0123");
		expect(shortBuildId(null)).toBe("unknown");
	});
});

describe("public status page (F12)", () => {
	test("state copy", () => {
		const base = {
			connectAddress: null,
			gameId: "minecraft-java" as const,
			label: "castle",
			motd: null,
			name: "Castle",
			players: null,
			state: "online" as const,
			updatedAt: "2026-10-24T00:00:00.000Z",
			version: null,
			wake: { available: false, requiresTurnstile: false },
		};
		expect(
			stateDescription({ ...base, players: { max: 20, online: 3, sample: [] } })
		).toBe("3 of 20 players online");
		expect(
			stateDescription({
				...base,
				state: "sleeping",
				wake: { available: true, requiresTurnstile: true },
			})
		).toContain("Wake it up");
		expect(isTransitionalState("waking")).toBe(true);
		expect(isTransitionalState("online")).toBe(false);
	});
});
