/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { BackupRecordDto } from "@alchemy/shared/backups-offsite";
import { GAMES } from "@alchemy/shared/games";
import type { ModpackPreflight } from "@alchemy/shared/modpacks";
import type { InstalledMod } from "@alchemy/shared/mods";
import { MAX_EXTRA_PORTS } from "@alchemy/shared/ports";
import { CreateScheduleInputSchema } from "@alchemy/shared/schedules";
import { stripAnsi } from "./ansi";
import {
	backupActions,
	LEGACY_OFFSITE_SUMMARY,
	mergeBackupRecord,
	mergeLocalBackup,
	normalizeBackups,
	normalizeCreatedBackup,
	removeBackupLocally,
	sortBackups,
} from "./backups";
import { connectView, stripDefaultPort } from "./connect";
import { appendPlainLog, consolePlaceholder, formatLocalEcho } from "./console";
import {
	EMPTY_PROGRESS,
	gettingStartedSteps,
	parseProgress,
	showGettingStarted,
	updateProgress,
} from "./getting-started";
import { jobActionLabel } from "./jobs";
import {
	formatHour,
	hasEnoughSamples,
	hasQuietHoursSchedules,
	latestValue,
	metricsRefetchInterval,
	parseMetricsRange,
	quietHoursSchedules,
	seriesLine,
	seriesPeak,
} from "./metrics";
import {
	canInstallModpack,
	currentModpack,
	diskBar,
	memoryBar,
	modpackSources,
} from "./modpacks";
import {
	installedProjectKeys,
	installedTitle,
	projectKey,
	projectPageUrl,
} from "./mods";
import {
	addCustomPort,
	badgeEmbedCode,
	hasPreset,
	localSubdomainError,
	normalizeSubdomainInput,
	portInputs,
	portsChanged,
	presetsFor,
	publicStatusPath,
	subdomainCheck,
	togglePreset,
} from "./network";
import { stepSummary } from "./schedule-steps";
import {
	asServerType,
	initialVersionChoice,
	needsDowngradeConfirmation,
	sameSelection,
} from "./versions";
import {
	isImportableWorldFile,
	uniqueWorldName,
	uploadedWorldPath,
	worldArchiveExtension,
	worldNameFromFile,
} from "./worlds";

function record(partial: Partial<BackupRecordDto>): BackupRecordDto {
	return {
		createdAt: "2026-10-01T10:00:00.000Z",
		createdBy: null,
		error: null,
		id: "b1",
		localVerifiedAt: "2026-10-01T10:00:00.000Z",
		location: "local",
		name: "Backup",
		remote: null,
		scheduleId: null,
		sha256: null,
		sizeBytes: 100,
		status: "ready",
		...partial,
	};
}

const OFFSITE_ON = {
	enabled: true,
	reason: null,
	retentionDays: 14,
	slots: 2,
	slotsUsed: 0,
} as const;

