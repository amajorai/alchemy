/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
	CRASH_BANNER_WINDOW_MS,
	type CrashSummaryDto,
	explainCrashPrompt,
	MAX_CRASH_INCIDENTS_PER_SERVER,
} from "@alchemy/shared/crashes";
import {
	broadcastCommand,
	saveWorldCommand,
} from "@alchemy/shared/schedule-templates";
import {
	CreateScheduleInputSchema,
	MAX_SCHEDULES_PER_SERVER,
} from "@alchemy/shared/schedules";

import { ApiRequestError } from "./api";
import {
	advanceConsoleTotal,
	consoleLogFileName,
	consoleLogText,
	consoleSearchMatcher,
	filterConsoleEntries,
	filterConsoleLines,
	formatLocalEcho,
	historyButtonLabel,
	isConsoleFindShortcut,
	isLocalEcho,
	isValidConsoleSearch,
	mergeConsoleHistory,
	reapplyConsoleSearch,
	searchStatusText,
} from "./panel/console";
import {
	addDismissed,
	assistantAvailable,
	crashActionTarget,
	crashBannerView,
	crashDismissKey,
	crashOccurrencesLabel,
	explainCrashHref,
	parseDismissed,
} from "./panel/crashes";
import {
	editorLine,
	editorReturnDir,
	FILE_SEARCH_OUTDATED_MESSAGE,
	type FileSearchMode,
	fileSearchErrorMessage,
	fileSearchRequest,
	groupSearchMatches,
	highlightSegments,
	rememberFileSearch,
	restoredFileSearch,
	searchResultHref,
} from "./panel/file-search";
import { consoleLineMatches, quickCommands } from "./panel/game-helpers";
import { filesHref, parseLineParam } from "./panel/paths";
import {
	createButtonLabel,
	editorDraftsFromTemplate,
	hibernateLast,
	missingPermissionsReason,
	PartialSaveError,
	remainingDrafts,
	saveSequentially,
	templateContext,
	templateOptions,
} from "./panel/schedule-templates";

const BASE = "/servers/s1";
const NOW = Date.parse("2026-10-25T12:00:00Z");

function crash(overrides: Partial<CrashSummaryDto> = {}): CrashSummaryDto {
	return {
		action: "plan",
		at: new Date(NOW - 2 * 60_000).toISOString(),
		id: "inc1",
		lastAt: new Date(NOW - 2 * 60_000).toISOString(),
		state: "crashed",
		titles: ["Out of memory"],
		...overrides,
	};
}

function banner(
	lastCrash: CrashSummaryDto | null | undefined,
	overrides: Partial<Parameters<typeof crashBannerView>[0]> = {}
) {
	return crashBannerView({
		basePath: BASE,
		dismissed: new Set(),
		gameId: "minecraft-java",
		lastCrash,
		now: NOW,
		powerState: "running",
		...overrides,
	});
}

