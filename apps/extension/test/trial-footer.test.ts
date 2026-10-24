/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { GameServerDto } from "@alchemy/shared/api";
import { TRIAL_LOW_HOURS_THRESHOLD } from "@alchemy/shared/plans";

import { wakesOnConnect } from "../lib/api";
import {
	formatHoursShort,
	sleepFooter,
	TRIAL_LOW_HOURS,
	trialBadge,
} from "../lib/format";

type Trial = GameServerDto["trial"];

function withTrial(trial: unknown): Pick<GameServerDto, "trial"> {
	return { trial: trial as Trial };
}

describe("trial badge", () => {
	test("mirrors the shared low-hours threshold", () => {
		expect(TRIAL_LOW_HOURS).toBe(TRIAL_LOW_HOURS_THRESHOLD);
	});

	test("no badge for paid servers and older APIs", () => {
		expect(trialBadge({})).toBeNull();
		expect(trialBadge(withTrial(null))).toBeNull();
		expect(trialBadge(withTrial({ freeHoursRemaining: "12" }))).toBeNull();
		expect(trialBadge(withTrial("trial"))).toBeNull();
	});

	test("hours left, low and used up", () => {
		expect(
			trialBadge(
				withTrial({ deletionScheduledAt: null, freeHoursRemaining: 12 })
			)
		).toEqual({
			label: "Free · 12 h left",
			title: "Free trial: 12 h of running time left",
			tone: "gray",
		});
		expect(
			trialBadge(
				withTrial({ deletionScheduledAt: null, freeHoursRemaining: 1.25 })
			)?.tone
		).toBe("yellow");
		expect(
			trialBadge(
				withTrial({ deletionScheduledAt: null, freeHoursRemaining: 0 })
			)
		).toMatchObject({ label: "Free · 0 h left", tone: "red" });
	});

	test("scheduled deletion wins", () => {
		expect(
			trialBadge(
				withTrial({
					deletionScheduledAt: "2026-11-01T00:00:00.000Z",
					freeHoursRemaining: 8,
				})
			)
		).toMatchObject({ label: "Free · deletion scheduled", tone: "red" });
	});

	test("short hours", () => {
		expect(formatHoursShort(20)).toBe("20 h");
		expect(formatHoursShort(1.99)).toBe("1.9 h");
		expect(formatHoursShort(0.5)).toBe("30 min");
		expect(formatHoursShort(-1)).toBe("0 h");
	});
});

describe("sleep footer", () => {
	const hibernated = {
		autoWake: { enabled: true },
		location: "fsn1",
		status: "hibernated",
	} as unknown as GameServerDto;

	// v5 H5: one waker serves every location of its network zone.
	test("wakes on join only with a waker in the location's zone", () => {
		expect(sleepFooter(hibernated, wakesOnConnect(hibernated, ["fsn1"]))).toBe(
			"Wakes on join"
		);
		expect(sleepFooter(hibernated, wakesOnConnect(hibernated, ["hel1"]))).toBe(
			"Wakes on join"
		);
		expect(
			sleepFooter(hibernated, wakesOnConnect(hibernated, ["ash"]))
		).toBeNull();
		expect(
			sleepFooter(hibernated, wakesOnConnect(hibernated, undefined))
		).toBeNull();
	});

	test("an exhausted free trial never wakes on join", () => {
		const exhausted = {
			...hibernated,
			trial: { deletionScheduledAt: null, freeHoursRemaining: 0 },
		} as GameServerDto;
		expect(wakesOnConnect(exhausted, ["fsn1"])).toBe(false);
		expect(
			wakesOnConnect(
				{
					...hibernated,
					trial: { deletionScheduledAt: null, freeHoursRemaining: 2 },
				} as GameServerDto,
				["fsn1"]
			)
		).toBe(true);
	});

	test("nothing while awake", () => {
		const active = { ...hibernated, status: "active" } as GameServerDto;
		expect(sleepFooter(active, true)).toBeNull();
	});
});