describe("backups (F2)", () => {
	test("normalizes a v3 body with numeric createdAt", () => {
		const view = normalizeBackups({
			backups: [
				{
					createdAt: Date.parse("2026-10-02T00:00:00.000Z"),
					id: "a",
					name: "A",
					sizeBytes: 5,
					status: "ready",
				},
			],
		});
		expect(view.agentOnline).toBe(true);
		expect(view.offsite).toEqual(LEGACY_OFFSITE_SUMMARY);
		expect(view.backups[0]).toMatchObject({
			createdAt: "2026-10-02T00:00:00.000Z",
			location: "local",
			remote: null,
		});
	});

	test("keeps v4 records, offsite summary and the offline flag", () => {
		const view = normalizeBackups({
			agentOnline: false,
			backups: [
				record({
					id: "r",
					location: "remote",
					remote: { expiresAt: null, uploadedAt: "2026-10-01T11:00:00.000Z" },
				}),
			],
			offsite: { ...OFFSITE_ON, slotsUsed: 1 },
		});
		expect(view.agentOnline).toBe(false);
		expect(view.offsite.slotsUsed).toBe(1);
		expect(view.backups[0]?.location).toBe("remote");
		expect(normalizeBackups(null).backups).toEqual([]);
		expect(normalizeCreatedBackup({ id: "x", name: "X" })?.status).toBe(
			"ready"
		);
	});

	test("merges record frames and recounts slots", () => {
		const prev = {
			agentOnline: true,
			backups: [record({ id: "a" })],
			offsite: OFFSITE_ON,
		};
		const uploaded = record({
			id: "a",
			location: "both",
			remote: { expiresAt: null, uploadedAt: "2026-10-01T11:00:00.000Z" },
		});
		const merged = mergeBackupRecord(prev, uploaded);
		expect(merged.found).toBe(true);
		expect(merged.next?.offsite.slotsUsed).toBe(1);
		const added = mergeBackupRecord(merged.next, record({ id: "b" }));
		expect(added.found).toBe(false);
		expect(added.next?.backups.map((b) => b.id)).toEqual(["b", "a"]);
		const deleted = mergeBackupRecord(added.next, uploaded, true);
		expect(deleted.next?.backups.map((b) => b.id)).toEqual(["b"]);
		expect(deleted.next?.offsite.slotsUsed).toBe(0);
		expect(mergeBackupRecord(undefined, uploaded).next).toBeUndefined();
	});

	test("local backup frames keep the offsite copy", () => {
		const prev = {
			agentOnline: true,
			backups: [
				record({
					id: "a",
					location: "both",
					remote: { expiresAt: null, uploadedAt: "2026-10-01T11:00:00.000Z" },
					status: "restoring",
				}),
			],
			offsite: { ...OFFSITE_ON, slotsUsed: 1 },
		};
		const { next } = mergeLocalBackup(prev, {
			createdAt: Date.parse("2026-10-01T10:00:00.000Z"),
			id: "a",
			name: "Backup",
			sizeBytes: 100,
			status: "ready",
		});
		expect(next?.backups[0]?.location).toBe("both");
		expect(next?.backups[0]?.remote).not.toBeNull();
		expect(next?.backups[0]?.status).toBe("ready");
	});

	test("deleting one copy keeps the other", () => {
		const both = record({
			location: "both",
			remote: { expiresAt: null, uploadedAt: "2026-10-01T11:00:00.000Z" },
		});
		const prev = {
			agentOnline: true,
			backups: [both],
			offsite: { ...OFFSITE_ON, slotsUsed: 1 },
		};
		expect(removeBackupLocally(prev, "b1", "local")?.backups[0]?.location).toBe(
			"remote"
		);
		const remoteGone = removeBackupLocally(prev, "b1", "remote");
		expect(remoteGone?.backups[0]?.location).toBe("local");
		expect(remoteGone?.offsite.slotsUsed).toBe(0);
		expect(removeBackupLocally(prev, "b1", "all")?.backups).toEqual([]);
	});

	test("row actions follow agent, feature and slots", () => {
		const view = { agentOnline: true, offsite: OFFSITE_ON };
		expect(backupActions(record({}), view)).toEqual({
			copyOffsite: true,
			download: false,
			restore: true,
		});
		const remote = record({
			location: "remote",
			remote: { expiresAt: null, uploadedAt: "2026-10-01T11:00:00.000Z" },
		});
		expect(backupActions(remote, { ...view, agentOnline: false })).toEqual({
			copyOffsite: false,
			download: true,
			restore: false,
		});
		expect(
			backupActions(record({}), {
				...view,
				offsite: { ...OFFSITE_ON, slotsUsed: 2 },
			}).copyOffsite
		).toBe(false);
		expect(backupActions(record({ status: "creating" }), view).restore).toBe(
			false
		);
	});

	test("sorts newest first", () => {
		const sorted = sortBackups([
			record({ createdAt: "2026-01-01T00:00:00.000Z", id: "old" }),
			record({ createdAt: "2026-05-01T00:00:00.000Z", id: "new" }),
		]);
		expect(sorted.map((b) => b.id)).toEqual(["new", "old"]);
	});
});

