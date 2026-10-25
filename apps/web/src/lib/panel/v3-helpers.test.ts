/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type {
	GameServerDto,
	JobDetailDto,
	NotificationChannelDto,
} from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import {
	NOTIFICATION_EVENTS,
	NOTIFICATION_MAX_FAILURES,
} from "@alchemy/shared/notifications";
import { PLAN_LIST, PLANS, SELLABLE_PLAN_LIST } from "@alchemy/shared/plans";
import type { ScheduleDto } from "@alchemy/shared/schedules";

import { authErrorMessage, firstInvalidField } from "../auth-form";
import {
	defaultPlanFor,
	isFreeBilling,
	isRecommendedPlan,
	POPULAR_PLAN_ID,
	popularPlanId,
} from "../plans-view";
import {
	DASHBOARD_FAST_POLL_MS,
	DASHBOARD_IDLE_POLL_MS,
	dashboardPollInterval,
	isServerChanging,
} from "../server-status";
import { deleteConsequences } from "./delete-consequences";
import {
	applyJobFrameToDetail,
	applyJobFrameToItem,
	inlineJobLog,
	isTerminalJobStatus,
	type JobListItem,
	jobStartsOpen,
	mergeJobFrame,
	needsJobDetail,
	sortJobs,
	timelineCollapsedByDefault,
	trimLogTail,
} from "./jobs";
import {
	canForceKill,
	diskBannerView,
	powerOutcome,
	visiblePowerActions,
} from "./live-state";
import {
	channelStatus,
	createInputFromDraft,
	draftFromChannel,
	eventsSummary,
	newChannelDraft,
	toggleEvent,
	updateInputFromDraft,
	validateChannelDraft,
} from "./notifications";
import {
	keepLastError,
	parseKeepLast,
	scheduleCreatorLabel,
	scheduleDisabledReason,
	stepError,
	stepSummary,
} from "./schedule-steps";

function job(overrides: Partial<JobListItem> = {}): JobListItem {
	return {
		action: "deploy",
		attempts: 1,
		createdAt: "2026-10-01T10:00:00.000Z",
		finishedAt: null,
		id: "job-1",
		serverId: "srv-1",
		startedAt: "2026-10-01T10:00:01.000Z",
		status: "running",
		...overrides,
	};
}

describe("plans view (U1)", () => {
	test("PLAN_LIST is ascending by monthly price", () => {
		const prices = PLAN_LIST.map((plan) => plan.priceMonthlyCents);
		expect(prices).toEqual([...prices].sort((a, b) => a - b));
	});

	test("Popular is the middle tier of the sorted list", () => {
		// v5 B1: the badge is picked among plans on sale only.
		expect(POPULAR_PLAN_ID).toBe(
			SELLABLE_PLAN_LIST[Math.floor((SELLABLE_PLAN_LIST.length - 1) / 2)]?.id ??
				"spark"
		);
		expect(popularPlanId([PLANS.spark, PLANS.ember, PLANS.blaze])).toBe(
			"ember"
		);
		expect(popularPlanId([PLANS.spark, PLANS.ember])).toBe("spark");
	});

	test("exactly one recommended plan per game, and it runs the game", () => {
		for (const game of Object.values(GAMES)) {
			const recommended = PLAN_LIST.filter((plan) =>
				isRecommendedPlan(plan, game)
			);
			expect(recommended.map((plan) => plan.id)).toEqual([
				game.recommendedPlan,
			]);
		}
		expect(isRecommendedPlan(PLANS.ember, undefined)).toBe(false);
	});

	test("defaultPlanFor preselects the recommended plan, else the cheapest fit", () => {
		expect(defaultPlanFor(GAMES["minecraft-java"])).toBe("ember");
		expect(defaultPlanFor(GAMES.cs2)).toBe("blaze");
		// v5: Ashburn is coming soon (waitlist only), so no plan is preselected.
		expect(defaultPlanFor(GAMES["minecraft-java"], "ash")).toBeNull();
	});

	test("free billing", () => {
		expect(isFreeBilling("free")).toBe(true);
		expect(isFreeBilling("subscription")).toBe(false);
		expect(isFreeBilling(undefined)).toBe(false);
	});
});

