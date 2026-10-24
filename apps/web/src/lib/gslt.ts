import {
	type GameDefinition,
	missingPublicPlayVariables,
} from "@alchemy/shared/games";

/**
 * Steam Game Server Login Token warnings (v5 B10). Variables marked
 * `requiredForPublicPlay` (CS2's `SRCDS_TOKEN`) block internet play while
 * empty: the server runs LAN-only. TF2 still accepts internet players
 * without a token, but Valve lists such servers poorly, so it gets a
 * softer note. Masked secrets ("••••••") count as set.
 */

const GSLT_KEY = "SRCDS_TOKEN";
const GSLT_URL = "https://steamcommunity.com/dev/managegameservers";

export interface PublicPlayWarning {
	/** Where to get a token. */
	href: string;
	key: string;
	message: string;
	/** "blocking": nobody can join over the internet; "advisory": works, but limited. */
	severity: "blocking" | "advisory";
	title: string;
}

function gsltAppId(game: GameDefinition): string {
	return game.id === "cs2" ? "730" : "440";
}

/** Warnings for the current variable values (empty when none apply). */
export function publicPlayWarnings(
	game: GameDefinition,
	values: Record<string, string>
): PublicPlayWarning[] {
	const blocking = missingPublicPlayVariables(game, values).map(
		(variable): PublicPlayWarning => ({
			href: GSLT_URL,
			key: variable.key,
			message: `Without a ${variable.label} the server is LAN-only: nobody can join over the internet. Create one for app ${gsltAppId(game)} and paste it into ${variable.label}.`,
			severity: "blocking",
			title: `${game.shortName} needs a ${variable.label} for internet play`,
		})
	);
	if (blocking.length > 0) {
		return blocking;
	}
	const token = game.variables.find(
		(variable) =>
			variable.key === GSLT_KEY && variable.requiredForPublicPlay !== true
	);
	if (!token || (values[token.key] ?? token.default).trim() !== "") {
		return [];
	}
	return [
		{
			href: GSLT_URL,
			key: token.key,
			message: `Players can join by address, but without a ${token.label} the server is not listed reliably in the ${game.shortName} server browser. Create one for app ${gsltAppId(game)} to fix that.`,
			severity: "advisory",
			title: `Add a ${token.label} to list your server`,
		},
	];
}