describe("console a11y (U5)", () => {
	test("local echo is dimmed and plain once stripped", () => {
		const echo = formatLocalEcho("  say hi ");
		expect(stripAnsi(echo)).toBe("> say hi");
		expect(echo).not.toBe(stripAnsi(echo));
	});

	test("the plain log strips ANSI, drops blanks and caps its length", () => {
		const first = appendPlainLog(
			[],
			["\u001b[32mhello\u001b[0m", "  ", "x"],
			0
		);
		expect(first.lines.map((l) => l.text)).toEqual(["hello", "x"]);
		expect(first.nextId).toBe(2);
		const capped = appendPlainLog(first.lines, ["a", "b"], first.nextId, 3);
		expect(capped.lines.map((l) => l.text)).toEqual(["x", "a", "b"]);
		expect(new Set(capped.lines.map((l) => l.id)).size).toBe(3);
	});

	test("short placeholders", () => {
		expect(consolePlaceholder(false, true)).toBe("Read-only console");
		expect(consolePlaceholder(true, true)).toBe("Enter a command");
		expect(consolePlaceholder(true, false)).toContain("Start the server");
	});
});

describe("connect card (U8)", () => {
	test("hides the default Java port only", () => {
		expect(stripDefaultPort("play.example.com:25565", "minecraft-java")).toBe(
			"play.example.com"
		);
		expect(stripDefaultPort("1.2.3.4:25570", "minecraft-java")).toBe(
			"1.2.3.4:25570"
		);
		expect(stripDefaultPort("[2001:db8::1]:25565", "minecraft-java")).toBe(
			"[2001:db8::1]"
		);
	});

	test("one view per game family", () => {
		expect(connectView({ connectAddress: null, gameId: "tf2" })).toEqual({
			kind: "pending",
		});
		expect(
			connectView({
				connectAddress: "mc.example.com:19132",
				gameId: "minecraft-bedrock",
			})
		).toEqual({ host: "mc.example.com", kind: "fields", port: "19132" });
		expect(
			connectView({
				connectAddress: "mc.example.com",
				gameId: "minecraft-bedrock",
			})
		).toMatchObject({ port: "19132" });
		expect(
			connectView({ connectAddress: "1.2.3.4:27015", gameId: "cs2" })
		).toMatchObject({ command: "connect 1.2.3.4:27015", kind: "command" });
	});
});

describe("getting started (U8)", () => {
	const fresh = {
		backups: 0,
		playersOnline: null,
		progress: EMPTY_PROGRESS,
		schedules: 0,
		server: { powerState: null, status: "provisioning" as const },
	};

	test("checks steps off from live data and remembered progress", () => {
		expect(gettingStartedSteps(fresh).filter((s) => s.done)).toEqual([]);
		const steps = gettingStartedSteps({
			...fresh,
			backups: 1,
			playersOnline: 2,
			server: { powerState: "running", status: "active" },
		});
		expect(steps.filter((s) => !s.done).map((s) => s.id)).toEqual(["schedule"]);
		const remembered = gettingStartedSteps({
			...fresh,
			progress: { ...EMPTY_PROGRESS, copied: true, started: true },
			server: { powerState: "stopped", status: "active" },
		});
		expect(remembered.filter((s) => s.done).map((s) => s.id)).toEqual([
			"deployed",
			"started",
			"address",
		]);
		expect(steps).toHaveLength(6);
	});

	test("hidden once dismissed or complete", () => {
		const steps = gettingStartedSteps(fresh);
		expect(showGettingStarted(steps, EMPTY_PROGRESS)).toBe(true);
		expect(
			showGettingStarted(steps, { ...EMPTY_PROGRESS, dismissed: true })
		).toBe(false);
		expect(
			showGettingStarted(
				steps.map((s) => ({ ...s, done: true })),
				EMPTY_PROGRESS
			)
		).toBe(false);
	});

	test("progress parsing and change detection", () => {
		expect(parseProgress("not json")).toEqual(EMPTY_PROGRESS);
		expect(parseProgress('{"joined":true,"x":1}').joined).toBe(true);
		const same = updateProgress(EMPTY_PROGRESS, { joined: false });
		expect(same).toBe(EMPTY_PROGRESS);
		expect(updateProgress(EMPTY_PROGRESS, { joined: true }).joined).toBe(true);
	});
});