describe("crash banner view model", () => {
	test("recent crash shows the cause and the plan action", () => {
		const view = banner(crash());
		expect(view?.title).toBe("Crashed 2 minutes ago: Out of memory");
		expect(view?.action).toEqual({
			href: `${BASE}/settings#plan`,
			label: "Change plan",
			permission: "billing",
		});
		expect(view?.detailsHref).toBe(`${BASE}/activity#crashes`);
	});

	test("unknown cause: no action, title without a cause", () => {
		const view = banner(crash({ action: undefined, titles: [] }));
		expect(view?.title).toBe("Crashed 2 minutes ago");
		expect(view?.action).toBeNull();
	});

	test("crash loop wording", () => {
		expect(banner(crash({ state: "crash_loop" }))?.title).toStartWith(
			"Crash loop 2 minutes ago"
		);
	});

	test("window: hidden after CRASH_BANNER_WINDOW_MS unless still crashed", () => {
		const old = crash({
			lastAt: new Date(NOW - CRASH_BANNER_WINDOW_MS - 1000).toISOString(),
		});
		expect(banner(old)).toBeNull();
		expect(banner(old, { powerState: "crashed" })).not.toBeNull();
		const edge = crash({
			lastAt: new Date(NOW - CRASH_BANNER_WINDOW_MS).toISOString(),
		});
		expect(banner(edge)).not.toBeNull();
	});

	test("no lastCrash (older API or none) hides it", () => {
		expect(banner(undefined)).toBeNull();
		expect(banner(null, { powerState: "crashed" })).toBeNull();
	});

	test("dismissal is per incident id", () => {
		expect(banner(crash(), { dismissed: new Set(["inc1"]) })).toBeNull();
		expect(
			banner(crash({ id: "inc2" }), { dismissed: new Set(["inc1"]) })
		).not.toBeNull();
	});

	test("a dismissed crash re-shows when it escalates to a crash loop", () => {
		const loop = crash({ state: "crash_loop" });
		const shown = banner(loop, { dismissed: new Set(["inc1"]) });
		expect(shown).not.toBeNull();
		expect(shown?.loop).toBe(true);
		expect(shown?.dismissKey).toBe("inc1:loop");
		expect(shown?.incidentId).toBe("inc1");
		expect(banner(loop, { dismissed: new Set(["inc1:loop"]) })).toBeNull();
		// Plain crashes keep the bare id, so stored dismissals keep working.
		expect(banner(crash(), { dismissed: new Set(["inc1"]) })).toBeNull();
		expect(crashDismissKey({ id: "inc1", state: "crashed" })).toBe("inc1");
	});

	test("a lastAt ahead of the client clock never reads as the future", () => {
		const ahead = crash({ lastAt: new Date(NOW + 5000).toISOString() });
		const title = banner(ahead)?.title ?? "";
		expect(title).toStartWith("Crashed now");
		expect(title).not.toContain(" in ");
	});

	test("screen-reader title has no ticking relative time", () => {
		const first = banner(crash());
		const later = banner(crash(), { now: NOW + 5 * 60_000 });
		expect(first?.srTitle).toBe("Crashed: Out of memory");
		expect(later?.srTitle).toBe(first?.srTitle);
		expect(later?.title).not.toBe(first?.title);
		expect(banner(crash({ titles: [] }))?.srTitle).toBe("Crashed");
	});

	test("dismissed ids parse defensively and stay capped", () => {
		expect(parseDismissed(null)).toEqual([]);
		expect(parseDismissed("not json")).toEqual([]);
		expect(parseDismissed('["a", 3, "b"]')).toEqual(["a", "b"]);
		let ids: string[] = [];
		for (let i = 0; i < MAX_CRASH_INCIDENTS_PER_SERVER + 5; i += 1) {
			ids = addDismissed(ids, `id${i}`);
		}
		expect(ids).toHaveLength(MAX_CRASH_INCIDENTS_PER_SERVER);
		expect(ids.at(-1)).toBe(`id${MAX_CRASH_INCIDENTS_PER_SERVER + 4}`);
		expect(addDismissed(["a", "b"], "a")).toEqual(["b", "a"]);
	});

	test("action mapping", () => {
		expect(crashActionTarget("version", BASE, "minecraft-java").href).toBe(
			`${BASE}/settings#version`
		);
		expect(crashActionTarget("mods", BASE, "minecraft-java").href).toBe(
			`${BASE}/mods`
		);
		expect(crashActionTarget("ports", BASE, "cs2").href).toBe(
			`${BASE}/settings#ports`
		);
		expect(crashActionTarget("files", BASE, "minecraft-java").href).toBe(
			`${BASE}/worlds`
		);
		expect(crashActionTarget("files", BASE, "tf2").href).toBe(`${BASE}/files`);
		expect(crashActionTarget("settings", BASE, "cs2")).toEqual({
			href: `${BASE}/settings`,
			label: "Open Settings",
			permission: "settings",
		});
	});

	test("explain link carries the shared prompt; hidden only when AI is off", () => {
		const href = explainCrashHref(BASE, "inc9");
		const url = new URL(href, "https://app.test");
		expect(url.pathname).toBe(`${BASE}/assistant`);
		expect(url.searchParams.get("prompt")).toBe(explainCrashPrompt("inc9"));
		expect(assistantAvailable(undefined)).toBe(true);
		expect(assistantAvailable({})).toBe(true);
		expect(assistantAvailable({ assistant: true })).toBe(true);
		expect(assistantAvailable({ assistant: false })).toBe(false);
	});

	test("occurrence label", () => {
		expect(crashOccurrencesLabel("crashed", 1)).toBe("Crash");
		expect(crashOccurrencesLabel("crash_loop", 3)).toBe(
			"Crash loop · 3 crashes"
		);
	});
});

