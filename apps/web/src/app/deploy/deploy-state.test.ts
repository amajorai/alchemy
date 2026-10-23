/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { GAMES } from "@alchemy/shared/games";

import {
	buildCreateInput,
	defaultVariables,
	firstIncompleteStep,
	isLocationAllowed,
	isPlanAllowed,
} from "./deploy-state";

describe("deploy-state", () => {
	test("rejects plans that cannot run the game", () => {
		expect(isPlanAllowed("spark", "cs2")).toBe(false);
		expect(isPlanAllowed("blaze", "cs2")).toBe(true);
	});

	test("builds a create input with only overridden variables", () => {
		const game = GAMES.tf2;
		const result = buildCreateInput({
			gameId: "tf2",
			location: "fsn1",
			name: "  My TF2  ",
			planId: "spark",
			variables: {
				...defaultVariables(game),
				SRCDS_MAXPLAYERS: "32",
				SRCDS_RCONPW: "hunter2",
			},
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.input.name).toBe("My TF2");
			expect(result.input.variables).toEqual({
				SRCDS_MAXPLAYERS: "32",
				SRCDS_RCONPW: "hunter2",
			});
		}
	});

	test("reports field errors", () => {
		const result = buildCreateInput({
			gameId: "tf2",
			location: null,
			name: "x",
			planId: "spark",
			variables: { ...defaultVariables(GAMES.tf2), SRCDS_MAXPLAYERS: "lots" },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(Object.keys(result.errors).sort()).toEqual([
				"SRCDS_MAXPLAYERS",
				"location",
				"name",
			]);
		}
	});

	test("checks the plan/region pair", () => {
		expect(isLocationAllowed("spark", "fsn1")).toBe(true);
		expect(isLocationAllowed("spark", "ash")).toBe(false);
		expect(isLocationAllowed("titan", "ash")).toBe(true);
		expect(isLocationAllowed(null, "ash")).toBe(false);
		const result = buildCreateInput({
			gameId: "tf2",
			location: "sin",
			name: "My TF2",
			planId: "spark",
			variables: defaultVariables(GAMES.tf2),
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(Object.keys(result.errors)).toEqual(["location"]);
		}
	});

	test("firstIncompleteStep", () => {
		expect(
			firstIncompleteStep({
				gameId: null,
				location: null,
				name: "",
				planId: null,
				variables: {},
			})
		).toBe(0);
		expect(
			firstIncompleteStep({
				gameId: "cs2",
				location: null,
				name: "",
				planId: null,
				variables: {},
			})
		).toBe(1);
	});
});