describe("jobs (H7/H8)", () => {
	test("v3 summaries need the detail route; pre-v3 jobs carry the log", () => {
		expect(needsJobDetail(job())).toBe(true);
		expect(needsJobDetail(job({ error: null, log: "old" }))).toBe(false);
		expect(inlineJobLog(job({ log: "full" }))).toBe("full");
		expect(inlineJobLog(job({ logTail: "tail" }))).toBe("tail");
		expect(inlineJobLog(job())).toBeNull();
	});

	test("frames update status and whichever log the item has", () => {
		const frame = { jobId: "job-1", logAppend: "b\n", status: "succeeded" };
		expect(applyJobFrameToItem(job({ log: "a\n" }), frame)).toMatchObject({
			log: "a\nb\n",
			status: "succeeded",
		});
		expect(applyJobFrameToItem(job({ logTail: "a\n" }), frame)).toMatchObject({
			logTail: "a\nb\n",
		});
		const memberView = applyJobFrameToItem(job(), {
			...frame,
			logAppend: "",
		});
		expect(memberView.logTail).toBeUndefined();
		expect(memberView.status).toBe("succeeded");
		// Unknown statuses keep the previous one.
		expect(
			applyJobFrameToItem(job(), { ...frame, status: "weird" }).status
		).toBe("running");
	});

	test("mergeJobFrame reports unknown jobs", () => {
		const prev = { jobs: [job()] };
		expect(
			mergeJobFrame(prev, { jobId: "job-1", logAppend: "", status: "failed" })
				.found
		).toBe(true);
		expect(
			mergeJobFrame(prev, { jobId: "other", logAppend: "", status: "failed" })
				.found
		).toBe(false);
	});

	test("log tail is bounded and starts at a line", () => {
		const long = `${"x".repeat(10)}\n${"y".repeat(20)}`;
		expect(trimLogTail(long, 25)).toBe("y".repeat(20));
		expect(trimLogTail("short", 25)).toBe("short");
	});

	test("detail frames append to the cached log", () => {
		const detail: JobDetailDto = { ...job(), error: null, log: "1\n" };
		expect(
			applyJobFrameToDetail(detail, {
				jobId: "job-1",
				logAppend: "2\n",
				status: "running",
			}).log
		).toBe("1\n2\n");
	});

	test("timeline collapses only when the latest job succeeded", () => {
		const older = job({ createdAt: "2026-10-01T00:00:00Z", status: "failed" });
		const newer = job({
			createdAt: "2026-10-02T00:00:00Z",
			id: "job-2",
			status: "succeeded",
		});
		expect(sortJobs([older, newer]).map((j) => j.id)).toEqual([
			"job-2",
			"job-1",
		]);
		expect(timelineCollapsedByDefault([older, newer])).toBe(true);
		expect(
			timelineCollapsedByDefault([older, { ...newer, status: "running" }])
		).toBe(false);
		expect(timelineCollapsedByDefault([])).toBe(false);
		expect(jobStartsOpen(older, "job-1")).toBe(true);
		expect(jobStartsOpen(older, "job-2")).toBe(false);
		expect(isTerminalJobStatus("canceled")).toBe(true);
		expect(isTerminalJobStatus("running")).toBe(false);
	});
});

describe("power and disk (U3/U4/H9)", () => {
	test("visible power buttons", () => {
		expect(visiblePowerActions("running")).toEqual(["restart", "stop"]);
		expect(visiblePowerActions("starting")).toEqual(["restart", "stop"]);
		expect(visiblePowerActions("stopped")).toEqual(["start"]);
		expect(visiblePowerActions("crashed")).toEqual(["start"]);
		expect(visiblePowerActions(null)).toEqual(["start"]);
		expect(visiblePowerActions("stopping")).toEqual([]);
		expect(canForceKill("stopping")).toBe(true);
		expect(canForceKill("stopped")).toBe(false);
	});

	test("power outcomes settle on the target state", () => {
		expect(powerOutcome("start", "starting")).toBe("pending");
		expect(powerOutcome("start", "running")).toBe("succeeded");
		expect(powerOutcome("restart", "crashed")).toBe("failed");
		expect(powerOutcome("stop", "stopped")).toBe("succeeded");
		expect(powerOutcome("stop", "running")).toBe("pending");
		expect(powerOutcome("kill", "crashed")).toBe("succeeded");
		expect(powerOutcome("start", null)).toBe("pending");
	});

	test("disk banner per level", () => {
		expect(diskBannerView(null)).toBeNull();
		expect(diskBannerView({ at: "", level: null, usedPct: 40 })).toBeNull();
		expect(diskBannerView({ at: "", level: 85, usedPct: 86.4 })).toMatchObject({
			title: "Disk 86% full",
			tone: "warning",
		});
		expect(diskBannerView({ at: "", level: 95, usedPct: 96 })?.tone).toBe(
			"danger"
		);
		expect(diskBannerView({ at: "", level: 98, usedPct: 99 })?.title).toContain(
			"Disk full"
		);
	});
});