describe("schedule template picker", () => {
	const ctx = templateContext({
		gameId: "minecraft-java",
		offsiteBackups: true,
		planBackupSlots: 10,
		timezone: "Europe/Berlin",
		trial: false,
	});
	const all = () => true;

	test("context maps plan slots and features", () => {
		expect(ctx.backupSlots).toBe(true);
		expect(
			templateContext({
				gameId: "cs2",
				offsiteBackups: true,
				planBackupSlots: 0,
				timezone: "UTC",
				trial: true,
			})
		).toMatchObject({ backupSlots: false, trial: true });
	});

	test("every option prefills valid schedules in the browser zone", () => {
		const options = templateOptions(ctx, all, MAX_SCHEDULES_PER_SERVER);
		expect(options.map((o) => o.template.id)).toContain("save-world");
		let key = 0;
		for (const option of options) {
			expect(option.disabledReason).toBeNull();
			const drafts = editorDraftsFromTemplate(option.drafts, () => {
				key += 1;
				return `k${key}`;
			});
			for (const draft of drafts) {
				expect(draft.timezone).toBe("Europe/Berlin");
				const input = {
					...draft,
					steps: draft.steps.map((item) => item.step),
				};
				expect(CreateScheduleInputSchema.safeParse(input).success).toBe(true);
				expect(new Set(draft.steps.map((s) => s.key)).size).toBe(
					draft.steps.length
				);
			}
		}
	});

	test("daily restart prefill uses the shared broadcast and save commands", () => {
		const option = templateOptions(ctx, all, 5).find(
			(o) => o.template.id === "daily-restart-warnings"
		);
		const [draft] = editorDraftsFromTemplate(option?.drafts ?? [], () => "k");
		const commands = draft?.steps
			.map((item) => item.step)
			.filter((step) => step.type === "command")
			.map((step) => (step.type === "command" ? step.command : ""));
		expect(commands?.[0]).toBe(
			broadcastCommand("minecraft-java", "Server restarting in 15 minutes")
		);
		expect(commands).toContain(saveWorldCommand("minecraft-java") ?? "");
		expect(draft?.steps.at(-1)?.step).toEqual({
			action: "restart",
			type: "power",
		});
	});

	test("missing permissions disable a template with a reason", () => {
		const can = (permission: string) => permission === "schedules";
		const restart = templateOptions(ctx, can, 5).find(
			(o) => o.template.id === "daily-restart-warnings"
		);
		expect(restart?.missing.sort()).toEqual(["console.write", "power"]);
		expect(restart?.disabledReason).toBe(
			"Needs the Run commands and Power permissions"
		);
		expect(missingPermissionsReason(["backups"])).toBe(
			"Needs the Backups permission"
		);
	});

	test("multi-schedule templates need enough free slots", () => {
		const sleep = (remaining: number) =>
			templateOptions(ctx, all, remaining).find(
				(o) => o.template.id === "sleep-overnight"
			);
		expect(sleep(2)?.drafts).toHaveLength(2);
		expect(sleep(2)?.disabledReason).toBeNull();
		expect(sleep(1)?.disabledReason).toBe("Needs 2 free schedule slots");
		expect(sleep(0)?.disabledReason).toBe("No free schedule slots");
		expect(createButtonLabel(2)).toBe("Create 2 schedules");
		expect(createButtonLabel(1)).toBe("Create schedule");
	});

	test("sleep overnight saves the wake before the hibernate", () => {
		const option = templateOptions(ctx, all, 5).find(
			(o) => o.template.id === "sleep-overnight"
		);
		const drafts = editorDraftsFromTemplate(option?.drafts ?? [], () => "k");
		const types = drafts.map((draft) => draft.steps.map((s) => s.step.type));
		const firstHibernate = types.findIndex((t) => t.includes("hibernate"));
		const firstWake = types.findIndex((t) => t.includes("wake"));
		expect(firstWake).toBeGreaterThanOrEqual(0);
		expect(firstHibernate).toBeGreaterThan(firstWake);
		expect(
			hibernateLast([
				{ id: "a", steps: [{ type: "hibernate" as const }] },
				{ id: "b", steps: [{ type: "wake" as const }] },
				{ id: "c", steps: [{ seconds: 5, type: "wait" as const }] },
			]).map((d) => d.id)
		).toEqual(["b", "c", "a"]);
	});

	test("a failing second create leaves only the unsaved draft", async () => {
		const drafts = ["wake", "sleep"];
		const created: string[] = [];
		const run = saveSequentially(
			drafts,
			(name) => {
				if (name === "sleep") {
					return Promise.reject(new Error("409 slot limit"));
				}
				created.push(name);
				return Promise.resolve({ name });
			},
			(saved, failed, cause) =>
				`saved ${saved.length}, ${failed} failed: ${(cause as Error).message}`
		);
		const error = await run.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PartialSaveError);
		const partial = error as PartialSaveError<{ name: string }>;
		expect(partial.saved).toEqual([{ name: "wake" }]);
		expect(partial.message).toBe("saved 1, sleep failed: 409 slot limit");
		expect(remainingDrafts(drafts, partial.saved.length)).toEqual(["sleep"]);
		expect(created).toEqual(["wake"]);
		expect(
			await saveSequentially(
				drafts,
				(n) => Promise.resolve(n),
				() => ""
			)
		).toEqual(drafts);
	});

	test("trials don't get the sleep template", () => {
		const trial = templateContext({
			gameId: "minecraft-java",
			offsiteBackups: false,
			planBackupSlots: 0,
			timezone: "UTC",
			trial: true,
		});
		expect(
			templateOptions(trial, all, 5).some(
				(o) => o.template.id === "sleep-overnight"
			)
		).toBe(false);
	});

	test("quick commands come from the shared helpers", () => {
		for (const gameId of [
			"minecraft-java",
			"minecraft-bedrock",
			"cs2",
			"tf2",
		] as const) {
			const say = quickCommands(gameId).find((c) => c.label === "say");
			expect(say?.command).toBe(broadcastCommand(gameId, "{arg}"));
			const save = saveWorldCommand(gameId);
			expect(quickCommands(gameId).some((c) => c.command === save)).toBe(
				save !== null
			);
		}
	});
});