describe("metrics (F11)", () => {
	test("range from the URL with a safe default", () => {
		expect(parseMetricsRange("7d")).toBe("7d");
		expect(parseMetricsRange("2y")).toBe("24h");
		expect(parseMetricsRange(null)).toBe("24h");
	});

	test("refetch interval follows the bucket size, bounded", () => {
		expect(metricsRefetchInterval("1h")).toBe(60_000);
		expect(metricsRefetchInterval("24h")).toBe(5 * 60_000);
		expect(metricsRefetchInterval("30d")).toBe(15 * 60_000);
	});

	test("series lines keep gaps, peak and latest skip nulls", () => {
		const points = [
			{ avg: 1, max: 3, t: "a" },
			{ avg: null, max: null, t: "b" },
			{ avg: 2, max: 5, t: "c" },
			{ avg: null, max: null, t: "d" },
		];
		expect(seriesLine(points, "avg")).toEqual([1, null, 2, null]);
		expect(seriesPeak(points)).toBe(5);
		expect(latestValue(points)).toBe(2);
		expect(latestValue(undefined)).toBeNull();
		expect(hasEnoughSamples(2)).toBe(false);
		expect(hasEnoughSamples(3)).toBe(true);
	});

	test("quiet hours become a valid schedule pair", () => {
		const pair = quietHoursSchedules({
			endHour: 9,
			hours: 7,
			startHour: 2,
			timezone: "Europe/Berlin",
		});
		for (const schedule of pair) {
			expect(CreateScheduleInputSchema.safeParse(schedule).success).toBe(true);
		}
		expect(pair[0].cron).toBe("0 2 * * *");
		expect(pair[0].steps).toEqual([{ type: "hibernate" }]);
		expect(pair[1].steps).toEqual([{ type: "wake" }]);
		expect(hasQuietHoursSchedules([{ name: pair[1].name }])).toBe(false);
		expect(
			hasQuietHoursSchedules([{ name: pair[0].name }, { name: pair[1].name }])
		).toBe(true);
		expect(hasQuietHoursSchedules([{ name: "Nightly restart" }])).toBe(false);
		expect(formatHour(26)).toBe("02:00");
	});
});

describe("network settings (F5/F12/F13)", () => {
	test("subdomain input and local validation", () => {
		expect(normalizeSubdomainInput("My Server!")).toBe("myserver");
		expect(localSubdomainError("ab")).toContain("at least");
		expect(localSubdomainError("-abc")).not.toBeNull();
		expect(localSubdomainError("admin")).toBe("This name is reserved");
		expect(localSubdomainError("mc-ab12cd")).toBe("This name is reserved");
		expect(localSubdomainError("castle")).toBeNull();
	});

	test("availability states", () => {
		expect(subdomainCheck("", null, undefined, false).state).toBe("idle");
		expect(subdomainCheck("castle", "castle", undefined, false).state).toBe(
			"unchanged"
		);
		expect(subdomainCheck("castle", null, undefined, true).state).toBe(
			"checking"
		);
		expect(
			subdomainCheck(
				"castle",
				null,
				{ available: false, hostname: null, label: "other", reason: "taken" },
				false
			).state
		).toBe("checking");
		expect(
			subdomainCheck(
				"castle",
				null,
				{
					available: true,
					hostname: "castle.play.example.com",
					label: "castle",
					reason: null,
				},
				false
			)
		).toEqual({ hostname: "castle.play.example.com", state: "available" });
		expect(
			subdomainCheck(
				"castle",
				null,
				{ available: false, hostname: null, label: "castle", reason: "taken" },
				false
			)
		).toEqual({ message: "Already taken", state: "unavailable" });
	});

	test("presets per game and toggling", () => {
		expect(presetsFor("minecraft-java")).toContain("geyser");
		expect(presetsFor("cs2")).toEqual([]);
		const on = togglePreset([], "geyser", true);
		expect(hasPreset(on, "geyser")).toBe(true);
		expect(togglePreset(on, "geyser", false)).toEqual([]);
	});

	test("custom ports are validated against the game", () => {
		const game = GAMES["minecraft-java"];
		const ok = addCustomPort(game, [], {
			label: "Dynmap",
			port: "8123",
			protocol: "tcp",
		});
		expect(ok.ok).toBe(true);
		expect(
			addCustomPort(game, [], { label: "", port: "2022", protocol: "tcp" })
		).toEqual({ message: "Port 2022 is reserved", ok: false });
		expect(
			addCustomPort(game, [], { label: "", port: "25565", protocol: "udp" }).ok
		).toBe(false);
		expect(
			addCustomPort(game, [], { label: "", port: "80", protocol: "tcp" }).ok
		).toBe(false);
		expect(
			addCustomPort(game, [], { label: "", port: "abc", protocol: "tcp" })
		).toEqual({ message: "Enter a port number", ok: false });
		const full = Array.from({ length: MAX_EXTRA_PORTS }, (_, index) => ({
			label: `p${index}`,
			port: 9000 + index,
			protocol: "tcp" as const,
		}));
		expect(
			addCustomPort(game, full, { label: "", port: "9100", protocol: "tcp" }).ok
		).toBe(false);
	});

	test("dirty check ignores order", () => {
		const saved = [
			{
				label: "Geyser (Bedrock)",
				port: 19_132,
				preset: "geyser" as const,
				protocol: "udp" as const,
			},
			{ label: "Dynmap", port: 8123, preset: null, protocol: "tcp" as const },
		];
		const inputs = portInputs(saved);
		expect(portsChanged(saved, [...inputs].reverse())).toBe(false);
		expect(portsChanged(saved, inputs.slice(1))).toBe(true);
	});

	test("public page path and badge embed code", () => {
		expect(publicStatusPath({ subdomain: null })).toBeNull();
		expect(publicStatusPath({ subdomain: "castle" })).toBe("/s/castle");
		const code = badgeEmbedCode(
			"https://api.example.com/api/public/servers/castle/badge.svg",
			"https://example.com/s/castle",
			'My "Castle" <3'
		);
		expect(code.markdown).toBe(
			"[![My Castle 3 status](https://api.example.com/api/public/servers/castle/badge.svg)](https://example.com/s/castle)"
		);
		expect(code.html).not.toContain("<3");
	});
});

