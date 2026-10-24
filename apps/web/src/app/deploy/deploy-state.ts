import type { CreateServerInput } from "@alchemy/shared/api";
import { CreateServerInputSchema } from "@alchemy/shared/api";
import {
	type GameDefinition,
	type GameId,
	getGame,
} from "@alchemy/shared/games";
import {
	getPlan,
	isLocationOpen,
	LOCATIONS,
	type LocationId,
	LocationIdSchema,
	type PlanId,
	planSellableIn,
	planSupportsGame,
	TRIAL,
	trialSupportsGame,
} from "@alchemy/shared/plans";

import { gameEula } from "@/lib/eula";
import { defaultPlanFor } from "@/lib/plans-view";

export const DEPLOY_STEPS = ["Game", "Plan", "Region", "Configure"] as const;
/** id of the current step's heading; focused when the step changes (v3 U7). */
export const STEP_HEADING_ID = "deploy-step-heading";
export type DeployStep = 0 | 1 | 2 | 3;

export interface DeployDraft {
	/**
	 * v5 B7: the user ticked "I accept the <game> EULA" (games with an
	 * `eula` only; sent as `acceptEula: true`).
	 */
	acceptEula?: boolean;
	gameId: GameId | null;
	location: LocationId | null;
	name: string;
	planId: PlanId | null;
	/** v5 B2: add the Static IP + wake-on-connect add-on (never for trials). */
	staticIp?: boolean;
	/**
	 * v4 F10: "Start free" was picked (planId is then `TRIAL.planId`). Only
	 * offered when the platform has trials and the game is eligible.
	 */
	trial?: boolean;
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

/** Whether the plan is on sale (v5 B1) and runs the game. */
export function isPlanAllowed(
	planId: PlanId | null,
	gameId: GameId | null
): boolean {
	if (!(planId && gameId)) {
		return false;
	}
	const plan = getPlan(planId);
	const game = getGame(gameId);
	return Boolean(plan?.sellable && game && planSupportsGame(plan, game));
}

/**
 * Whether a new server of the plan can be created in the location (both
 * chosen): the plan is on sale, its server type exists there and the
 * region is open (v5 M5: coming-soon regions only offer the waitlist).
 * Live stock is checked separately (`@/lib/availability`).
 */
export function isLocationAllowed(
	planId: PlanId | null,
	location: LocationId | null
): boolean {
	if (!(planId && location)) {
		return false;
	}
	const plan = getPlan(planId);
	return Boolean(
		plan && location in LOCATIONS && planSellableIn(plan, location)
	);
}

/** Error text when a game's EULA must be accepted (v5 B7). */
export const EULA_REQUIRED_ERROR = "Accept the license agreement to continue";

export type BuildResult =
	| { ok: true; input: CreateServerInput }
	| { ok: false; errors: Record<string, string> };

/** Plan/region/trial problems that stop the build before field validation. */
function draftSelectionError(
	draft: DeployDraft
): Record<string, string> | null {
	if (!isPlanAllowed(draft.planId, draft.gameId)) {
		return { planId: "Choose a plan that supports this game" };
	}
	if (draft.location && !isLocationAllowed(draft.planId, draft.location)) {
		return { location: "This plan isn't available in that region" };
	}
	if (draft.trial && !isTrialDraftValid(draft)) {
		return { planId: "This game can't be started as a free trial" };
	}
	return null;
}

/** The create body before validation (optional v5 keys only when relevant). */
function createPayload(
	game: GameDefinition,
	draft: DeployDraft
): Record<string, unknown> {
	const staticIp = Boolean(draft.staticIp) && !draft.trial;
	return {
		// Only sent when relevant, so older APIs never see unknown keys.
		...(gameEula(game) && draft.acceptEula ? { acceptEula: true } : {}),
		gameId: draft.gameId,
		location: draft.location,
		name: draft.name,
		planId: draft.planId,
		...(staticIp ? { staticIp: true } : {}),
		trial: draft.trial ?? false,
		variables: variableOverrides(game, draft.variables),
	};
}

/** Field errors from schema issues ("name", "location", …). */
function issueErrors(
	issues: readonly { message: string; path: PropertyKey[] }[],
	errors: Record<string, string>
): void {
	for (const issue of issues) {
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

export function buildCreateInput(draft: DeployDraft): BuildResult {
	const game = draft.gameId ? getGame(draft.gameId) : undefined;
	if (!game) {
		return { errors: { gameId: "Choose a game" }, ok: false };
	}
	const selectionError = draftSelectionError(draft);
	if (selectionError) {
		return { errors: selectionError, ok: false };
	}
	const errors: Record<string, string> = {
		...validateVariables(game, draft.variables),
	};
	if (gameEula(game) && !draft.acceptEula) {
		errors.acceptEula = EULA_REQUIRED_ERROR;
	}
	const parsed = CreateServerInputSchema.safeParse(createPayload(game, draft));
	if (!parsed.success) {
		issueErrors(parsed.error.issues, errors);
		return { errors, ok: false };
	}
	if (Object.keys(errors).length) {
		return { errors, ok: false };
	}
	return { input: parsed.data, ok: true };
}

/** A trial draft uses the trial plan and an eligible game. */
export function isTrialDraftValid(
	draft: Pick<DeployDraft, "gameId" | "planId">
): boolean {
	return (
		draft.gameId !== null &&
		trialSupportsGame(draft.gameId) &&
		draft.planId === TRIAL.planId
	);
}

/** Switch a draft into (or out of) the free trial. */
export function withTrial(draft: DeployDraft, trial: boolean): DeployDraft {
	if (!trial) {
		return { ...draft, trial: false };
	}
	return {
		...draft,
		location:
			draft.location && isLocationAllowed(TRIAL.planId, draft.location)
				? draft.location
				: null,
		planId: TRIAL.planId,
		// v5 B2: trial servers never get a static IP.
		staticIp: false,
		trial: true,
	};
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

// ---------------------------------------------------------------------------
// URL state (v3 U7): /deploy?game=&plan=&location=&name=&step=
// ---------------------------------------------------------------------------

const NAME_MAX = 48;

/** Step numbers in the URL are 1-based ("step=2" is the plan step). */
function parseStep(value: string | null): DeployStep | null {
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1 || n > DEPLOY_STEPS.length) {
		return null;
	}
	return (n - 1) as DeployStep;
}

export interface InitialDeployState {
	draft: DeployDraft;
	/** True when the name came from the URL (keep it when the game changes). */
	nameFromUrl: boolean;
	step: DeployStep;
}

/** A region from the URL, unless it is coming soon (v5 M5) or invalid for the plan. */
function initialLocation(
	value: string | null,
	planId: PlanId | null
): LocationId | null {
	const parsed = LocationIdSchema.safeParse(value);
	if (!(parsed.success && isLocationOpen(parsed.data))) {
		return null;
	}
	if (planId && !isLocationAllowed(planId, parsed.data)) {
		return null;
	}
	return parsed.data;
}

/**
 * Restore the wizard from its search params. Invalid or incompatible values
 * are dropped; a game without a plan gets its recommended plan preselected
 * (v3 U1) but still lands on the plan step so the choice is visible.
 */
export function initialDeployState(
	params: Pick<URLSearchParams, "get">,
	suggest: (game: GameDefinition) => string = suggestName
): InitialDeployState {
	const game = getGame(params.get("game") ?? "");
	const plan = getPlan(params.get("plan") ?? "");
	const planOk = Boolean(
		plan?.sellable && (!game || planSupportsGame(plan, game))
	);
	let planId: PlanId | null = planOk && plan ? plan.id : null;
	const location = initialLocation(params.get("location"), planId);
	const urlName = (params.get("name") ?? "").slice(0, NAME_MAX);
	const draftBeforeDefaults: DeployDraft = {
		gameId: game?.id ?? null,
		location,
		name: urlName || (game ? suggest(game) : ""),
		planId,
		staticIp: params.get("staticIp") === "1",
		variables: game ? defaultVariables(game) : {},
	};
	// Deep links land on the first step that still needs input (never straight on configure).
	const firstOpen = Math.min(
		firstIncompleteStep(draftBeforeDefaults),
		2
	) as DeployStep;
	if (game && !planId) {
		planId = defaultPlanFor(game, location);
	}
	const trial =
		params.get("trial") === "1" &&
		game !== undefined &&
		trialSupportsGame(game.id);
	const draft = trial
		? withTrial({ ...draftBeforeDefaults, planId }, true)
		: { ...draftBeforeDefaults, planId };
	const requested = parseStep(params.get("step"));
	const step =
		requested === null
			? firstOpen
			: (Math.min(requested, maxReachableStep(draft)) as DeployStep);
	return { draft, nameFromUrl: urlName.length > 0, step };
}

/**
 * Search params mirroring the wizard state (empty values are left out). The
 * name is only mirrored once the user has edited it, so an auto-suggested
 * name restored on reload is still replaced when the game changes.
 */
export function deploySearchParams(
	draft: DeployDraft,
	step: DeployStep,
	nameTouched = true
): URLSearchParams {
	const params = new URLSearchParams();
	if (draft.gameId) {
		params.set("game", draft.gameId);
	}
	if (draft.planId) {
		params.set("plan", draft.planId);
	}
	if (draft.trial) {
		params.set("trial", "1");
	} else if (draft.staticIp) {
		params.set("staticIp", "1");
	}
	if (draft.location) {
		params.set("location", draft.location);
	}
	const name = draft.name.trim();
	if (nameTouched && name) {
		params.set("name", name.slice(0, NAME_MAX));
	}
	params.set("step", String(step + 1));
	return params;
}

export function stepComplete(draft: DeployDraft, step: DeployStep): boolean {
	switch (step) {
		case 0:
			return Boolean(draft.gameId);
		case 1:
			return isPlanAllowed(draft.planId, draft.gameId);
		case 2:
			return isLocationAllowed(draft.planId, draft.location);
		default:
			return true;
	}
}

/** Highest step the user may jump to via the stepper. */
export function maxReachableStep(draft: DeployDraft): DeployStep {
	let step: DeployStep = 0;
	while (step < 3 && stepComplete(draft, step)) {
		step = (step + 1) as DeployStep;
	}
	return step;
}
