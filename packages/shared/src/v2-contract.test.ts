import { describe, expect, test } from "bun:test";

import { GameServerStackEnvSchema } from "./api";
import { GAMES } from "./games";
import {
	isAllowedModDownloadUrl,
	modrinthFacets,
	modTargetFor,
	RemoveModInputSchema,
} from "./mods";
import {
	accessFor,
	GRANTABLE_PERMISSIONS,
	hasPermission,
	normalizePermissions,
	OWNER_ACCESS,
	serverAccess,
} from "./permissions";
import { PLANS, validatePlanChange } from "./plans";
import { PlayerActionError, playerActionCommands } from "./players";
import {
	CreateScheduleInputSchema,
	isCronSyntax,
	isValidTimeZone,
	renderBackupName,
} from "./schedules";
import { wakerListenPorts } from "./waker";
import { wakerNodeToken } from "./waker-token";

describe("permissions", () => {
	test("owners hold everything, members only what was granted", () => {
		expect(hasPermission(OWNER_ACCESS, "billing")).toBe(true);
		const member = accessFor("member", ["power"]);
		expect(hasPermission(member, "power")).toBe(true);
		expect(hasPermission(member, "files.write")).toBe(false);
		expect(hasPermission(null, "power")).toBe(false);
	});

	test("owner-only permissions are never grantable", () => {
		expect(normalizePermissions(["billing", "delete", "power"])).toEqual([
			"power",
		]);
		expect(GRANTABLE_PERMISSIONS).not.toContain("billing" as never);
	});

	test("implied permissions are expanded in canonical order", () => {
		expect(normalizePermissions(["files.write", "console.write"])).toEqual([
			"console.read",
			"console.write",
			"files.read",
			"files.write",
		]);
	});

	test("DTOs without access are treated as owned (pre-v2 APIs)", () => {
		expect(serverAccess({})).toEqual(OWNER_ACCESS);
	});
});

describe("player actions", () => {
	test("minecraft java commands", () => {
		expect(
			playerActionCommands("minecraft-java", {
				action: "ban",
				name: "Steve",
				reason: 'griefing\n"op me"',
			})
		).toEqual(["ban Steve griefing  op me "]);
		expect(
			playerActionCommands("minecraft-java", {
				action: "whitelist_add",
				name: "Alex_1",
			})
		).toEqual(["whitelist add Alex_1"]);
	});

	test("rejects names that could inject commands", () => {
		expect(() =>
			playerActionCommands("minecraft-java", {
				action: "op",
				name: "x; stop",
			})
		).toThrow(PlayerActionError);
	});

	test("bedrock maps whitelist to allowlist and quotes gamertags", () => {
		expect(
			playerActionCommands("minecraft-bedrock", {
				action: "whitelist_remove",
				name: "Cool Gamer",
			})
		).toEqual(['allowlist remove "Cool Gamer"']);
		expect(() =>
			playerActionCommands("minecraft-bedrock", { action: "ban", name: "x" })
		).toThrow(PlayerActionError);
	});

	test("source uses kickid/banid/removeid", () => {
		expect(
			playerActionCommands("tf2", { action: "kick", reason: "afk", userId: 7 })
		).toEqual(["kickid 7 afk"]);
		expect(
			playerActionCommands("cs2", { action: "ban", steamId: "[U:1:12345]" })
		).toEqual(["banid 0 [U:1:12345] kick", "writeid"]);
		expect(() =>
			playerActionCommands("cs2", { action: "pardon", userId: 3 })
		).toThrow(PlayerActionError);
	});
});

describe("mods", () => {
	test("loader derivation from TYPE/VERSION", () => {
		expect(
			modTargetFor("minecraft-java", { TYPE: "PAPER", VERSION: "1.21.4" })
		).toEqual({
			directory: "plugins",
			gameVersion: "1.21.4",
			kind: "plugin",
			loaders: ["paper", "spigot", "bukkit"],
			serverType: "PAPER",
		});
		expect(
			modTargetFor("minecraft-java", { TYPE: "FABRIC" }, "26.1")?.gameVersion
		).toBe("26.1");
		expect(modTargetFor("minecraft-java", { TYPE: "VANILLA" })).toBeNull();
		expect(modTargetFor("minecraft-java", { TYPE: "MODRINTH" })).toBeNull();
		expect(modTargetFor("cs2", {})).toBeNull();
	});

	test("facets", () => {
		const target = modTargetFor("minecraft-java", {
			TYPE: "QUILT",
			VERSION: "SNAPSHOT",
		});
		expect(target && modrinthFacets(target)).toEqual([
			["categories:quilt", "categories:fabric"],
			["project_type:mod"],
			["server_side:required", "server_side:optional"],
		]);
	});

	test("only cdn.modrinth.com over https", () => {
		expect(
			isAllowedModDownloadUrl(
				"https://cdn.modrinth.com/data/1u6JkXh5/versions/YFnqiUlL/worldedit-bukkit-7.4.6.jar"
			)
		).toBe(true);
		expect(isAllowedModDownloadUrl("http://cdn.modrinth.com/x.jar")).toBe(
			false
		);
		expect(
			isAllowedModDownloadUrl("https://cdn.modrinth.com.evil.example/x.jar")
		).toBe(false);
		expect(isAllowedModDownloadUrl("https://evil@cdn.modrinth.com/x")).toBe(
			false
		);
	});

	test("remove only accepts plain jar names", () => {
		expect(
			RemoveModInputSchema.safeParse({ fileName: "a-1.0.jar.disabled" }).success
		).toBe(true);
		expect(
			RemoveModInputSchema.safeParse({ fileName: "../server.jar" }).success
		).toBe(false);
	});
});

