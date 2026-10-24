/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { GameServerDto } from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import type { InstalledMod, ModVersion } from "@alchemy/shared/mods";
import { accessFor, OWNER_ACCESS } from "@alchemy/shared/permissions";
import { PLAN_LIST, PLANS } from "@alchemy/shared/plans";
import type { ScheduleDto } from "@alchemy/shared/schedules";

import { inviteViewState } from "../invite";
import {
	canSeeTab,
	INVITE_PRESETS,
	matchingPreset,
	permissionStates,
	permissionsChanged,
	togglePermission,
} from "./access";
import { CRON_PRESETS, describeCron, presetFor, timeZoneOptions } from "./cron";
import {
	generalVariables,
	groupVariables,
	preferredVersion,
	sortVersions,
	updateAvailable,
} from "./mods";
import {
	canChangePlanNow,
	planChangeNotice,
	planDiff,
	planOptions,
} from "./plan-change";
import {
	actionInput,
	avatarUrl,
	formatConnected,
	inverseListAction,
	listEntryInput,
	nameFormActions,
	rowActions,
} from "./players";
import {
	defaultStep,
	mergeSchedule,
	moveItem,
	STEP_TYPES,
	stepError,
	stepSummary,
} from "./schedule-steps";

describe("describeCron", () => {
	test("every preset has a description", () => {
		for (const preset of CRON_PRESETS) {
			expect(describeCron(preset.cron)).toBe(preset.label);
		}
	});
	test("common shapes", () => {
		expect(describeCron("30 3 * * *")).toBe("Every day at 03:30");
		expect(describeCron("0 12 * * MON,FRI")).toBe(
			"Every Monday, Friday at 12:00"
		);
		expect(describeCron("15 * * * *")).toBe("Every hour at :15");
		expect(describeCron("*/5 * * * *")).toBe("Every 5 minutes");
		expect(describeCron("0 6,18 * * *")).toBe("Every day at 06:00, 18:00");
		expect(describeCron("0 0 25 12 *")).toBe("Every December 25 at 00:00");
		expect(describeCron("0 0 * * 7")).toBe("Every Sunday at 00:00");
	});
	test("unknown or invalid shapes return null", () => {
		expect(describeCron("0 4 1-7 * 1")).toBeNull();
		expect(describeCron("not a cron")).toBeNull();
		expect(describeCron("0 4 * *")).toBeNull();
		expect(describeCron("61 4 * * *")).toBeNull();
	});
	test("presetFor ignores extra whitespace", () => {
		expect(presetFor("  0   4 * * *")?.label).toBe("Every day at 04:00");
		expect(presetFor("1 4 * * *")).toBeNull();
	});
	test("time zone options include UTC first and the current zone", () => {
		const zones = timeZoneOptions("Mars/Olympus");
		expect(zones[0]).toBe("UTC");
		expect(zones).toContain("Mars/Olympus");
	});
});