describe("console filter, search and download", () => {
	test("Minecraft Java patterns", () => {
		const warn = "[12:00:00] [Server thread/WARN]: Can't keep up!";
		const error = "[12:00:00 ERROR]: Could not load plugin";
		const chat = "[12:00:01] [Server thread/INFO]: <Steve> hello";
		const secureChat =
			"[12:00:01] [Server thread/INFO]: [Not Secure] <Alex> hi";
		const say = "[12:00:01] [Server thread/INFO]: [Server] restarting";
		const command =
			"[12:00:02] [Server thread/INFO]: Steve issued server command: /gamemode creative";
		const info = "[12:00:03] [Server thread/INFO]: Done (3.2s)!";
		const gameId = "minecraft-java";
		expect(consoleLineMatches(gameId, "problems", warn)).toBe(true);
		expect(consoleLineMatches(gameId, "problems", error)).toBe(true);
		expect(consoleLineMatches(gameId, "problems", info)).toBe(false);
		expect(consoleLineMatches(gameId, "chat", chat)).toBe(true);
		expect(consoleLineMatches(gameId, "chat", secureChat)).toBe(true);
		expect(consoleLineMatches(gameId, "chat", say)).toBe(true);
		expect(consoleLineMatches(gameId, "chat", info)).toBe(false);
		expect(consoleLineMatches(gameId, "commands", command)).toBe(true);
		expect(consoleLineMatches(gameId, "commands", "> list")).toBe(true);
		expect(consoleLineMatches(gameId, "commands", info)).toBe(false);
		expect(consoleLineMatches(gameId, "all", info)).toBe(true);
	});

	test("Bedrock patterns", () => {
		const gameId = "minecraft-bedrock";
		expect(
			consoleLineMatches(
				gameId,
				"problems",
				"[2026-10-25 12:00:00:000 ERROR] Failed to load level"
			)
		).toBe(true);
		expect(
			consoleLineMatches(
				gameId,
				"problems",
				"[2026-10-25 12:00:00:000 INFO] Server started."
			)
		).toBe(false);
		expect(consoleLineMatches(gameId, "commands", "> list")).toBe(true);
	});

	test("Source patterns", () => {
		for (const gameId of ["cs2", "tf2"] as const) {
			expect(
				consoleLineMatches(
					gameId,
					"chat",
					'L 10/25/2026 - 12:00:00: "Gabe<2><[U:1:123]><Red>" say "gg"'
				)
			).toBe(true);
			expect(consoleLineMatches(gameId, "chat", "Console: hello")).toBe(true);
			expect(
				consoleLineMatches(gameId, "problems", "Warning: Unknown command")
			).toBe(true);
			expect(
				consoleLineMatches(
					gameId,
					"commands",
					'rcon from "1.2.3.4:5000": command "status"'
				)
			).toBe(true);
			expect(consoleLineMatches(gameId, "chat", "Map: de_dust2")).toBe(false);
		}
	});

	test("filterConsoleLines strips ANSI and combines level and search", () => {
		const lines = [
			"\u001b[33m[12:00:00] [Server thread/WARN]: Can't keep up!\u001b[0m",
			"[12:00:01] [Server thread/INFO]: <Steve> warn me",
			"",
		];
		expect(filterConsoleLines(lines, "minecraft-java", "problems")).toEqual([
			"[12:00:00] [Server thread/WARN]: Can't keep up!",
		]);
		const matcher = consoleSearchMatcher("WARN", {
			caseSensitive: false,
			regex: false,
		});
		expect(filterConsoleLines(lines, "minecraft-java", "all", matcher)).toEqual(
			[
				"[12:00:00] [Server thread/WARN]: Can't keep up!",
				"[12:00:01] [Server thread/INFO]: <Steve> warn me",
			]
		);
	});

	test("filtered entries keep their ids when a full buffer evicts", () => {
		const CAPACITY = 5000;
		const buffer = Array.from(
			{ length: CAPACITY },
			(_, i) =>
				`[12:00:00] [Server thread/${i % 2 ? "INFO" : "ERROR"}]: line ${i}`
		);
		let total = advanceConsoleTotal(0, { lines: buffer, type: "reset" });
		const before = filterConsoleEntries(
			buffer,
			"minecraft-java",
			"problems",
			null,
			total - buffer.length
		);
		const added = "[12:00:01] [Server thread/ERROR]: new failure";
		total = advanceConsoleTotal(total, { lines: [added], type: "append" });
		const next = [...buffer.slice(1), added];
		const base = total - next.length;
		const after = filterConsoleEntries(
			next,
			"minecraft-java",
			"problems",
			null,
			base
		);
		// Same filtered length: one matching line evicted, one appended.
		expect(after).toHaveLength(before.length);
		const beforeIds = new Map(before.map((e) => [e.id, e.text]));
		for (const entry of after.slice(0, -1)) {
			expect(beforeIds.get(entry.id)).toBe(entry.text);
		}
		expect(after.at(-1)).toEqual({ id: CAPACITY, text: added });
		expect(after.at(-1)?.id).toBe(base + next.length - 1);
		expect(before[0]?.id).toBe(0);
		expect(after[0]?.id).toBe(2);
	});

	test("Ctrl+F on Windows/Linux, Cmd+F only on Apple platforms", () => {
		const key = (overrides: Partial<KeyboardEvent>) => ({
			altKey: false,
			ctrlKey: false,
			key: "f",
			metaKey: false,
			...overrides,
		});
		expect(isConsoleFindShortcut(key({ ctrlKey: true }), "Win32")).toBe(true);
		expect(isConsoleFindShortcut(key({ ctrlKey: true }), "Linux x86_64")).toBe(
			true
		);
		expect(isConsoleFindShortcut(key({ metaKey: true }), "MacIntel")).toBe(
			true
		);
		// Ctrl+F stays emacs "cursor forward" on macOS.
		expect(isConsoleFindShortcut(key({ ctrlKey: true }), "MacIntel")).toBe(
			false
		);
		expect(
			isConsoleFindShortcut(key({ altKey: true, ctrlKey: true }), "Win32")
		).toBe(false);
		expect(
			isConsoleFindShortcut(key({ ctrlKey: true, key: "g" }), "Win32")
		).toBe(false);
	});

	test("a remounted terminal re-runs the open search", () => {
		const calls: unknown[][] = [];
		const controller = {
			findNext: (...args: unknown[]) => {
				calls.push(args);
				return true;
			},
		};
		const query = { caseSensitive: false, regex: false, term: "WARN" };
		expect(reapplyConsoleSearch(null, true, query)).toBe(false);
		expect(reapplyConsoleSearch(controller, true, query)).toBe(true);
		expect(calls).toEqual([[query, true]]);
		expect(reapplyConsoleSearch(controller, false, query)).toBe(false);
		expect(reapplyConsoleSearch(controller, true, { ...query, term: "" })).toBe(
			false
		);
		expect(
			reapplyConsoleSearch(controller, true, {
				...query,
				regex: true,
				term: "(",
			})
		).toBe(false);
		expect(calls).toHaveLength(1);
	});

	test("history button stays labelled after loading", () => {
		expect(historyButtonLabel("idle")).toBe("Load more history");
		expect(historyButtonLabel("loading")).toBe("Load more history");
		expect(historyButtonLabel("loaded")).toBe("History loaded");
	});

	test("search matcher: literal, case, regex, invalid", () => {
		const literal = consoleSearchMatcher("a.b", {
			caseSensitive: false,
			regex: false,
		});
		expect(literal?.("xa.by")).toBe(true);
		expect(literal?.("xaxby")).toBe(false);
		const cased = consoleSearchMatcher("Steve", {
			caseSensitive: true,
			regex: false,
		});
		expect(cased?.("steve")).toBe(false);
		const regex = consoleSearchMatcher("^\\[\\d+", {
			caseSensitive: false,
			regex: true,
		});
		expect(regex?.("[12:00]")).toBe(true);
		expect(
			consoleSearchMatcher("(", { caseSensitive: false, regex: true })
		).toBe(null);
		expect(
			isValidConsoleSearch("(", { caseSensitive: false, regex: true })
		).toBe(false);
		expect(
			isValidConsoleSearch("(", { caseSensitive: false, regex: false })
		).toBe(true);
	});

	test("search status text", () => {
		expect(searchStatusText("", true, null, null)).toBe("");
		expect(searchStatusText("x", false, null, null)).toBe("Invalid pattern");
		expect(searchStatusText("x", true, { count: 0, index: -1 }, null)).toBe(
			"No matches"
		);
		expect(searchStatusText("x", true, { count: 12, index: 2 }, null)).toBe(
			"3 of 12"
		);
		expect(searchStatusText("x", true, null, 1)).toBe("1 line");
		expect(searchStatusText("x", true, null, 4)).toBe("4 lines");
	});

	test("log filename and text", () => {
		expect(
			consoleLogFileName("my-server", new Date("2026-10-25T12:34:56.789Z"))
		).toBe("my-server-console-2026-10-25T12-34-56-789Z.log");
		expect(consoleLogText(["\u001b[31mred\u001b[0m", "plain"])).toBe(
			"red\nplain\n"
		);
		expect(consoleLogText([])).toBe("");
	});

	test("history merge: no loss, no duplicates, echoes kept", () => {
		const echo = formatLocalEcho("list");
		expect(isLocalEcho(echo)).toBe(true);
		expect(isLocalEcho("> list")).toBe(false);
		const history = ["a", "b", "c", "d"];
		expect(mergeConsoleHistory(history, ["c", "d", "e"], 100)).toEqual([
			"a",
			"b",
			"c",
			"d",
			"e",
		]);
		expect(mergeConsoleHistory(history, ["c", echo, "d"], 100)).toEqual([
			"a",
			"b",
			"c",
			echo,
			"d",
		]);
		// The live buffer lags the history: the socket delivers the rest.
		expect(mergeConsoleHistory(history, ["b", "c"], 100)).toEqual([
			"a",
			"b",
			"c",
		]);
		expect(mergeConsoleHistory(history, [], 100)).toEqual(history);
		expect(mergeConsoleHistory(history, ["x", "y"], 100)).toEqual(history);
		expect(mergeConsoleHistory(history, ["d", "e"], 3)).toEqual([
			"c",
			"d",
			"e",
		]);
	});
});

