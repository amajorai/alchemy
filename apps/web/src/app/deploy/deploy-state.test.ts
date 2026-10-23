/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { GAMES } from "@alchemy/shared/games";
import { PLANS } from "@alchemy/shared/plans";

import {
	buildCreateInput,
	defaultVariables,
	deploySearchParams,
	firstIncompleteStep,
	initialDeployState,
	isLocationAllowed,
	isPlanAllowed,
	maxReachableStep,
	partitionLocations,
} from "./deploy-state";

const suggest = () => "Suggested";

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

	test("URL state round-trips (U7)", () => {
		const state = initialDeployState(
			new URLSearchParams(
				"game=cs2&plan=blaze&location=fsn1&name=Scrims&step=4"
			),
			suggest
		);
		expect(state.draft).toMatchObject({
			gameId: "cs2",
			location: "fsn1",
			name: "Scrims",
			planId: "blaze",
		});
		expect(state.step).toBe(3);
		expect(state.nameFromUrl).toBe(true);
		const params = deploySearchParams(state.draft, state.step);
		expect(params.toString()).toBe(
			"game=cs2&plan=blaze&location=fsn1&name=Scrims&step=4"
		);
	});

	test("an untouched (auto-suggested) name is not mirrored in the URL", () => {
		const state = initialDeployState(new URLSearchParams("game=cs2"), suggest);
		const params = deploySearchParams(state.draft, 1, false);
		expect(params.has("name")).toBe(false);
		const restored = initialDeployState(params, () => "Fresh");
		expect(restored.nameFromUrl).toBe(false);
		expect(restored.draft.name).toBe("Fresh");
		expect(deploySearchParams(state.draft, 1, true).get("name")).toBe(
			"Suggested"
		);
	});

	test("a game deep link preselects the recommended plan on the plan step (U1)", () => {
		const state = initialDeployState(new URLSearchParams("game=cs2"), suggest);
		expect(state.draft.planId).toBe("blaze");
		expect(state.draft.name).toBe("Suggested");
		expect(state.nameFromUrl).toBe(false);
		expect(state.step).toBe(1);
	});

	test("invalid URL values are dropped and the step is clamped", () => {
		const state = initialDeployState(
			new URLSearchParams("game=tf2&plan=spark&location=ash&step=4"),
			suggest
		);
		// spark is not sold in Ashburn, so the region is dropped.
		expect(state.draft.location).toBeNull();
		expect(state.step).toBe(maxReachableStep(state.draft));
		expect(state.step).toBe(2);
		const junk = initialDeployState(
			new URLSearchParams("game=nope&plan=nope&location=mars&step=9"),
			suggest
		);
		expect(junk.draft).toMatchObject({
			gameId: null,
			location: null,
			planId: null,
		});
		expect(junk.step).toBe(0);
	});

	test("regions are split into available and unavailable (U7)", () => {
		const { available, unavailable } = partitionLocations(PLANS.spark);
		expect(
			available.every((loc) => PLANS.spark.locations.includes(loc.id))
		).toBe(true);
		expect(unavailable.map((loc) => loc.id).sort()).toEqual([
			"ash",
			"hil",
			"sin",
		]);
		expect(partitionLocations(undefined).unavailable).toEqual([]);
	});
});