describe("schedule steps", () => {
	test("defaults are valid for every type", () => {
		for (const { type } of STEP_TYPES) {
			const step = defaultStep(type);
			expect(step.type).toBe(type);
			expect(stepError(step)).toBeNull();
			expect(stepSummary(step).length).toBeGreaterThan(0);
		}
	});
	test("validation", () => {
		expect(stepError({ command: "  ", type: "command" })).not.toBeNull();
		expect(stepError({ seconds: 0, type: "wait" })).not.toBeNull();
		expect(stepError({ seconds: 3601, type: "wait" })).not.toBeNull();
		expect(stepSummary({ seconds: 300, type: "wait" })).toBe("Wait 5 minutes");
		expect(stepSummary({ action: "restart", type: "power" })).toBe(
			"Restart the game"
		);
	});
	test("moveItem reorders and ignores out-of-range moves", () => {
		expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
		expect(moveItem(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
		expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
		expect(moveItem(["a", "b"], 1, 1)).toEqual(["a", "b"]);
	});
	test("mergeSchedule replaces or appends", () => {
		const base = {
			createdAt: "",
			cron: "0 4 * * *",
			enabled: true,
			lastRun: null,
			name: "a",
			nextRunAt: null,
			onlyWhenEmpty: false,
			serverId: "s",
			steps: [],
			timezone: "UTC",
			updatedAt: "",
		} satisfies Omit<ScheduleDto, "id">;
		const one = { ...base, id: "1" };
		const prev = { schedules: [one] };
		expect(mergeSchedule(prev, { ...one, name: "b" })?.schedules).toEqual([
			{ ...one, name: "b" },
		]);
		expect(mergeSchedule(prev, { ...base, id: "2" })?.schedules).toHaveLength(
			2
		);
		expect(mergeSchedule(undefined, one)).toBeUndefined();
	});
});

describe("access helpers", () => {
	test("tabs follow permissions; owners see everything", () => {
		const viewer = accessFor("member", ["console.read"]);
		expect(canSeeTab(viewer, "console")).toBe(true);
		expect(canSeeTab(viewer, "files")).toBe(false);
		expect(canSeeTab(viewer, "settings")).toBe(true);
		expect(canSeeTab(viewer, "")).toBe(true);
		expect(canSeeTab(OWNER_ACCESS, "mods")).toBe(true);
	});
	test("presets are normalized and matched", () => {
		for (const preset of INVITE_PRESETS) {
			expect(matchingPreset(preset.permissions)?.label).toBe(preset.label);
		}
		expect(matchingPreset(["backups"])).toBeNull();
	});
	test("implied permissions are checked and locked", () => {
		const states = permissionStates(["console.write"]);
		const read = states.find((s) => s.permission === "console.read");
		const write = states.find((s) => s.permission === "console.write");
		expect(read).toMatchObject({ checked: true, implied: true });
		expect(write).toMatchObject({ checked: true, implied: false });
	});
	test("toggling keeps implied permissions", () => {
		expect(togglePermission([], "files.write", true)).toEqual([
			"files.read",
			"files.write",
		]);
		expect(
			togglePermission(["files.read", "files.write"], "files.read", false)
		).toEqual(["files.read", "files.write"]);
		expect(
			togglePermission(["files.read", "files.write"], "files.write", false)
		).toEqual(["files.read"]);
		expect(
			permissionsChanged(["files.write"], ["files.read", "files.write"])
		).toBe(false);
	});
});

describe("plan change helpers", () => {
	const game = GAMES["minecraft-java"];
	const current = PLANS.ember;
	test("options mark the current plan and invalid targets", () => {
		const options = planOptions({
			current,
			game,
			location: "fsn1",
			plans: PLAN_LIST,
		});
		expect(options).toHaveLength(PLAN_LIST.length);
		const self = options.find((o) => o.plan.id === current.id);
		expect(self?.check).toMatchObject({ code: "same_plan", ok: false });
		const smaller = options.find(
			(o) => o.plan.volumeGb < current.volumeGb && o.plan.id !== current.id
		);
		if (smaller) {
			expect(smaller.check.ok).toBe(false);
		}
	});
	test("diff shows arrows and billing-mode price", () => {
		const target = PLANS.blaze;
		const rows = planDiff(current, target, "subscription");
		expect(rows.map((r) => r.label)).toContain("Price");
		const memory = rows.find((r) => r.label === "Memory");
		expect(memory?.direction).toBe(
			target.memoryMb > current.memoryMb ? "up" : "down"
		);
		expect(planDiff(current, target, "usage").at(-1)?.label).toBe(
			"Price running"
		);
		expect(planDiff(current, target, "free").map((r) => r.label)).not.toContain(
			"Price"
		);
	});
	test("notice depends on hibernation", () => {
		const server = {
			pendingPlanId: null,
			status: "hibernated",
		} as GameServerDto;
		expect(planChangeNotice(server, PLANS.blaze, "free")).toContain(
			"next wake"
		);
		expect(
			planChangeNotice(
				{ ...server, status: "active" },
				PLANS.blaze,
				"subscription"
			)
		).toContain("prorated");
		expect(canChangePlanNow(server)).toBe(true);
		expect(canChangePlanNow({ ...server, pendingPlanId: "blaze" })).toBe(false);
		expect(canChangePlanNow({ ...server, status: "waking" })).toBe(false);
	});
});

describe("player helpers", () => {
	test("row and name actions per game", () => {
		expect(rowActions("minecraft-java")).not.toContain("pardon");
		expect(rowActions("cs2")).toEqual(["kick", "ban"]);
		expect(nameFormActions("tf2")).toEqual([]);
		expect(nameFormActions("minecraft-bedrock")).toEqual([
			"whitelist_add",
			"op",
		]);
	});
	test("avatars only for Java, preferring the UUID", () => {
		expect(avatarUrl("minecraft-java", { name: "Steve", uuid: null })).toBe(
			"https://mc-heads.net/avatar/Steve/24"
		);
		expect(avatarUrl("minecraft-java", { name: "Steve", uuid: "abc" })).toBe(
			"https://mc-heads.net/avatar/abc/24"
		);
		expect(avatarUrl("tf2", { name: "x", uuid: null })).toBeNull();
	});
	test("action input carries Source ids", () => {
		expect(
			actionInput(
				"tf2",
				"kick",
				{ name: "a", steamId: "[U:1:2]", userId: 7 },
				" bye "
			)
		).toEqual({
			action: "kick",
			name: "a",
			reason: "bye",
			steamId: "[U:1:2]",
			userId: 7,
		});
		expect(
			actionInput("minecraft-java", "op", {
				name: "a",
				steamId: null,
				userId: null,
			})
		).toEqual({ action: "op", name: "a", reason: undefined });
	});
	test("inverse list actions", () => {
		expect(inverseListAction("minecraft-java", "ops")).toBe("deop");
		expect(inverseListAction("minecraft-java", "banned-ips")).toBeNull();
		expect(inverseListAction("minecraft-bedrock", "allowlist")).toBe(
			"whitelist_remove"
		);
		expect(
			listEntryInput("cs2", "banned", { name: "STEAM_1:0:123", uuid: null })
		).toEqual({ action: "pardon", steamId: "STEAM_1:0:123" });
		expect(
			listEntryInput("cs2", "banned", { name: "bob", uuid: null })
		).toBeNull();
		expect(
			listEntryInput("minecraft-java", "whitelist", { name: "bob", uuid: "u" })
		).toEqual({ action: "whitelist_remove", name: "bob" });
	});
	test("formatConnected", () => {
		expect(formatConnected(65)).toBe("1:05");
		expect(formatConnected(3725)).toBe("1:02:05");
		expect(formatConnected(null)).toBe("—");
	});
});

describe("mod helpers", () => {
	const version = (
		id: string,
		versionType: ModVersion["versionType"],
		datePublished: string
	): ModVersion => ({
		datePublished,
		dependencies: [],
		downloads: 0,
		files: [],
		gameVersions: ["1.21.4"],
		id,
		loaders: ["paper"],
		name: id,
		projectId: "p",
		versionNumber: id,
		versionType,
	});
	const versions = [
		version("beta-new", "beta", "2026-10-01"),
		version("release-old", "release", "2026-01-01"),
		version("release-new", "release", "2026-06-01"),
	];
	test("release before beta, newest first", () => {
		expect(sortVersions(versions).map((v) => v.id)).toEqual([
			"release-new",
			"release-old",
			"beta-new",
		]);
		expect(preferredVersion(versions)?.id).toBe("release-new");
		expect(preferredVersion([])).toBeNull();
	});
	test("update available only for Modrinth installs on an older version", () => {
		const modrinth = {
			projectId: "p",
			title: "X",
			versionId: "release-old",
			versionNumber: "1",
		};
		const mod: InstalledMod = {
			disabled: false,
			fileName: "x.jar",
			modifiedAt: 0,
			modrinth,
			path: "plugins/x.jar",
			sizeBytes: 1,
		};
		expect(updateAvailable(mod, versions)?.id).toBe("release-new");
		expect(
			updateAvailable(
				{ ...mod, modrinth: { ...modrinth, versionId: "release-new" } },
				versions
			)
		).toBeNull();
		expect(updateAvailable({ ...mod, modrinth: null }, versions)).toBeNull();
	});
	test("grouped variables are split from Settings", () => {
		const { cs2 } = GAMES;
		const workshop = groupVariables(cs2, "workshop").map((v) => v.key);
		expect(workshop).toContain("CS2_HOST_WORKSHOP_MAP");
		expect(generalVariables(cs2).some((v) => workshop.includes(v.key))).toBe(
			false
		);
		expect(
			groupVariables(GAMES["minecraft-java"], "modpack").length
		).toBeGreaterThan(0);
	});
});

describe("inviteViewState", () => {
	const future = new Date(Date.now() + 60_000).toISOString();
	const preview = {
		email: "Friend@Example.com",
		expiresAt: future,
		status: "pending" as const,
	};
	test("matching email (case-insensitive) is ready", () => {
		expect(inviteViewState(preview, "friend@example.com")).toBe("ready");
	});
	test("other states", () => {
		expect(inviteViewState(preview, "other@example.com")).toBe("wrong_email");
		expect(inviteViewState(preview, null)).toBe("wrong_email");
		expect(inviteViewState({ ...preview, status: "revoked" }, "x")).toBe(
			"revoked"
		);
		expect(inviteViewState({ ...preview, status: "accepted" }, "x")).toBe(
			"accepted"
		);
		expect(
			inviteViewState(
				{ ...preview, expiresAt: new Date(0).toISOString() },
				"friend@example.com"
			)
		).toBe("expired");
	});
});