describe("dashboard polling (U10)", () => {
	const base = {
		pendingPlanId: null,
		powerState: "running",
		status: "active",
	} as Pick<GameServerDto, "status" | "powerState" | "pendingPlanId">;

	test("fast only while something changes", () => {
		expect(dashboardPollInterval(undefined)).toBe(DASHBOARD_IDLE_POLL_MS);
		expect(dashboardPollInterval([base])).toBe(DASHBOARD_IDLE_POLL_MS);
		expect(dashboardPollInterval([base, { ...base, status: "waking" }])).toBe(
			DASHBOARD_FAST_POLL_MS
		);
		expect(isServerChanging({ ...base, powerState: "starting" })).toBe(true);
		expect(isServerChanging({ ...base, pendingPlanId: "blaze" })).toBe(true);
		expect(isServerChanging({ ...base, status: "hibernated" })).toBe(false);
	});
});

describe("schedules (H6 / keepLast)", () => {
	const schedule = {
		createdBy: { id: "u1", name: "Ana" },
		enabled: false,
		lastRun: {
			finishedAt: null,
			log: "",
			reason: "creator_lost_permission",
			startedAt: "2026-10-01T00:00:00Z",
			status: "skipped",
			trigger: "schedule",
		},
	} satisfies Pick<ScheduleDto, "createdBy" | "enabled" | "lastRun">;

	test("disabled-by-revoke state and creator", () => {
		expect(scheduleDisabledReason(schedule)).toBe(
			"Disabled: creator lost permission"
		);
		expect(scheduleDisabledReason({ ...schedule, enabled: true })).toBeNull();
		expect(scheduleDisabledReason({ ...schedule, lastRun: null })).toBeNull();
		expect(scheduleCreatorLabel(schedule)).toBe("Created by Ana");
		expect(scheduleCreatorLabel({ createdBy: null })).toBeNull();
		expect(scheduleCreatorLabel({})).toBeNull();
	});

	test("keepLast parsing, validation and summary", () => {
		expect(parseKeepLast("")).toBeUndefined();
		expect(parseKeepLast(" 7 ")).toBe(7);
		expect(keepLastError(undefined)).toBeNull();
		expect(keepLastError(20)).toBeNull();
		expect(keepLastError(0)).not.toBeNull();
		expect(keepLastError(21)).not.toBeNull();
		expect(keepLastError(2.5)).not.toBeNull();
		const step = {
			keepLast: 7,
			nameTemplate: "Nightly",
			type: "backup",
		} as const;
		expect(stepSummary(step)).toBe('Back up as "Nightly", keep the last 7');
		expect(stepError(step)).toBeNull();
		expect(stepError({ ...step, keepLast: 50 })).not.toBeNull();
	});
});

