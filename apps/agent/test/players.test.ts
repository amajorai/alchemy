import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PlayersSnapshot } from "@alchemy/shared/players";
import type { GameRuntimeConfig, PowerState } from "@alchemy/shared/protocol";
import { ConsoleBuffer } from "../src/console";
import { detectFlavor, FakeRoster, tokenize } from "../src/dev/fake-players";
import { PlayerTracker, snapshotSignature } from "../src/players";
import {
	listReplyVerdict,
	mergeStatusRows,
	parseDuration,
	parseListReply,
	parseStatus,
	playersFromStatus,
	statusReplyVerdict,
	stripFormatting,
} from "../src/players-parse";
import type { RuntimeExecResult } from "../src/runtime/types";
import { tempDir } from "./helpers";

const FIXTURES = join(import.meta.dir, "fixtures");
const fixture = async (name: string) =>
	(await readFile(join(FIXTURES, name), "utf8")).split("\n");
const UUID_PATTERN = /^[0-9a-f-]{36}$/;
const STEAM_ID3 = /^\[U:1:\d+\]$/;
const UUID_A = "069a79f4-44e9-4726-a5be-fca90e38aaf5";
const UUID_B = "853c80ef-3c37-49fd-aa49-938b674adae6";

describe("minecraft list parsing", () => {
	test("vanilla `list uuids` with a Paper log prefix and colors", () => {
		const reply = parseListReply([
			`[12:00:01 INFO]: There are 2 of a max of 20 players online: §aNotch§r (${UUID_A}), jeb_ (${UUID_B.toUpperCase()})`,
		]);
		expect(reply).toEqual({
			max: 20,
			online: 2,
			players: [
				expect.objectContaining({ name: "Notch", uuid: UUID_A }),
				expect.objectContaining({ name: "jeb_", uuid: UUID_B }),
			],
		});
	});

	test("empty server and plain names", () => {
		expect(
			parseListReply([
				"[Server thread/INFO]: There are 0 of a max of 10 players online: ",
			])
		).toEqual({ max: 10, online: 0, players: [] });
		expect(
			parseListReply(["There are 1 of a max of 8 players online: Steve"])
				?.players[0]
		).toMatchObject({ name: "Steve", uuid: null });
	});

	test("two-line Bukkit/Bedrock form", () => {
		const reply = parseListReply([
			"[2026-10-23 12:00:00:000 INFO] There are 2/10 players online:",
			"Steve Builder, Alex",
		]);
		expect(reply?.online).toBe(2);
		expect(reply?.max).toBe(10);
		expect(reply?.players.map((p) => p.name)).toEqual([
			"Steve Builder",
			"Alex",
		]);
		expect(parseListReply(["Unknown command"])).toBeNull();
	});

	test("capture verdicts", () => {
		expect(listReplyVerdict("random log line", [])).toBe("ignore");
		expect(
			listReplyVerdict("There are 0 of a max of 20 players online: ", [])
		).toBe("done");
		expect(listReplyVerdict("There are 0/10 players online:", [])).toBe("done");
		expect(listReplyVerdict("There are 1/10 players online:", [])).toBe("take");
		expect(listReplyVerdict("Steve", ["header"])).toBe("done");
	});

	test("strips ANSI escapes", () => {
		expect(stripFormatting("\u001b[32mhello\u001b[0m §lworld")).toBe(
			"hello world"
		);
	});
});