describe("schedules", () => {
	test("cron syntax", () => {
		expect(isCronSyntax("0 4 * * *")).toBe(true);
		expect(isCronSyntax("*/15 8-22 * * MON-FRI")).toBe(true);
		expect(isCronSyntax("0 4 * *")).toBe(false);
		expect(isCronSyntax("0 4 * * * *")).toBe(false);
		// croner only steps a wildcard or a range.
		expect(isCronSyntax("4-59/5 * * * *")).toBe(true);
		expect(isCronSyntax("0,30 */2 * * *")).toBe(true);
		expect(isCronSyntax("4/5 * * * *")).toBe(false);
	});

	test("time zones", () => {
		expect(isValidTimeZone("Europe/Berlin")).toBe(true);
		expect(isValidTimeZone("Mars/Olympus")).toBe(false);
	});

	test("create input defaults", () => {
		const parsed = CreateScheduleInputSchema.parse({
			cron: "0 4 * * *",
			name: "Nightly restart",
			steps: [
				{ command: "say Restarting in 60s", type: "command" },
				{ seconds: 60, type: "wait" },
				{ type: "backup" },
				{ action: "restart", type: "power" },
			],
		});
		expect(parsed.timezone).toBe("UTC");
		expect(parsed.enabled).toBe(true);
		expect(parsed.steps[2]).toEqual({
			nameTemplate: "Scheduled {date} {time}",
			type: "backup",
		});
	});

	test("backup name template renders in the schedule's time zone", () => {
		expect(
			renderBackupName("{server} {date} {time}", {
				date: new Date("2026-03-01T23:30:00Z"),
				scheduleName: "Nightly",
				serverName: "SMP",
				timezone: "Europe/Berlin",
			})
		).toBe("SMP 2026-03-02 00-30");
	});
});

describe("plan change", () => {
	const game = GAMES["minecraft-java"];
	test("valid upgrade", () => {
		expect(
			validatePlanChange({
				current: PLANS.spark,
				game,
				location: "fsn1",
				target: PLANS.ember,
			})
		).toEqual({ ok: true, serverTypeChanges: true, volumeGrows: true });
	});

	test("volume can never shrink", () => {
		const check = validatePlanChange({
			current: PLANS.blaze,
			game,
			location: "fsn1",
			target: PLANS.ember,
		});
		expect(check.ok ? null : check.code).toBe("volume_shrink");
	});

	test("location and same-plan checks", () => {
		// v5 B1: Titan is no longer sold, so even a same-location move to it is refused.
		const unavailable = validatePlanChange({
			current: PLANS.inferno,
			game,
			location: "ash",
			target: PLANS.titan,
		});
		expect(unavailable.ok ? null : unavailable.code).toBe("not_sellable");
		const cx = validatePlanChange({
			current: PLANS.inferno,
			game,
			location: "ash",
			target: PLANS.blaze,
		});
		expect(cx.ok ? null : cx.code).toBe("unavailable_in_location");
		const same = validatePlanChange({
			current: PLANS.spark,
			game,
			location: "fsn1",
			target: PLANS.spark,
		});
		expect(same.ok ? null : same.code).toBe("same_plan");
	});
});

describe("waker", () => {
	test("listens on every public game port once", () => {
		expect(wakerListenPorts()).toEqual([
			{ port: 19_132, protocol: "udp" },
			{ port: 25_565, protocol: "tcp" },
			{ port: 27_015, protocol: "tcp" },
			{ port: 27_015, protocol: "udp" },
			{ port: 27_020, protocol: "udp" },
		]);
	});

	test("GS_WAKER_SERVER_ID is optional and numeric", () => {
		const base = {
			GS_AGENT_TOKEN: "x".repeat(32),
			GS_CONTROL_PLANE_URL: "https://api.example.com",
			GS_GAME_ID: "minecraft-java",
			GS_LOCATION: "fsn1",
			GS_PLAN_ID: "spark",
			GS_RUNNING: "false",
			GS_SERVER_ID: "abc",
			GS_SLUG: "abc-123",
		};
		expect(GameServerStackEnvSchema.safeParse(base).success).toBe(true);
		expect(
			GameServerStackEnvSchema.safeParse({
				...base,
				GS_WAKER_SERVER_ID: "123456",
			}).success
		).toBe(true);
		expect(
			GameServerStackEnvSchema.safeParse({
				...base,
				GS_WAKER_SERVER_ID: "srv-1",
			}).success
		).toBe(false);
		for (const id of ["0", "0123", ""]) {
			expect(
				GameServerStackEnvSchema.safeParse({ ...base, GS_WAKER_SERVER_ID: id })
					.success
			).toBe(false);
		}
	});

	test("wakerNodeToken is bound to location and server id", () => {
		const master = "m".repeat(40);
		const token = wakerNodeToken(master, "fsn1", 4242);
		expect(token).toHaveLength(43);
		expect(token).toBe(wakerNodeToken(master, "fsn1", "4242"));
		expect(token).not.toBe(wakerNodeToken(master, "nbg1", 4242));
		expect(token).not.toBe(wakerNodeToken(master, "fsn1", 4243));
		expect(token).not.toBe(master);
	});
});