describe("file search", () => {
	test("request: debounced names need 2 chars, Enter searches contents", () => {
		expect(fileSearchRequest("", " ", "name", false)).toBeNull();
		expect(fileSearchRequest("", "a", "name", false)).toBeNull();
		expect(fileSearchRequest("", "a", "content", true)).toEqual({
			caseSensitive: true,
			content: "a",
			root: "/",
		});
		expect(fileSearchRequest("world/", "server", "name", true)).toEqual({
			caseSensitive: false,
			name: "server",
			root: "/world",
		});
	});

	test("results group per file with lines in order (leading slash stripped)", () => {
		const groups = groupSearchMatches([
			{ line: 9, path: "/config/a.yml", preview: "later", size: 10 },
			{ line: 2, path: "/config/a.yml", preview: "early", size: 10 },
			{ path: "/server.properties", size: 5 },
		]);
		expect(groups).toEqual([
			{
				lines: [
					{ line: 2, preview: "early" },
					{ line: 9, preview: "later" },
				],
				path: "config/a.yml",
				size: 10,
			},
			{ lines: [], path: "server.properties", size: 5 },
		]);
	});

	test("result -> editor jump", () => {
		const href = searchResultHref(`${BASE}/files`, "/config/a.yml", 42);
		expect(href).toBe(`${BASE}/files?path=config&edit=config%2Fa.yml&line=42`);
		const url = new URL(href, "https://app.test");
		expect(parseLineParam(url.searchParams.get("line"))).toBe(42);
		expect(searchResultHref(`${BASE}/files`, "/server.properties")).toBe(
			`${BASE}/files?edit=server.properties`
		);
		expect(filesHref("/f", { line: 3, path: "x" })).toBe("/f?path=x");
		expect(parseLineParam("0")).toBeNull();
		expect(parseLineParam("abc")).toBeNull();
		expect(parseLineParam(null)).toBeNull();
		expect(editorLine(42, 10)).toBe(10);
		expect(editorLine(3, 10)).toBe(3);
		expect(editorLine(null, 10)).toBeNull();
		expect(editorLine(3, 0)).toBeNull();
	});

	test("errors: outdated agent message", () => {
		expect(
			fileSearchErrorMessage(
				new ApiRequestError(409, "agent_outdated", "Agent too old")
			)
		).toBe(FILE_SEARCH_OUTDATED_MESSAGE);
		expect(FILE_SEARCH_OUTDATED_MESSAGE).toBe(
			"Search isn't available until the server is updated"
		);
		expect(
			fileSearchErrorMessage(new ApiRequestError(500, "internal", "boom"))
		).toBe("boom");
	});

	test("highlight segments", () => {
		expect(highlightSegments("Level-Name=world", "name")).toEqual([
			{ match: false, text: "Level-" },
			{ match: true, text: "Name" },
			{ match: false, text: "=world" },
		]);
		expect(highlightSegments("abc", "B", true)).toEqual([
			{ match: false, text: "abc" },
		]);
		expect(highlightSegments("abc", "")).toEqual([
			{ match: false, text: "abc" },
		]);
	});
});

