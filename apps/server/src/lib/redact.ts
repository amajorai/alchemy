import { GAMES } from "@alchemy/shared/games";

import { effectiveVariables } from "../services/mods";

/**
 * `key = value`, `key: value` and Source-style `key "value"` lines whose key
 * looks secret (rcon.password, api_token, rcon_password, sv_setsteamaccount,
 * ...). The `=`/`:` form is tried first; the whitespace form never eats a
 * separator, so a line like `password =` with no value is left alone.
 */
const SECRET_LINE =
	/^(\s*["']?[\w.-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|setsteamaccount)[\w.-]*["']?(?:\s*[=:]\s*|\s+(?![=:])))\S.*$/gim;
/** Shorter secret variable values are not scrubbed from free text. */
const MIN_SCRUB_CHARS = 4;

export const REDACTED = "[redacted]";
const SECRET_KEY = /^\s*["']?([\w.-]+)/;

/** Hide secret values before file content reaches the model (and can be echoed back). */
export function redactSecrets(content: string): string {
	return content.replace(SECRET_LINE, `$1${REDACTED}`);
}

/**
 * The server's own non-empty secret variable values (generated RCON
 * passwords, GSLT tokens, ...), to scrub from tool output wherever they
 * appear, not only on recognisable `key = value` lines.
 */
export function secretVariableValues(
	server: Parameters<typeof effectiveVariables>[0]
): string[] {
	const secretKeys = new Set(
		(GAMES[server.gameId]?.variables ?? [])
			.filter((variable) => variable.type === "secret")
			.map((variable) => variable.key)
	);
	const values = Object.entries(effectiveVariables(server))
		.filter(
			([key, value]) => secretKeys.has(key) && value.length >= MIN_SCRUB_CHARS
		)
		.map(([, value]) => value);
	// Longest first, so a value containing another is replaced whole.
	return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/** Replace every occurrence of the given secret values with `[redacted]`. */
export function scrubValues(text: string, values: readonly string[]): string {
	let out = text;
	for (const value of values) {
		out = out.replaceAll(value, REDACTED);
	}
	return out;
}

function secretKey(prefix: string): string {
	return SECRET_KEY.exec(prefix)?.[1]?.toLowerCase() ?? prefix.trim();
}

/**
 * Put the real secret values back into a file the model rewrote from its
 * redacted copy, so `[redacted]` placeholders never overwrite real secrets.
 */
export function restoreRedacted(next: string, original: string): string {
	const originals = new Map<string, string>();
	for (const match of original.matchAll(SECRET_LINE)) {
		originals.set(secretKey(match[1] ?? ""), match[0]);
	}
	return next.replace(SECRET_LINE, (line, prefix: string) => {
		if (!line.trimEnd().endsWith(REDACTED)) {
			return line;
		}
		return originals.get(secretKey(prefix)) ?? line;
	});
}