describe("source status parsing", () => {
	test("TF2 format", async () => {
		const report = parseStatus(await fixture("status-tf2.txt"));
		expect(report).toMatchObject({ bots: 2, humans: 3, max: 32 });
		expect(report.rows).toHaveLength(5);
		expect(report.rows.filter((r) => r.bot).map((r) => r.name)).toEqual([
			"SourceTV",
			"Bot01",
		]);
		expect(report.rows[1]).toEqual({
			bot: false,
			connectedSeconds: 3932,
			name: "Heavy Weapons Guy",
			pingMs: 45,
			steamId: "[U:1:12345678]",
			userId: 3,
		});
		expect(report.rows[2]).toMatchObject({
			connectedSeconds: 187,
			name: "pyro_main",
			pingMs: 112,
		});
		expect(report.rows[4]?.name).toBe("ünïcode ☃");
	});

	test("CS2 format", async () => {
		const report = parseStatus(await fixture("status-cs2.txt"));
		expect(report).toMatchObject({ bots: 1, humans: 2, max: 16 });
		expect(report.rows).toEqual([
			{
				bot: false,
				connectedSeconds: 332,
				name: "Player One",
				pingMs: 45,
				steamId: null,
				userId: 2,
			},
			{
				bot: true,
				connectedSeconds: null,
				name: "Bot Kevin",
				pingMs: null,
				steamId: null,
				userId: 3,
			},
			{
				bot: false,
				connectedSeconds: 41,
				name: "it's me",
				pingMs: 88,
				steamId: null,
				userId: 4,
			},
		]);
	});

	test("CS:GO-style rows with a slot column", async () => {
		const report = parseStatus(await fixture("status-csgo.txt"));
		expect(report.max).toBe(20);
		expect(report.rows).toEqual([
			{
				bot: false,
				connectedSeconds: 754,
				name: "Ace",
				pingMs: 30,
				steamId: "STEAM_1:0:123456",
				userId: 2,
			},
			expect.objectContaining({ bot: true, name: "Bot Joe", userId: 3 }),
		]);
	});

	test("capture takes the whole block and nothing before it", async () => {
		for (const name of ["status-tf2.txt", "status-cs2.txt"]) {
			const lines = (await fixture(name)).filter((l) => l !== "");
			const taken: string[] = [];
			expect(statusReplyVerdict("L 10/23/2026 - 12:00:00: map", taken)).toBe(
				"ignore"
			);
			for (const line of lines) {
				const verdict = statusReplyVerdict(line, taken);
				expect(verdict).not.toBe("ignore");
				taken.push(line);
			}
		}
		expect(statusReplyVerdict("#end", ["Server:  Running"])).toBe("done");
	});

	test("merge with A2S players and status-only fallback", async () => {
		const { rows } = parseStatus(await fixture("status-tf2.txt"));
		const a2s = ["Heavy Weapons Guy", "Bot01", "stranger"].map((name) => ({
			durationSeconds: 10,
			name,
			pingMs: null,
			score: 3,
			steamId: null,
			userId: null,
			uuid: null,
		}));
		const merged = mergeStatusRows(a2s, rows);
		expect(merged.map((p) => p.name)).toEqual([
			"Heavy Weapons Guy",
			"stranger",
		]);
		expect(merged[0]).toMatchObject({
			pingMs: 45,
			score: 3,
			steamId: "[U:1:12345678]",
			userId: 3,
		});
		expect(playersFromStatus(rows).map((p) => p.userId)).toEqual([3, 5, 7]);
	});

	test("durations", () => {
		expect(parseDuration("00:12")).toBe(12);
		expect(parseDuration("1:00:00")).toBe(3600);
		expect(parseDuration("BOT")).toBeNull();
	});
});