describe("versions (F7)", () => {
	test("types and initial choice", () => {
		expect(asServerType("paper")).toBe("PAPER");
		expect(asServerType("MODRINTH")).toBeNull();
		expect(initialVersionChoice("")).toBe("LATEST");
		expect(initialVersionChoice("latest")).toBe("LATEST");
		expect(initialVersionChoice("snapshot")).toBe("SNAPSHOT");
		expect(initialVersionChoice("1.21.4")).toBe("1.21.4");
	});

	test("downgrades with the 2026 version scheme", () => {
		expect(needsDowngradeConfirmation("26.3", "1.21.11", "26.3")).toBe(true);
		expect(needsDowngradeConfirmation("1.21.11", "26.1", "26.3")).toBe(false);
		expect(needsDowngradeConfirmation("26.3", "LATEST", "26.1")).toBe(true);
		expect(needsDowngradeConfirmation("26.3", "SNAPSHOT", "26.3")).toBe(false);
		expect(needsDowngradeConfirmation(null, "1.18", "26.3")).toBe(false);
	});

	test("unchanged selection", () => {
		expect(
			sameSelection(
				{ configured: "", type: "paper" },
				{ type: "PAPER", version: "LATEST" }
			)
		).toBe(true);
		expect(
			sameSelection(
				{ configured: "1.21.4", type: "PAPER" },
				{ type: "PURPUR", version: "1.21.4" }
			)
		).toBe(false);
	});
});

