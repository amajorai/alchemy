import {
	type GameDefinition,
	type GameVariable,
	getGame,
} from "@alchemy/shared/games";

/** Placeholder returned to clients instead of secret variable values. */
export const SECRET_MASK = "••••••";

const NUMBER_PATTERN = /^-?\d+(\.\d+)?$/;
const MAX_VARIABLE_LENGTH = 1024;
const MULTILINE = /[\r\n\0]/;

function secretKeys(game: GameDefinition | undefined): Set<string> {
	return new Set(
		(game?.variables ?? []).filter((v) => v.type === "secret").map((v) => v.key)
	);
}

function toRecord(
	vars: Map<string, string> | Record<string, string> | null | undefined
): Record<string, string> {
	if (!vars) {
		return {};
	}
	if (vars instanceof Map) {
		return Object.fromEntries(vars.entries());
	}
	return { ...vars };
}

/** Replace non-empty secret values (per the catalog's `type: "secret"`) with `SECRET_MASK`. */
export function maskVariables(
	gameId: string,
	vars: Map<string, string> | Record<string, string> | null | undefined
): Record<string, string> {
	const secrets = secretKeys(getGame(gameId));
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(toRecord(vars))) {
		out[key] = secrets.has(key) && value !== "" ? SECRET_MASK : value;
	}
	return out;
}

/**
 * Merge a PATCH of variables onto the stored ones. Incoming `SECRET_MASK`
 * values keep the previous value; an empty string resets a variable to its
 * catalog default (removed from the overrides).
 */
export function mergeVariables(
	gameId: string,
	previous: Map<string, string> | Record<string, string> | null | undefined,
	incoming: Record<string, string>
): Record<string, string> {
	const secrets = secretKeys(getGame(gameId));
	const result = toRecord(previous);
	for (const [key, value] of Object.entries(incoming)) {
		if (value === SECRET_MASK && secrets.has(key)) {
			continue;
		}
		if (value === "") {
			delete result[key];
			continue;
		}
		result[key] = value;
	}
	return result;
}

export interface VariableIssue {
	key: string;
	message: string;
}

/**
 * Validate user variable overrides against the game catalog. Unknown keys,
 * read-only variables, enum values outside `options`, non-numeric numbers,
 * non-boolean booleans and oversized values are rejected.
 */
function checkValue(def: GameVariable, value: string): string | null {
	if (value === SECRET_MASK && def.type === "secret") {
		return null;
	}
	if (def.userEditable === false) {
		return "Variable is read-only";
	}
	if (value.length > MAX_VARIABLE_LENGTH) {
		return `Must be at most ${MAX_VARIABLE_LENGTH} characters`;
	}
	if (MULTILINE.test(value)) {
		return "Must be a single line";
	}
	if (value === "") {
		return null;
	}
	switch (def.type) {
		case "number":
			return NUMBER_PATTERN.test(value) ? null : "Must be a number";
		case "boolean":
			return value === "true" || value === "false"
				? null
				: 'Must be "true" or "false"';
		case "enum":
			return !def.options || def.options.includes(value)
				? null
				: `Must be one of: ${def.options.join(", ")}`;
		default:
			return null;
	}
}

export function validateVariables(
	game: GameDefinition,
	vars: Record<string, string>
): VariableIssue[] {
	const defs = new Map(game.variables.map((v) => [v.key, v]));
	const issues: VariableIssue[] = [];
	for (const [key, value] of Object.entries(vars)) {
		const def = defs.get(key);
		const message = def ? checkValue(def, value) : "Unknown variable";
		if (message) {
			issues.push({ key, message });
		}
	}
	return issues;
}
