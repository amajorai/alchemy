/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
  AUDIT_CSV_COLUMNS,
  BACKUP_CODE_COUNT,
  TRUSTED_DEVICE_DAYS,
} from "@alchemy/shared/account-security";
import { ActorTypeSchema } from "@alchemy/shared/api-keys";
import {
  LOG_DRAIN_KINDS,
  PLATFORM_ALERT_KINDS,
  PLATFORM_COMPONENTS,
  PLATFORM_METRICS,
} from "@alchemy/shared/observability";

import { FACTS } from "./catalog";
import {
  alertRows,
  auditColumnRows,
  codeList,
  componentRows,
  logDrainRows,
  metricRows,
} from "./observability";

describe("metrics table", () => {
  test("lists every PLATFORM_METRICS family once, sorted", () => {
    const names: string[] = metricRows().map((row) => row.name);
    expect(names).toEqual(Object.keys(PLATFORM_METRICS).sort());
  });

  test("shows the contract's type and labels", () => {
    const histogram = metricRows().find(
      (row) => row.name === "alchemy_wake_to_ready_seconds",
    );
    expect(histogram).toMatchObject({
      labels: "location, source",
      type: "histogram",
    });
    const unlabeled = metricRows().find(
      (row) => row.name === "alchemy_agents_connected",
    );
    expect(unlabeled?.labels).toBe("–");
  });
});

describe("watchdog alerts table", () => {
  test("covers every alert kind in contract order", () => {
    expect(alertRows().map((row) => row.kind)).toEqual([
      ...PLATFORM_ALERT_KINDS,
    ]);
  });

  test("states the contract thresholds", () => {
    const byKind = new Map(alertRows().map((row) => [row.kind, row]));
    expect(byKind.get("waker_stale")?.opensWhen).toContain("5 min");
    expect(byKind.get("provisioner_backlog")?.opensWhen).toContain("15 min");
    expect(byKind.get("state_backup_stale")?.opensWhen).toContain("26 h");
    expect(byKind.get("mongo_down")?.severity).toBe("critical");
    expect(byKind.get("usage_backlog")?.severity).toBe("warning");
  });
});

describe("log drain table", () => {
  test("lists every drain with its required env", () => {
    const rows = logDrainRows();
    expect(rows.map((row) => row.kind)).toEqual([...LOG_DRAIN_KINDS]);
    expect(rows.find((row) => row.kind === "axiom")?.required).toBe(
      "AXIOM_TOKEN, AXIOM_DATASET",
    );
    expect(rows.find((row) => row.kind === "axiom")?.optional).toBe("–");
    expect(rows.find((row) => row.kind === "sentry")?.optional).toBe(
      "SENTRY_ENVIRONMENT, SENTRY_RELEASE",
    );
  });
});

describe("audit CSV columns", () => {
  test("match the export header, in order, each described", () => {
    const rows = auditColumnRows();
    expect(rows.map((row) => row.name)).toEqual([...AUDIT_CSV_COLUMNS]);
    for (const row of rows) {
      expect(row.description.length).toBeGreaterThan(0);
    }
  });

  test("the actor type column lists every actor type", () => {
    const actorType = auditColumnRows().find((row) => row.name === "actorType");
    for (const type of ActorTypeSchema.options) {
      expect(actorType?.description).toContain(`\`${type}\``);
    }
  });
});

describe("status components", () => {
  test("match PLATFORM_COMPONENTS with their labels", () => {
    expect(componentRows().map((row) => [row.id, row.label])).toEqual(
      Object.entries(PLATFORM_COMPONENTS).map(([id, { label }]) => [id, label]),
    );
  });
});

describe("prose helpers and facts", () => {
  test("codeList joins with commas and 'or'", () => {
    expect(codeList([])).toBe("");
    expect(codeList(["a"])).toBe("`a`");
    expect(codeList(["a", "b", "c"])).toBe("`a`, `b` or `c`");
  });

  test("account-security facts come from the contract", () => {
    expect(FACTS.backupCodeCount).toBe(String(BACKUP_CODE_COUNT));
    expect(FACTS.trustedDeviceDays).toBe(`${TRUSTED_DEVICE_DAYS} days`);
    expect(FACTS.passwordResetTtl).toBe("1 hour");
    expect(FACTS.auditCsvMaxRows).toBe("10,000");
    expect(FACTS.activityIpRetentionDays).toBe("90 days");
  });

  test("observability facts come from the contract", () => {
    expect(FACTS.alertCheckInterval).toBe("60 seconds");
    expect(FACTS.alertRepeat).toBe("6 hours");
    expect(FACTS.statusCacheSeconds).toBe("30 seconds");
    expect(FACTS.statusHistoryDays).toBe("90 days");
    expect(FACTS.wakeSources).toBe("manual, waker, schedule, public, api");
  });
});