describe("notifications (F1)", () => {
	const channel: NotificationChannelDto = {
		createdAt: "2026-10-01T00:00:00Z",
		disabledReason: null,
		enabled: true,
		events: ["server.crashed", "disk.low"],
		failCount: 0,
		id: "ch-1",
		kind: "discord",
		lastDeliveredAt: null,
		lastError: null,
		name: "#alerts",
		serverId: "srv-1",
		targetPreview: "https://discord.com/••••",
		updatedAt: "2026-10-01T00:00:00Z",
	};

	test("draft validation per kind", () => {
		const draft = newChannelDraft();
		expect(draft.events).toEqual([...NOTIFICATION_EVENTS]);
		expect(validateChannelDraft(draft, "create").target).toBeDefined();
		expect(
			validateChannelDraft(
				{
					...draft,
					target: "https://discord.com/api/webhooks/123/abc-DEF",
				},
				"create"
			)
		).toEqual({});
		expect(
			validateChannelDraft(
				{ ...draft, kind: "webhook", target: "http://insecure.example" },
				"create"
			).target
		).toBeDefined();
		expect(
			validateChannelDraft(
				{ ...draft, events: [], kind: "email", target: "ops@example.com" },
				"create"
			)
		).toEqual({ events: "Pick at least one event" });
		// Edit mode: an empty target keeps the stored one.
		expect(validateChannelDraft(draftFromChannel(channel), "edit")).toEqual({});
	});

	test("create and update inputs", () => {
		expect(
			createInputFromDraft({
				...newChannelDraft(),
				kind: "email",
				name: "  ",
				target: " ops@example.com ",
			})
		).toEqual({
			enabled: true,
			events: [...NOTIFICATION_EVENTS],
			kind: "email",
			target: "ops@example.com",
		});
		// v6: Slack channels can be created.
		expect(
			createInputFromDraft({
				...newChannelDraft(),
				kind: "slack",
				target: " https://hooks.slack.com/services/T/B/C ",
			})
		).toMatchObject({
			kind: "slack",
			target: "https://hooks.slack.com/services/T/B/C",
		});
		const draft = draftFromChannel(channel);
		expect(updateInputFromDraft(channel, draft)).toEqual({});
		expect(
			updateInputFromDraft(channel, {
				...draft,
				events: ["disk.low", "server.crashed"],
				name: "",
			})
		).toEqual({ name: null });
		expect(
			updateInputFromDraft(channel, {
				...draft,
				enabled: false,
				events: ["disk.low"],
				target: "https://discord.com/api/webhooks/1/x",
			})
		).toEqual({
			enabled: false,
			events: ["disk.low"],
			target: "https://discord.com/api/webhooks/1/x",
		});
	});

	test("event toggles keep catalog order", () => {
		expect(toggleEvent(["disk.low"], "server.crashed", true)).toEqual([
			"server.crashed",
			"disk.low",
		]);
		expect(toggleEvent(["disk.low"], "disk.low", false)).toEqual([]);
		expect(eventsSummary(NOTIFICATION_EVENTS)).toBe("All events");
		expect(eventsSummary(["disk.low"])).toBe("1 event");
	});

	test("channel status", () => {
		expect(channelStatus(channel).tone).toBe("ok");
		expect(channelStatus({ ...channel, enabled: false }).tone).toBe("paused");
		expect(channelStatus({ ...channel, failCount: 2 }).label).toBe(
			"2 failed deliveries in a row"
		);
		expect(
			channelStatus({
				...channel,
				disabledReason: "too_many_failures",
				enabled: false,
			}).label
		).toContain(String(NOTIFICATION_MAX_FAILURES));
		expect(
			channelStatus({
				...channel,
				disabledReason: "creator_lost_permission",
				enabled: false,
			})
		).toEqual({
			label: "Turned off: the member who added it lost access",
			tone: "disabled",
		});
	});
});

describe("delete confirmation (U11)", () => {
	test("lists real counts", () => {
		const items = deleteConsequences(
			{ backups: 3, invites: 1, members: 2, schedules: 1 },
			true
		);
		expect(items).toContain("3 backups are deleted.");
		expect(items).toContain("1 schedule is removed.");
		expect(items).toContain("2 members lose access.");
		expect(items).toContain("1 pending invite is revoked.");
		expect(items).toContain("Billing for this server is canceled.");
	});

	test("falls back to generic copy when counts are unknown", () => {
		const items = deleteConsequences(
			{ backups: null, invites: null, members: 0, schedules: 0 },
			false
		);
		expect(items).toContain("All backups on the volume are deleted.");
		expect(items.some((item) => item.includes("schedule"))).toBe(false);
		expect(items.some((item) => item.includes("member"))).toBe(false);
		expect(items.some((item) => item.includes("Billing"))).toBe(false);
	});
});

describe("auth forms (U6)", () => {
	test("first invalid field in order", () => {
		expect(
			firstInvalidField(["name", "email", "password"] as const, {
				email: { errors: [{ message: "Invalid" }] },
				name: { errors: [] },
				password: { errors: [{ message: "Short" }] },
			})
		).toBe("email");
		expect(firstInvalidField(["email"] as const, {})).toBeNull();
		expect(
			firstInvalidField(["email"] as const, { email: { errors: [undefined] } })
		).toBeNull();
	});

	test("error message fallback", () => {
		expect(authErrorMessage({ message: "Invalid email or password" })).toBe(
			"Invalid email or password"
		);
		expect(authErrorMessage({ message: "", statusText: "Unauthorized" })).toBe(
			"Unauthorized"
		);
		expect(authErrorMessage(null)).toContain("Something went wrong");
	});
});