describe("modpacks and plugin sources (F6)", () => {
	const preflight: ModpackPreflight = {
		disk: { freeBytes: 10 * 1024 ** 3, ok: true, requiredBytes: 2 * 1024 ** 3 },
		memory: {
			availableMb: 4096,
			ok: false,
			recommendedMb: 8192,
			requiredMb: 6144,
			suggestedPlanId: "blaze",
		},
		ok: false,
		version: null,
		warnings: [],
	};

	test("CurseForge only with the platform key", () => {
		expect(modpackSources({ curseforge: false })).toEqual(["modrinth", "ftb"]);
		expect(modpackSources({ curseforge: true })).toContain("curseforge");
	});

	test("reads the current pack from the variables", () => {
		const game = GAMES["minecraft-java"];
		expect(currentModpack(game, {})).toBeNull();
		expect(
			currentModpack(game, { FTB_MODPACK_ID: "79", TYPE: "FTBA" })
		).toEqual({ packId: "79", source: "ftb", versionId: null });
		expect(
			currentModpack(game, {
				CF_FILE_ID: "123",
				CF_SLUG: "all-the-mods-10",
				TYPE: "AUTO_CURSEFORGE",
			})
		).toEqual({
			packId: "all-the-mods-10",
			source: "curseforge",
			versionId: "123",
		});
	});

	test("preflight bars and the install gate", () => {
		const memory = memoryBar(preflight);
		expect(memory.ok).toBe(false);
		expect(memory.percent).toBe(100);
		expect(memory.text).toContain("8 GB (recommended)");
		expect(diskBar(preflight)?.percent).toBe(20);
		expect(
			diskBar({
				...preflight,
				disk: { freeBytes: null, ok: true, requiredBytes: 1 },
			})
		).toBeNull();
		expect(canInstallModpack(preflight, false)).toBe(false);
		expect(canInstallModpack(preflight, true)).toBe(true);
		expect(
			canInstallModpack(
				{ ...preflight, disk: { ...preflight.disk, ok: false } },
				true
			)
		).toBe(false);
	});

	test("project links and installed detection across sources", () => {
		expect(
			projectPageUrl({
				projectId: "EngineHub/WorldEdit",
				slug: "WorldEdit",
				source: "hangar",
			})
		).toBe("https://hangar.papermc.io/EngineHub/WorldEdit");
		expect(
			projectPageUrl({
				projectId: "28140",
				slug: "luckperms",
				source: "spiget",
			})
		).toBe("https://www.spigotmc.org/resources/28140/");
		expect(projectPageUrl({ projectId: "P", slug: "sodium" })).toBe(
			"https://modrinth.com/project/sodium"
		);
		const mod: InstalledMod = {
			disabled: false,
			fileName: "LuckPerms.jar",
			modifiedAt: 0,
			modrinth: null,
			path: "plugins/LuckPerms.jar",
			sizeBytes: 1,
			source: {
				kind: "spiget",
				projectId: "28140",
				title: "LuckPerms",
				versionId: "1",
				versionNumber: "5.4",
			},
		};
		const keys = installedProjectKeys([mod]);
		expect(keys.has(projectKey({ projectId: "28140", source: "spiget" }))).toBe(
			true
		);
		expect(keys.has(projectKey({ projectId: "28140" }))).toBe(false);
		expect(installedTitle(mod)).toBe("LuckPerms");
	});
});

describe("worlds (F8)", () => {
	test("archive extensions, longest first", () => {
		expect(worldArchiveExtension("World.TAR.GZ")).toBe(".tar.gz");
		expect(worldArchiveExtension("world.rar")).toBeNull();
		expect(isImportableWorldFile("a.mcworld", "minecraft-java")).toBe(false);
		expect(isImportableWorldFile("a.mcworld", "minecraft-bedrock")).toBe(true);
		expect(isImportableWorldFile("a.zip", "minecraft-java")).toBe(true);
	});

	test("safe and unique names", () => {
		expect(worldNameFromFile("My World (1).zip")).toBe("My World 1");
		expect(worldNameFromFile("..hidden.tar.gz")).toBe("hidden");
		expect(worldNameFromFile("$$$.zip")).toBe("imported-world");
		expect(uniqueWorldName("world", ["World", "world-2"])).toBe("world-3");
		expect(uniqueWorldName("fresh", ["world"])).toBe("fresh");
		expect(uploadedWorldPath("a.zip", undefined)).toBe("uploads/a.zip");
		expect(uploadedWorldPath("a.zip", ["uploads/a (1).zip"])).toBe(
			"uploads/a (1).zip"
		);
	});
});

describe("labels", () => {
	test("network redeploys read as network updates", () => {
		expect(jobActionLabel({ action: "redeploy", scope: "network" })).toBe(
			"Network update"
		);
		expect(jobActionLabel({ action: "redeploy" })).toBe("Redeploy");
	});

	test("offsite backup steps say so", () => {
		expect(
			stepSummary({ nameTemplate: "Nightly", offsite: true, type: "backup" })
		).toBe('Back up as "Nightly" (+ offsite)');
	});
});
