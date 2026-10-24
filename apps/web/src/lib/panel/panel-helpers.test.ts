import { describe, expect, test } from "bun:test";

import type { GameServerDto } from "@alchemy/shared/api";
import type { Stats } from "@alchemy/shared/protocol";

import { stripAnsi } from "./ansi";
import { displayDiskTotal, formatBytes, formatDuration } from "./format";
import {
	connectInstructions,
	quickCommands,
	splitHostPort,
} from "./game-helpers";
import {
	discardPrompt,
	isPlainLeftClick,
	NavigationGuardRegistry,
} from "./navigation-guard";
import {
	basename,
	dirname,
	extension,
	filesHref,
	flagsToMode,
	isArchive,
	isValidMode,
	joinPath,
	languageForPath,
	modeToFlags,
	modeToString,
	normalizePath,
	pathSegments,
	stripArchiveExtension,
	validateFileName,
} from "./paths";
import { appendStats } from "./stats-history";

describe("paths", () => {
	test("normalizePath strips slashes and resolves dots", () => {
		expect(normalizePath("/a//b/./c/")).toBe("a/b/c");
		expect(normalizePath("a/b/../c")).toBe("a/c");
		expect(normalizePath("../../etc")).toBe("etc");
		expect(normalizePath("")).toBe("");
		expect(normalizePath("/")).toBe("");
	});

	test("join/dirname/basename", () => {
		expect(joinPath("", "server.properties")).toBe("server.properties");
		expect(joinPath("world", "", "region")).toBe("world/region");
		expect(dirname("tf/cfg/server.cfg")).toBe("tf/cfg");
		expect(dirname("server.properties")).toBe("");
		expect(basename("tf/cfg/server.cfg")).toBe("server.cfg");
	});

	test("extension and archives", () => {
		expect(extension("world.tar.gz")).toBe("tar.gz");
		expect(extension("Plugin.JAR")).toBe("jar");
		expect(extension(".env")).toBe("");
		expect(isArchive("a.zip")).toBe(true);
		expect(isArchive("a.tgz")).toBe(true);
		expect(isArchive("a.jar")).toBe(false);
		expect(stripArchiveExtension("world.tar.gz")).toBe("world");
		expect(stripArchiveExtension("mods.zip")).toBe("mods");
		expect(stripArchiveExtension("notes.txt")).toBe("notes.txt");
	});

	test("segments", () => {
		expect(pathSegments("a/b")).toEqual([
			{ name: "a", path: "a" },
			{ name: "b", path: "a/b" },
		]);
		expect(pathSegments("")).toEqual([]);
	});

	test("file name validation", () => {
		expect(validateFileName("ok.txt")).toBeNull();
		expect(validateFileName("")).not.toBeNull();
		expect(validateFileName("a/b")).not.toBeNull();
		expect(validateFileName("..")).not.toBeNull();
	});

	test("modes", () => {
		expect(isValidMode("644")).toBe(true);
		expect(isValidMode("0755")).toBe(true);
		expect(isValidMode("888")).toBe(false);
		expect(modeToString("755")).toBe("rwxr-xr-x");
		expect(modeToString("640")).toBe("rw-r-----");
		expect(flagsToMode(modeToFlags("751"))).toBe("751");
	});

	test("languages", () => {
		expect(languageForPath("server.properties")).toBe("ini");
		expect(languageForPath("config.yml")).toBe("yaml");
		expect(languageForPath("ops.json")).toBe("json");
		expect(languageForPath("start.sh")).toBe("shell");
		expect(languageForPath("README")).toBe("plaintext");
	});

	test("filesHref", () => {
		expect(filesHref("/servers/x/files", {})).toBe("/servers/x/files");
		expect(filesHref("/servers/x/files", { edit: "a/b.cfg", path: "a" })).toBe(
			"/servers/x/files?path=a&edit=a%2Fb.cfg"
		);
	});
});

describe("format", () => {
	test("bytes", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(1536)).toBe("1.5 KB");
		expect(formatBytes(5 * 1024 ** 3)).toBe("5 GB");
	});
	test("duration", () => {
		expect(formatDuration(42)).toBe("42s");
		expect(formatDuration(3725)).toBe("1h 2m");
		expect(formatDuration(90_000)).toBe("1d 1h");
	});
});

describe("ansi", () => {
	test("strips colors and OSC links", () => {
		expect(stripAnsi("\u001b[31mred\u001b[0m")).toBe("red");
		expect(stripAnsi("\u001b]8;;http://x\u0007link\u001b]8;;\u0007")).toBe(
			"link"
		);
		expect(stripAnsi("plain")).toBe("plain");
	});
});

const baseStats: Stats = {
	cpuPercent: 50,
	diskTotalBytes: 100,
	diskUsedBytes: 10,
	memoryBytes: 512,
	memoryLimitBytes: 1024,
	netRxBytes: 1000,
	netTxBytes: 500,
	players: { max: 20, online: 3 },
	timestamp: 1000,
	uptimeSeconds: 10,
};

