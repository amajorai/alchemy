/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { CRASH_ACTIONS, CRASH_SIGNATURES } from "@alchemy/shared/crashes";
import { SCHEDULE_TEMPLATE_IDS } from "@alchemy/shared/schedule-templates";

import {
  CRASH_ACTION_LABELS,
  crashSignatureRows,
  scheduleTemplateRows,
  stepText,
} from "./v7";

describe("schedule template table", () => {
  test("lists every template in panel order", () => {
    expect(scheduleTemplateRows().map((row) => row.id)).toEqual([
      ...SCHEDULE_TEMPLATE_IDS,
    ]);
  });

  test("daily restart warns, saves and restarts", () => {
    const row = scheduleTemplateRows().find(
      (r) => r.id === "daily-restart-warnings",
    );
    expect(row?.schedules).toHaveLength(1);
    expect(row?.schedules[0]?.cron).toBe("0 5 * * *");
    expect(row?.schedules[0]?.steps).toBe(
      "`say Server restarting in 15 minutes` → wait 10 min → `say Server restarting in 5 minutes` → wait 4 min → `say Server restarting in 1 minute` → wait 1 min → `save-all` → wait 5 s → restart",
    );
    expect(row?.permissions).toBe("schedules, console.write, power");
  });

  test("sleep overnight has two schedules and is hidden for trials", () => {
    const row = scheduleTemplateRows().find((r) => r.id === "sleep-overnight");
    expect(row?.schedules.map((s) => s.name)).toEqual([
      "Sleep at night",
      "Wake in the afternoon",
    ]);
    expect(row?.schedules[0]?.onlyWhenEmpty).toBe(true);
    expect(row?.note).toContain("free trials");
  });

  test("save world is Minecraft Java only; backups copy offsite in the docs context", () => {
    const rows = scheduleTemplateRows();
    expect(rows.find((r) => r.id === "save-world")?.games).toBe(
      "Minecraft: Java Edition",
    );
    expect(
      rows.find((r) => r.id === "nightly-backup")?.schedules[0]?.steps,
    ).toBe('backup "Nightly {date}", keep 7, offsite');
  });

  test("step text", () => {
    expect(stepText({ seconds: 90, type: "wait" })).toBe("wait 90 s");
    expect(stepText({ type: "wake" })).toBe("wake");
    expect(stepText({ type: "hibernate" })).toBe("hibernate");
    expect(
      stepText({ nameTemplate: "X", offsite: false, type: "backup" }),
    ).toBe('backup "X"');
  });
});

describe("crash signature table", () => {
  test("one row per signature, most specific first", () => {
    const rows = crashSignatureRows();
    expect(rows.map((row) => row.id)).toEqual(
      CRASH_SIGNATURES.map((signature) => signature.id),
    );
    expect(rows[0]).toMatchObject({
      action: "Change plan",
      games: "All games",
      title: "Out of memory",
    });
  });

  test("every action has a label", () => {
    for (const action of CRASH_ACTIONS) {
      expect(CRASH_ACTION_LABELS[action]).toBeTruthy();
    }
  });
});
