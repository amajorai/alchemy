import type { CreateServerInput } from "@alchemy/shared/api";
import { CreateServerInputSchema } from "@alchemy/shared/api";
import {
	type GameDefinition,
	type GameId,
	getGame,
} from "@alchemy/shared/games";
import {
	getPlan,
	LOCATIONS,
	type LocationId,
	type PlanId,
	planAvailableIn,
	planSupportsGame,
} from "@alchemy/shared/plans";

export const DEPLOY_STEPS = ["Game", "Plan", "Region", "Configure"] as const;
export type DeployStep = 0 | 1 | 2 | 3;

export interface DeployDraft {
	gameId: GameId | null;
	location: LocationId | null;
	name: string;
	planId: PlanId | null;
	/** Values for every variable of the selected game (defaults pre-filled). */
	variables: Record<string, string>;
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

export function defaultVariables(game: GameDefinition): Record<string, string> {
	return Object.fromEntries(game.variables.map((v) => [v.key, v.default]));
}

/** Only send overrides that differ from the defaults (keeps future default changes effective). */
export function variableOverrides(
	game: GameDefinition,
	values: Record<string, string>
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const variable of game.variables) {
		const value = values[variable.key];
		if (
			variable.userEditable &&
			value !== undefined &&
			value !== variable.default
		) {
			result[variable.key] = variable.type === "secret" ? value : value.trim();
		}
	}
	return result;
}

export function validateVariables(
	game: GameDefinition,
	values: Record<string, string>
): Record<string, string> {
	const errors: Record<string, string> = {};
	for (const variable of game.variables) {
		const value = values[variable.key] ?? "";
		if (
			variable.type === "number" &&
			value.trim() !== "" &&
			!NUMERIC.test(value.trim())
		) {
			errors[variable.key] = "Must be a number";
		}
		if (
			variable.type === "enum" &&
			variable.options &&
			!variable.options.includes(value)
		) {
			errors[variable.key] = "Pick one of the options";
		}
		if (variable.type === "boolean" && value !== "true" && value !== "false") {
			errors[variable.key] = "Must be true or false";
		}
	}
	return errors;
}

/** First step that still needs input, used for deep links like /deploy?game=tf2. */
export function firstIncompleteStep(draft: DeployDraft): DeployStep {
	if (!draft.gameId) {
		return 0;
	}
	if (!draft.planId) {
		return 1;
	}
	if (!draft.location) {
		return 2;
	}
	return 3;
}

export function isPlanAllowed(
	planId: PlanId | null,
	gameId: GameId | null
): boolean {
	if (!(planId && gameId)) {
		return false;
	}
	const plan = getPlan(planId);
	const game = getGame(gameId);
	return Boolean(plan && game && planSupportsGame(plan, game));
}

/** Whether the plan's server type can be created in the location (both chosen). */
export function isLocationAllowed(
	planId: PlanId | null,
	location: LocationId | null
): boolean {
	if (!(planId && location)) {
		return false;
	}
	const plan = getPlan(planId);
	return Boolean(
		plan && location in LOCATIONS && planAvailableIn(plan, location)
	);
}

export type BuildResult =
	| { ok: true; input: CreateServerInput }
	| { ok: false; errors: Record<string, string> };

export function buildCreateInput(draft: DeployDraft): BuildResult {
	const game = draft.gameId ? getGame(draft.gameId) : undefined;
	if (!game) {
		return { errors: { gameId: "Choose a game" }, ok: false };
	}
	if (!isPlanAllowed(draft.planId, draft.gameId)) {
		return {
			errors: { planId: "Choose a plan that supports this game" },
			ok: false,
		};
	}
	if (draft.location && !isLocationAllowed(draft.planId, draft.location)) {
		return {
			errors: { location: "This plan isn't available in that region" },
			ok: false,
		};
	}
	const variableErrors = validateVariables(game, draft.variables);
	const parsed = CreateServerInputSchema.safeParse({
		gameId: draft.gameId,
		location: draft.location,
		name: draft.name,
		planId: draft.planId,
		variables: variableOverrides(game, draft.variables),
	});
	const errors: Record<string, string> = { ...variableErrors };
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			const key = String(issue.path[0] ?? "form");
			if (key === "name") {
				errors.name = "Name must be 2–48 characters";
			} else if (key === "location") {
				errors.location = "Choose a region";
			} else {
				errors[key] ??= issue.message;
			}
		}
	}
	if (Object.keys(errors).length || !parsed.success) {
		return { errors, ok: false };
	}
	return { input: parsed.data, ok: true };
}

const NAME_SUFFIXES = [
	"outpost",
	"citadel",
	"arena",
	"haven",
	"forge",
	"frontier",
];

export function suggestName(game: GameDefinition): string {
	const suffix =
		NAME_SUFFIXES[Math.floor(Math.random() * NAME_SUFFIXES.length)];
	return `${game.shortName} ${suffix}`;
}
