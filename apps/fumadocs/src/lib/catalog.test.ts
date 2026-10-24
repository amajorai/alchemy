/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { GAME_LIST, GAMES } from "@alchemy/shared/games";
import {
  LOCATION_LIST,
  PLANS,
  SELLABLE_PLAN_LIST,
  STATIC_IP_ADDON,
  TRIAL,
} from "@alchemy/shared/plans";

import {
  FACTS,
  formatHourlyCents,
  formatMemoryGb,
  gameFactRows,
  isFactName,
  locationRows,
  planRow,
  requireGame,
  selectPlans,
  variableRows,
} from "./catalog";

describe("plan tables", () => {
  test("the default table lists exactly the sellable plans, cheapest first", () => {
    const ids = selectPlans("sellable").map((plan) => plan.id);
    expect(ids).toEqual(SELLABLE_PLAN_LIST.map((plan) => plan.id));
    expect(ids).toEqual(["spark", "ember", "blaze", "colossus"]);
  });

  test("retired plans are only Inferno and Titan, with their free move", () => {
    const rows = selectPlans("retired").map(planRow);
    expect(rows.map((row) => row.id)).toEqual(["inferno", "titan"]);
    expect(rows[0]?.status).toBe("Existing servers only (free move to Blaze)");
    expect(rows[1]?.status).toBe(
      "Existing servers only (free move to Colossus)",
    );
  });

  test("rows carry the shared prices", () => {
    const spark = planRow(PLANS.spark);
    expect(spark).toMatchObject({
      cpu: "2 shared",
      hibernated: "0.3¢",
      memory: "4 GB",
      monthly: "$9.99",
      running: "1.9¢",
      serverType: "cx23",
      status: "Sold",
      volume: "15 GB",
    });
    expect(planRow(PLANS.colossus).monthly).toBe("$64.99");
    expect(planRow(PLANS.titan).cpu).toBe("8 dedicated");
  });

  test("only launch locations are listed for plans sold everywhere", () => {
    expect(planRow(PLANS.inferno).locations).toBe("fsn1, nbg1, hel1");
  });
});

describe("formatting", () => {
  test("hourly cents keep their fraction", () => {
    expect(formatHourlyCents(1.9)).toBe("1.9¢");
    expect(formatHourlyCents(10)).toBe("10¢");
    expect(formatHourlyCents(0.7)).toBe("0.7¢");
  });

  test("memory in GB", () => {
    expect(formatMemoryGb(4096)).toBe("4 GB");
    expect(formatMemoryGb(1536)).toBe("1.5 GB");
  });
});

describe("locations", () => {
  test("US and Singapore are coming soon, EU is open", () => {
    const rows = locationRows();
    expect(rows).toHaveLength(LOCATION_LIST.length);
    const open = rows
      .filter((row) => row.status === "Open for new servers")
      .map((row) => row.code);
    expect(open.sort()).toEqual(["fsn1", "hel1", "nbg1"]);
    expect(rows.find((row) => row.code === "sin")?.status).toBe(
      "Coming soon (waitlist)",
    );
  });
});

describe("games", () => {
  test("every catalog variable gets a row", () => {
    for (const game of GAME_LIST) {
      expect(variableRows(game).map((row) => row.key)).toEqual(
        game.variables.map((variable) => variable.key),
      );
    }
  });

  test("the CS2 GSLT is flagged as required for internet play", () => {
    const token = variableRows(GAMES.cs2).find(
      (row) => row.key === "SRCDS_TOKEN",
    );
    expect(token?.notes).toContain("Required for internet play");
    expect(token?.notes).toContain("LAN-only");
  });

  test("generated secrets never show a default", () => {
    const rcon = variableRows(GAMES.cs2).find(
      (row) => row.key === "CS2_RCONPW",
    );
    expect(rcon?.defaultValue).toBe("(generated)");
  });

  test("Minecraft facts mention the EULA, CS2 facts do not", () => {
    const java = gameFactRows(GAMES["minecraft-java"]).map((row) => row.label);
    expect(java).toContain("License");
    const cs2 = gameFactRows(GAMES.cs2).map((row) => row.label);
    expect(cs2).not.toContain("License");
    expect(cs2).toContain("First boot");
  });

  test("CS2 is sold only on plans with room for its install", () => {
    const plans = gameFactRows(GAMES.cs2).find(
      (row) => row.label === "Plans that run it",
    );
    expect(plans?.value).toBe("Blaze, Colossus");
  });

  test("unknown games fail the build instead of rendering nothing", () => {
    expect(() => requireGame("quake")).toThrow("Unknown game id");
  });
});

describe("facts", () => {
  test("facts follow the shared constants", () => {
    expect(FACTS.trialFreeHours).toBe(`${TRIAL.freeHours} hours`);
    expect(FACTS.trialInactiveDeleteDays).toBe("7 days");
    expect(FACTS.trialDeletionWarningDays).toBe("2 days");
    expect(FACTS.staticIpMonthly).toBe("$4.99");
    expect(FACTS.staticIpHourly).toBe(`${STATIC_IP_ADDON.priceHourlyCents}¢`);
    expect(FACTS.usageMinimumMonthly).toBe("$3.00");
    expect(FACTS.minSellableMargin).toBe("10%");
  });

  test("fact names are validated", () => {
    expect(isFactName("trialFreeHours")).toBe(true);
    expect(isFactName("toString")).toBe(false);
  });
});
