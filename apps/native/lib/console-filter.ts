/**
 * Plain text filter over the console lines on the phone (v7 P5). The web
 * panel has search with regexes and level filters; the app keeps a simple
 * case-insensitive substring match over the ANSI-stripped lines.
 */

/** Longest filter the input accepts. */
export const CONSOLE_FILTER_MAX_CHARS = 200;

/** Normalized filter text: trimmed, lower-cased and capped; "" = no filter. */
export function normalizeConsoleFilter(query: string): string {
	return query.trim().slice(0, CONSOLE_FILTER_MAX_CHARS).toLowerCase();
}

/** Lines containing `query` (case-insensitive), in their original order. */
export function filterConsoleLines<T extends { text: string }>(
	lines: readonly T[],
	query: string
): readonly T[] {
	const needle = normalizeConsoleFilter(query);
	if (!needle) {
		return lines;
	}
	return lines.filter((line) => line.text.toLowerCase().includes(needle));
}

/** "12 of 840 lines" while filtering, null without a filter. */
export function consoleFilterSummary(
	shown: number,
	total: number,
	query: string
): string | null {
	if (!normalizeConsoleFilter(query)) {
		return null;
	}
	return `${shown} of ${total} line${total === 1 ? "" : "s"}`;
}