describe("file search survives opening a result", () => {
	interface State {
		caseSensitive: boolean;
		mode: FileSearchMode;
		text: string;
	}
	const EMPTY: State = { caseSensitive: false, mode: "name", text: "" };
	const search: State = {
		caseSensitive: false,
		mode: "content",
		text: "max-players",
	};

	test("a search round-trips through the editor", () => {
		const last = rememberFileSearch("", search);
		expect(last).toEqual({ dir: "", state: search });
		// Opening config/server.properties at line 12 from the results, then
		// closing: back to the searched folder, with the search restored.
		const back = editorReturnDir(last, "config/server.properties", "config");
		expect(back).toBe("");
		expect(restoredFileSearch(last, back, EMPTY)).toBe(search);
	});

	test("a cleared search or another folder starts empty", () => {
		expect(rememberFileSearch("", { ...search, text: "  " })).toBeNull();
		const last = rememberFileSearch("plugins", search);
		expect(restoredFileSearch(last, "config", EMPTY)).toBe(EMPTY);
		expect(restoredFileSearch(null, "plugins", EMPTY)).toBe(EMPTY);
		// Without a search, the editor returns to the file's own folder.
		expect(editorReturnDir(null, "config/server.properties", "x")).toBe(
			"config"
		);
		expect(editorReturnDir(null, null, "x")).toBe("x");
	});
});