describe("console captures", () => {
	test("hidden replies stay out of the console unless a user typed", async () => {
		const emitted: string[] = [];
		const buffer = new ConsoleBuffer((lines) => emitted.push(...lines));
		const reply = buffer.waitForLines({
			accept: listReplyVerdict,
			hide: true,
			timeoutMs: 1000,
		});
		buffer.push("unrelated");
		buffer.push("There are 1/5 players online:");
		buffer.push("Steve");
		expect(await reply).toEqual(["There are 1/5 players online:", "Steve"]);
		buffer.push("after");
		buffer.flush();
		expect(emitted).toEqual(["unrelated", "after"]);
		expect(buffer.history(10)).toEqual(["unrelated", "after"]);

		const revealed = buffer.waitForLines({
			accept: listReplyVerdict,
			hide: true,
			timeoutMs: 1000,
		});
		buffer.noteUserInput();
		buffer.push("There are 0/5 players online:");
		expect(await revealed).toHaveLength(1);
		expect(buffer.history(1)).toEqual(["There are 0/5 players online:"]);
	});

	test("idle window, timeout and abort", async () => {
		const buffer = new ConsoleBuffer(() => undefined);
		const idle = buffer.waitForLines({
			accept: () => "take",
			idleMs: 30,
			timeoutMs: 5000,
		});
		buffer.push("a");
		buffer.push("b");
		expect(await idle).toEqual(["a", "b"]);
		const started = Date.now();
		expect(
			await buffer.waitForLines({ accept: () => "take", timeoutMs: 40 })
		).toEqual([]);
		expect(Date.now() - started).toBeGreaterThanOrEqual(30);
		const abort = new AbortController();
		const aborted = buffer.waitForLines({
			accept: () => "take",
			signal: abort.signal,
			timeoutMs: 5000,
		});
		abort.abort();
		expect(await aborted).toEqual([]);
	});
});

function config(gameId: string, query: GameRuntimeConfig["query"]) {
	return {
		autoStart: true,
		container: { capAdd: ["CHOWN"], pidsLimit: 2048 },
		cpuLimit: 1,
		dataMountPath: "/data",
		env: {},
		fileOwner: "1000:1000",
		gameId,
		image: "x",
		memoryLimitMb: 1024,
		ports: [{ port: 1, protocol: "tcp" as const, public: true }],
		query,
		startedPattern: "",
		stopCommand: "stop",
	} satisfies GameRuntimeConfig;
}

/** A game whose console is driven by a FakeRoster (like fake-game.ts). */
function fakeGame(roster: FakeRoster) {
	const consoleBuffer = new ConsoleBuffer(() => undefined);
	const sent: { command: string; internal: boolean }[] = [];
	const game = {
		console: consoleBuffer,
		sendCommand: (command: string, options?: { internal?: boolean }) => {
			sent.push({ command, internal: options?.internal === true });
			queueMicrotask(() => {
				for (const line of roster.handle(command) ?? []) {
					consoleBuffer.push(line.text);
				}
			});
			return Promise.resolve();
		},
		state: "running" as PowerState,
	};
	return { game, sent };
}