describe("stats history", () => {
	test("derives rates and caps length", () => {
		let history = appendStats([], baseStats, null);
		expect(history[0]?.netRxRate).toBe(0);
		expect(history[0]?.memoryPercent).toBe(50);
		const next = {
			...baseStats,
			netRxBytes: 3000,
			netTxBytes: 1500,
			timestamp: 3000,
		};
		history = appendStats(history, next, baseStats);
		expect(history[1]?.netRxRate).toBe(1000);
		expect(history[1]?.netTxRate).toBe(500);
		// out-of-order sample ignored
		expect(appendStats(history, baseStats, next)).toBe(history);
		let capped = history;
		for (let i = 0; i < 10; i += 1) {
			capped = appendStats(
				capped,
				{ ...baseStats, timestamp: 4000 + i * 1000 },
				null,
				5
			);
		}
		expect(capped.length).toBe(5);
	});

	test("counter reset yields zero rate", () => {
		const history = appendStats(
			[],
			{ ...baseStats, netRxBytes: 10, timestamp: 2000 },
			baseStats
		);
		expect(history[0]?.netRxRate).toBe(0);
	});
});

function server(partial: Partial<GameServerDto>): GameServerDto {
	return {
		agentConnected: true,
		autoHibernate: { enabled: true, idleMinutes: 15 },
		billing: { currentPeriodEnd: null, mode: "free", subscriptionId: null },
		connectAddress: "1.2.3.4:27015",
		createdAt: "2026-01-01T00:00:00.000Z",
		gameId: "tf2",
		hostname: null,
		id: "s1",
		ipv4: "1.2.3.4",
		ipv6: null,
		lastSeenAt: null,
		location: "fsn1",
		name: "Test",
		planId: "blaze",
		powerState: "running",
		slug: "abc123",
		status: "active",
		statusMessage: null,
		updatedAt: "2026-01-01T00:00:00.000Z",
		variables: {},
		...partial,
	};
}

describe("game helpers", () => {
	test("source games get a connect command and steam link", () => {
		const info = connectInstructions(server({ gameId: "cs2" }));
		expect(info.copyValue).toBe("connect 1.2.3.4:27015");
		expect(info.joinUrl).toBe("steam://connect/1.2.3.4:27015");
	});
	test("minecraft copies the bare address", () => {
		const info = connectInstructions(
			server({
				connectAddress: "mc.example.com:25565",
				gameId: "minecraft-java",
			})
		);
		expect(info.copyValue).toBe("mc.example.com:25565");
		expect(info.joinUrl).toBeNull();
	});
	test("no address yet", () => {
		expect(
			connectInstructions(server({ connectAddress: null })).copyValue
		).toBeNull();
	});
	test("host/port parsing", () => {
		expect(splitHostPort("a.b:1")).toEqual(["a.b", "1"]);
		expect(splitHostPort("[::1]:19132")).toEqual(["::1", "19132"]);
		expect(splitHostPort("host")).toEqual(["host", undefined]);
	});
	test("quick commands per game", () => {
		expect(
			quickCommands("minecraft-java").some((c) => c.command === "save-all")
		).toBe(true);
		expect(
			quickCommands("tf2").some((c) => c.command.startsWith("changelevel"))
		).toBe(true);
	});
});

describe("displayDiskTotal", () => {
	const gib = 1024 ** 3;
	test("keeps totals close to the plan volume", () => {
		expect(displayDiskTotal(39 * gib, 40)).toBe(39 * gib);
		expect(displayDiskTotal(44 * gib, 40)).toBe(44 * gib);
	});
	test("caps host-sized totals at the plan volume", () => {
		expect(displayDiskTotal(252 * gib, 40)).toBe(40 * gib);
	});
});

describe("navigation guard registry", () => {
	test("blocks only while a registered guard is dirty", () => {
		const registry = new NavigationGuardRegistry();
		let dirty = false;
		const unregister = registry.register("editor", {
			isDirty: () => dirty,
			label: "server.properties",
		});
		expect(registry.blocking()).toBeNull();
		dirty = true;
		expect(registry.blocking()?.label).toBe("server.properties");
		expect(discardPrompt(registry.dirtyLabels())).toBe(
			"Discard unsaved changes to server.properties?"
		);
		unregister();
		expect(registry.blocking()).toBeNull();
		expect(registry.size).toBe(0);
	});
	test("a stale unregister does not remove a newer guard with the same id", () => {
		const registry = new NavigationGuardRegistry();
		const first = registry.register("editor", {
			isDirty: () => true,
			label: "a",
		});
		registry.register("editor", { isDirty: () => true, label: "b" });
		first();
		expect(registry.blocking()?.label).toBe("b");
		registry.register("other", { isDirty: () => true, label: "c" });
		expect(discardPrompt(registry.dirtyLabels())).toBe(
			"Discard unsaved changes to 2 files?"
		);
	});
	test("modified clicks bypass the guard", () => {
		const click = {
			altKey: false,
			button: 0,
			ctrlKey: false,
			defaultPrevented: false,
			metaKey: false,
			shiftKey: false,
		};
		expect(isPlainLeftClick(click)).toBe(true);
		expect(isPlainLeftClick({ ...click, metaKey: true })).toBe(false);
		expect(isPlainLeftClick({ ...click, button: 1 })).toBe(false);
	});
});
