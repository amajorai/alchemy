/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { GameServerDtoSchema } from "@alchemy/shared/api";
import { CRASH_BANNER_WINDOW_MS } from "@alchemy/shared/crashes";

import {
	consoleFilterSummary,
	filterConsoleLines,
	normalizeConsoleFilter,
} from "../lib/console-filter";
import { crashAge, crashSummaryView } from "../lib/crashes";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const MINUTE_MS = 60_000;
const CRASH_NOTICE_IMPORT =
	/import \{[^}]*\bCrashNotice\b[^}]*\} from "@\/components\/server-notices"/;

function iso(offsetMs: number): string {
	return new Date(NOW - offsetMs).toISOString();
}

describe("crash summary", () => {
	test("shows the titles of a recent crash", () => {
		const view = crashSummaryView(
			{
				lastCrash: {
					action: "plan",
					at: iso(2 * MINUTE_MS),
					id: "c1",
					lastAt: iso(2 * MINUTE_MS),
					state: "crashed",
					titles: ["Out of memory"],
				},
			},
			"running",
			NOW
		);
		expect(view?.title).toBe("Crashed 2 min ago: Out of memory");
		expect(view?.accessibilityLabel).toContain("Likely cause: Out of memory");
	});

	test("crash loops and unknown causes", () => {
		const view = crashSummaryView(
			{
				lastCrash: {
					at: iso(3 * 60 * MINUTE_MS),
					id: "c2",
					lastAt: iso(30 * 1000),
					state: "crash_loop",
					titles: [],
				},
			},
			"crashed",
			NOW
		);
		expect(view?.title).toBe("Crashing repeatedly just now");
		expect(view?.detail).toContain("wasn't recognised");
	});

	test("hidden after the banner window unless still crashed", () => {
		const old = {
			lastCrash: {
				at: iso(CRASH_BANNER_WINDOW_MS + MINUTE_MS),
				id: "c3",
				lastAt: iso(CRASH_BANNER_WINDOW_MS + MINUTE_MS),
				state: "crashed" as const,
				titles: ["Disk full"],
			},
		};
		expect(crashSummaryView(old, "running", NOW)).toBeNull();
		expect(crashSummaryView(old, "crashed", NOW)?.title).toBe(
			"Crashed 6 h ago: Disk full"
		);
	});

	test("absent on older APIs and for members without console.read", () => {
		const dto = GameServerDtoSchema.parse({
			agentConnected: true,
			autoHibernate: { enabled: false, idleMinutes: 30 },
			billing: {
				currentPeriodEnd: null,
				mode: "subscription",
				subscriptionId: null,
			},
			connectAddress: "x",
			createdAt: iso(0),
			gameId: "minecraft-java",
			hostname: "x",
			id: "s1",
			ipv4: null,
			ipv6: null,
			lastSeenAt: null,
			location: "fsn1",
			name: "S",
			planId: "ember",
			powerState: "crashed",
			slug: "s",
			status: "active",
			statusMessage: null,
			updatedAt: iso(0),
			variables: {},
		});
		expect(crashSummaryView(dto, "crashed", NOW)).toBeNull();
		expect(crashSummaryView({ lastCrash: null }, "crashed", NOW)).toBeNull();
	});

	test("age formatting", () => {
		expect(crashAge(NOW, NOW)).toBe("just now");
		expect(crashAge(NOW - 59 * MINUTE_MS, NOW)).toBe("59 min ago");
		expect(crashAge(NOW - 25 * 60 * MINUTE_MS, NOW)).toBe("1 day ago");
		expect(crashAge(NOW - 72 * 60 * MINUTE_MS, NOW)).toBe("3 days ago");
		expect(crashAge(NOW + MINUTE_MS, NOW)).toBe("just now");
	});
});

describe("console filter", () => {
	const lines = [
		{ id: 1, text: "[Server thread/INFO]: Done (3.2s)!" },
		{ id: 2, text: "[Server thread/WARN]: Can't keep up!" },
		{ id: 3, text: "<Steve> hello" },
	];

	test("case-insensitive substring, original order", () => {
		expect(filterConsoleLines(lines, "warn").map((l) => l.id)).toEqual([2]);
		expect(filterConsoleLines(lines, "SERVER").map((l) => l.id)).toEqual([
			1, 2,
		]);
		expect(filterConsoleLines(lines, "nothing")).toEqual([]);
	});

	test("an empty filter shows everything", () => {
		expect(filterConsoleLines(lines, "   ")).toBe(lines);
		expect(consoleFilterSummary(3, 3, "")).toBeNull();
		expect(consoleFilterSummary(1, 3, "warn")).toBe("1 of 3 lines");
		expect(consoleFilterSummary(0, 1, "x")).toBe("0 of 1 line");
	});

	test("normalizes and caps the query", () => {
		expect(normalizeConsoleFilter("  Hello ")).toBe("hello");
		expect(normalizeConsoleFilter("a".repeat(500))).toHaveLength(200);
	});
});

describe("server screen wiring", () => {
	test("the overview renders the crash notice", () => {
		const screen = readFileSync(
			new URL("../app/servers/[id].tsx", import.meta.url),
			"utf8"
		);
		expect(screen).toMatch(CRASH_NOTICE_IMPORT);
		expect(screen).toContain(
			"<CrashNotice powerState={powerState} server={server} />"
		);
	});
});