describe("PlayerTracker", () => {
	let dir = "";
	let cleanup: () => Promise<void> = async () => undefined;
	beforeEach(async () => {
		({ cleanup, dir } = await tempDir());
	});
	afterEach(() => cleanup());

	const processRuntime = {
		exec: (): Promise<RuntimeExecResult> =>
			Promise.reject(new Error("unsupported")),
		kind: "process" as const,
	};

	test("java over the console (process runtime), hidden, cached, events on change", async () => {
		const roster = new FakeRoster({ dir, flavor: "java", maxPlayers: 20 });
		roster.load();
		const { game, sent } = fakeGame(roster);
		const events: PlayersSnapshot[] = [];
		const tracker = new PlayerTracker({
			cacheMs: 0,
			config: () => config("minecraft-java", "minecraft"),
			emit: (snapshot) => events.push(snapshot),
			game,
			runtime: processRuntime,
		});
		const empty = await tracker.list();
		expect(empty).toMatchObject({
			max: 20,
			online: 0,
			players: [],
			source: "console",
			supported: true,
		});
		expect(sent).toEqual([{ command: "list uuids", internal: true }]);
		roster.handle("join Steve");
		roster.handle("join Alex");
		const two = await tracker.list();
		expect(two.online).toBe(2);
		expect(two.players.map((p) => p.name)).toEqual(["Steve", "Alex"]);
		expect(two.players[0]?.uuid).toMatch(UUID_PATTERN);
		await tracker.list();
		// One event per distinct list, none for the unchanged third poll.
		expect(events.map((e) => e.online)).toEqual([0, 2]);
		expect(game.console.history(10)).toEqual([]);

		game.state = "stopped";
		expect(await tracker.list()).toMatchObject({
			source: "none",
			supported: false,
		});
		expect(events).toHaveLength(3);
	});

	test("java prefers rcon-cli in docker and falls back to the console", async () => {
		const roster = new FakeRoster({ dir, flavor: "java", maxPlayers: 5 });
		roster.load();
		const { game, sent } = fakeGame(roster);
		const calls: string[][] = [];
		let rconWorks = true;
		const tracker = new PlayerTracker({
			cacheMs: 0,
			config: () => config("minecraft-java", "minecraft"),
			emit: () => undefined,
			game,
			runtime: {
				exec: (args) => {
					calls.push(args);
					return Promise.resolve(
						rconWorks
							? {
									code: 0,
									stderr: "",
									stdout: `There are 1 of a max of 5 players online: Notch (${UUID_A})\n`,
								}
							: { code: 1, stderr: "connection refused", stdout: "" }
					);
				},
				kind: "docker",
			},
		});
		expect(await tracker.list()).toMatchObject({
			online: 1,
			players: [{ name: "Notch", uuid: UUID_A }],
			source: "rcon",
		});
		expect(calls).toEqual([
			["rcon-cli", "--host", "127.0.0.1", "list", "uuids"],
		]);
		expect(sent).toEqual([]);
		rconWorks = false;
		expect((await tracker.list()).source).toBe("console");
		expect(sent).toHaveLength(1);
	});

	test("bedrock two-line list", async () => {
		const roster = new FakeRoster({ dir, flavor: "bedrock", maxPlayers: 10 });
		roster.load();
		roster.handle("join Steve Builder");
		const { game } = fakeGame(roster);
		const tracker = new PlayerTracker({
			config: () => config("minecraft-bedrock", "none"),
			emit: () => undefined,
			game,
			runtime: processRuntime,
		});
		const snapshot = await tracker.list();
		expect(snapshot).toMatchObject({ max: 10, online: 1, source: "console" });
		expect(snapshot.players[0]?.name).toBe("Steve Builder");
	});

	for (const flavor of ["tf2", "cs2"] as const) {
		test(`${flavor} from console status when there is no A2S`, async () => {
			const roster = new FakeRoster({ dir, flavor, maxPlayers: 24 });
			roster.load();
			roster.handle("join Medic");
			roster.handle('join "Scout Two"');
			const { game, sent } = fakeGame(roster);
			const tracker = new PlayerTracker({
				config: () => config(flavor, "minecraft"),
				emit: () => undefined,
				game,
				runtime: processRuntime,
			});
			const snapshot = await tracker.list();
			expect(sent.map((s) => s.command)).toEqual(["status"]);
			expect(snapshot).toMatchObject({
				max: 24,
				online: 2,
				source: "console",
				supported: true,
			});
			expect(snapshot.players.map((p) => [p.name, p.userId])).toEqual([
				["Medic", 2],
				["Scout Two", 3],
			]);
			if (flavor === "tf2") {
				expect(snapshot.players[0]?.steamId).toMatch(STEAM_ID3);
			}
			expect(game.console.history(50)).toEqual([]);
		});
	}

	test("no reply means unsupported; unknown games are unsupported", async () => {
		const consoleBuffer = new ConsoleBuffer(() => undefined);
		const game = {
			console: consoleBuffer,
			sendCommand: () => Promise.reject(new Error("not running")),
			state: "running" as PowerState,
		};
		const tracker = new PlayerTracker({
			config: () => config("minecraft-java", "minecraft"),
			emit: () => undefined,
			game,
			runtime: processRuntime,
		});
		expect((await tracker.list()).supported).toBe(false);
		const other = new PlayerTracker({
			config: () => config("factorio", "none"),
			emit: () => undefined,
			game,
			runtime: processRuntime,
		});
		expect(await other.list()).toMatchObject({
			source: "none",
			supported: false,
		});
	});

	test("signature ignores order and fetch time", () => {
		const base = {
			fetchedAt: 1,
			max: 5,
			online: 2,
			source: "console" as const,
			supported: true,
		};
		const player = (name: string) => ({
			durationSeconds: null,
			name,
			pingMs: null,
			score: null,
			steamId: null,
			userId: null,
			uuid: null,
		});
		expect(
			snapshotSignature({ ...base, players: [player("a"), player("b")] })
		).toBe(
			snapshotSignature({
				...base,
				fetchedAt: 2,
				players: [player("b"), player("a")],
			})
		);
	});
});

describe("fake game roster", () => {
	let dir = "";
	let cleanup: () => Promise<void> = async () => undefined;
	beforeEach(async () => {
		({ cleanup, dir } = await tempDir());
	});
	afterEach(() => cleanup());

	test("flavor detection and tokenizing", () => {
		expect(detectFlavor({ FAKE_GAME_FLAVOR: "CS2" })).toBe("cs2");
		expect(detectFlavor({ CS2_SERVERNAME: "x" })).toBe("cs2");
		expect(detectFlavor({ SRCDS_HOSTNAME: "x" })).toBe("tf2");
		expect(detectFlavor({ SERVER_NAME: "x" })).toBe("bedrock");
		expect(detectFlavor({ MOTD: "x", TYPE: "PAPER" })).toBe("java");
		expect(tokenize('kick "Steve Builder" bye now')).toEqual([
			"kick",
			"Steve Builder",
			"bye",
			"now",
		]);
	});

	test("java management commands persist the list files", async () => {
		const roster = new FakeRoster({ dir, flavor: "java", maxPlayers: 20 });
		roster.load();
		roster.handle("join Griefer");
		expect(roster.handle("ban Griefer being rude")?.[0]?.text).toBe(
			"Banned Griefer: being rude"
		);
		expect(roster.online).toEqual([]);
		expect(roster.handle("join Griefer")?.[0]?.text).toContain("banned");
		const banned = JSON.parse(
			await readFile(join(dir, "banned-players.json"), "utf8")
		);
		expect(banned[0]).toMatchObject({ name: "Griefer", reason: "being rude" });
		roster.handle("pardon Griefer");
		roster.handle("op Admin");
		roster.handle("whitelist add Friend");
		const ops = JSON.parse(await readFile(join(dir, "ops.json"), "utf8"));
		expect(ops[0]).toMatchObject({ level: 4, name: "Admin" });
		const whitelist = JSON.parse(
			await readFile(join(dir, "whitelist.json"), "utf8")
		);
		expect(whitelist).toEqual([{ name: "Friend", uuid: expect.any(String) }]);
		roster.handle("deop Admin");
		expect(JSON.parse(await readFile(join(dir, "ops.json"), "utf8"))).toEqual(
			[]
		);
		roster.handle("join Friend");
		expect(roster.handle("kick Friend afk")?.[0]?.text).toBe(
			"Kicked Friend: afk"
		);
		expect(roster.handle("minecraft:list")?.[0]?.text).toBe(
			"There are 0 of a max of 20 players online: "
		);
		expect(roster.handle("say hi")).toBeNull();
	});

	test("source ban list round trip", async () => {
		const roster = new FakeRoster({ dir, flavor: "tf2", maxPlayers: 24 });
		roster.load();
		roster.handle("join Spy");
		const [spy] = roster.online;
		roster.handle(`banid 0 ${spy?.userId} kick`);
		roster.handle("writeid");
		expect(roster.online).toEqual([]);
		expect(await readFile(join(dir, "tf/cfg/banned_user.cfg"), "utf8")).toBe(
			`banid 0 ${spy?.steamId}\n`
		);
		const reloaded = new FakeRoster({ dir, flavor: "tf2", maxPlayers: 24 });
		reloaded.load();
		expect(reloaded.handle("listid")?.[1]?.text).toContain(spy?.steamId ?? "");
		reloaded.handle(`removeid ${spy?.steamId}`);
		reloaded.handle("writeid");
		expect(await readFile(join(dir, "tf/cfg/banned_user.cfg"), "utf8")).toBe(
			""
		);
	});
});
