import type { GameId } from "@alchemy/shared/games";

import { stripAnsi } from "./ansi";
import { type ConsoleFilter, consoleLineMatches } from "./game-helpers";

/**
 * Console accessibility helpers (v4 U5): local command echo, the persisted
 * screen-reader mode and the plain-text log it renders.
 */

const ESC = String.fromCharCode(27);
/** Dim + reset, so the echo stands apart from game output in xterm. */
const DIM = `${ESC}[2m`;
const RESET = `${ESC}[0m`;
const LOCAL_ECHO_PREFIX = "> ";

/** `> cmd` line appended locally after a command is sent. */
export function formatLocalEcho(command: string): string {
	return `${DIM}${LOCAL_ECHO_PREFIX}${stripAnsi(command.trim())}${RESET}`;
}

export const SCREEN_READER_MODE_KEY = "alchemy:console-screen-reader";

export function loadScreenReaderMode(): boolean {
	try {
		return window.localStorage.getItem(SCREEN_READER_MODE_KEY) === "1";
	} catch {
		return false;
	}
}

export function saveScreenReaderMode(enabled: boolean): void {
	try {
		if (enabled) {
			window.localStorage.setItem(SCREEN_READER_MODE_KEY, "1");
		} else {
			window.localStorage.removeItem(SCREEN_READER_MODE_KEY);
		}
	} catch {
		// Storage unavailable: the toggle still works for this page view.
	}
}

/** Lines kept in the screen-reader log (older lines scroll away). */
export const SCREEN_READER_LOG_LINES = 500;

export interface PlainLogLine {
	id: number;
	text: string;
}

/**
 * Append console lines to the plain-text log: ANSI stripped, blank lines
 * dropped, capped at {@link SCREEN_READER_LOG_LINES}. `nextId` keeps keys
 * stable across appends.
 */
export function appendPlainLog(
	prev: readonly PlainLogLine[],
	lines: readonly string[],
	nextId: number,
	limit: number = SCREEN_READER_LOG_LINES
): { lines: PlainLogLine[]; nextId: number } {
	let id = nextId;
	const added: PlainLogLine[] = [];
	for (const raw of lines) {
		const text = stripAnsi(raw).trimEnd();
		if (text) {
			added.push({ id, text });
			id += 1;
		}
	}
	const next = prev.concat(added);
	return {
		lines: next.length > limit ? next.slice(next.length - limit) : next,
		nextId: id,
	};
}

/** Short input placeholder (U5). */
export function consolePlaceholder(
	canWrite: boolean,
	running: boolean
): string {
	if (!canWrite) {
		return "Read-only console";
	}
	return running ? "Enter a command" : "Start the server to send commands";
}

/** Text of the connection live region. */
export function connectionAnnouncement(connected: boolean): string {
	return connected ? "Console connected, streaming live" : "Reconnecting…";
}

// ---------------------------------------------------------------------------
// v7 P5: search, filter, history and download
// ---------------------------------------------------------------------------

/** Lines requested by "Load more history" (the API maximum). */
export const CONSOLE_HISTORY_LINES = 5000;

const FILE_NAME_UNSAFE = /[:.]/g;

/** `<slug>-console-<iso>.log` with `:` and `.` of the timestamp made file-safe. */
export function consoleLogFileName(slug: string, date: Date): string {
	return `${slug}-console-${date.toISOString().replace(FILE_NAME_UNSAFE, "-")}.log`;
}

/** Plain-text log body for "Download log" / "Copy" (ANSI stripped, trailing newline). */
export function consoleLogText(lines: readonly string[]): string {
	return lines.length === 0 ? "" : `${lines.map(stripAnsi).join("\n")}\n`;
}

/** Whether a raw buffered line is this browser's local `> cmd` echo. */
export function isLocalEcho(line: string): boolean {
	return (
		line === formatLocalEcho(stripAnsi(line).slice(LOCAL_ECHO_PREFIX.length))
	);
}

export interface ConsoleSearchOptions {
	caseSensitive: boolean;
	regex: boolean;
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * Line matcher for the search bar in the plain-text views; null when the
 * query is empty or an invalid regular expression.
 */
export function consoleSearchMatcher(
	query: string,
	options: ConsoleSearchOptions
): ((line: string) => boolean) | null {
	if (!query) {
		return null;
	}
	const source = options.regex ? query : query.replace(REGEX_SPECIAL, "\\$&");
	try {
		const pattern = new RegExp(source, options.caseSensitive ? "" : "i");
		return (line) => pattern.test(line);
	} catch {
		return null;
	}
}

/** Whether `query` is a valid pattern under `options` (for aria-invalid). */
export function isValidConsoleSearch(
	query: string,
	options: ConsoleSearchOptions
): boolean {
	return query === "" || consoleSearchMatcher(query, options) !== null;
}

/** A console line with its absolute position in the session's stream. */
export interface ConsoleEntry {
	/** Stable across buffer evictions: `base` + index in the buffer. */
	id: number;
	text: string;
}

/**
 * Lines the console stream has delivered so far, after `event`: a reset
 * starts over at its length, an append adds to it. `total - buffer.length`
 * is then the absolute position of the buffer's first line, which stays
 * right when the buffer evicts its oldest lines.
 */
export function advanceConsoleTotal(
	total: number,
	event: { type: "reset" | "append"; lines: readonly string[] }
): number {
	return event.type === "reset"
		? event.lines.length
		: total + event.lines.length;
}

/**
 * Stripped lines matching the level `filter` (and the search `matcher`
 * when given), oldest first, keyed by absolute position (`base` is the
 * position of `lines[0]`).
 */
export function filterConsoleEntries(
	lines: readonly string[],
	gameId: GameId,
	filter: ConsoleFilter,
	matcher: ((line: string) => boolean) | null = null,
	base = 0
): ConsoleEntry[] {
	const result: ConsoleEntry[] = [];
	for (const [index, raw] of lines.entries()) {
		const line = stripAnsi(raw).trimEnd();
		if (
			line &&
			consoleLineMatches(gameId, filter, line) &&
			(matcher === null || matcher(line))
		) {
			result.push({ id: base + index, text: line });
		}
	}
	return result;
}

/**
 * Stripped lines matching the level `filter` (and the search `matcher`
 * when given), oldest first.
 */
export function filterConsoleLines(
	lines: readonly string[],
	gameId: GameId,
	filter: ConsoleFilter,
	matcher: ((line: string) => boolean) | null = null
): string[] {
	return filterConsoleEntries(lines, gameId, filter, matcher).map(
		(entry) => entry.text
	);
}

function alignsAt(
	history: readonly string[],
	start: number,
	current: readonly string[]
): boolean {
	const overlap = Math.min(history.length - start, current.length);
	for (let offset = 0; offset < overlap; offset += 1) {
		if (history[start + offset] !== current[offset]) {
			return false;
		}
	}
	return true;
}

/**
 * Merge a longer server history (`GET …/console?lines=5000`) in front of
 * the live buffer: the earliest point where the history's tail lines up
 * with the buffer (ignoring local echoes) is where the buffer takes over,
 * so lines are neither lost nor doubled. Without any overlap the history
 * replaces the buffer. Keeps the newest `limit` lines.
 */
export function mergeConsoleHistory(
	history: readonly string[],
	current: readonly string[],
	limit: number
): string[] {
	const comparable = current.filter((line) => !isLocalEcho(line));
	let merged: string[];
	if (comparable.length === 0) {
		merged = [...history, ...current];
	} else {
		let start = -1;
		for (let index = 0; index < history.length; index += 1) {
			if (alignsAt(history, index, comparable)) {
				start = index;
				break;
			}
		}
		// No overlap: the server's copy is the authority (local echoes drop).
		merged =
			start === -1 ? [...history] : [...history.slice(0, start), ...current];
	}
	return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

/** "3 of 12", "No matches" or the plain-view line count. */
export function searchStatusText(
	term: string,
	valid: boolean,
	results: { count: number; index: number } | null,
	plainCount: number | null
): string {
	if (!term) {
		return "";
	}
	if (!valid) {
		return "Invalid pattern";
	}
	if (plainCount !== null) {
		return plainCount === 1 ? "1 line" : `${plainCount} lines`;
	}
	if (!results || results.count === 0) {
		return "No matches";
	}
	const position = results.index >= 0 ? results.index + 1 : 0;
	return position > 0
		? `${position} of ${results.count}`
		: `${results.count} matches`;
}

/** A console search: the term and its options. */
export interface ConsoleSearchTerm extends ConsoleSearchOptions {
	term: string;
}

const APPLE_PLATFORM = /Mac|iP(hone|ad|od)/;

/**
 * Ctrl+F (Cmd+F on Apple platforms) opens the console search. On macOS
 * Ctrl+F stays the emacs "cursor forward" binding of text inputs.
 */
export function isConsoleFindShortcut(
	event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "key" | "metaKey">,
	platform: string
): boolean {
	const modifier = APPLE_PLATFORM.test(platform)
		? event.metaKey
		: event.ctrlKey;
	return modifier && !event.altKey && event.key.toLowerCase() === "f";
}

/**
 * Re-run an open search on a newly mounted terminal (e.g. after switching
 * the filter back to "All"), so its highlights and count match the bar.
 * Returns whether a search was started.
 */
export function reapplyConsoleSearch(
	controller: {
		findNext: (query: ConsoleSearchTerm, incremental?: boolean) => unknown;
	} | null,
	open: boolean,
	query: ConsoleSearchTerm
): boolean {
	if (!(controller && open && query.term)) {
		return false;
	}
	if (!isValidConsoleSearch(query.term, query)) {
		return false;
	}
	controller.findNext(query, true);
	return true;
}

/** "Load more history" button state: loads once until the console is cleared. */
export type ConsoleHistoryState = "idle" | "loading" | "loaded";

export function historyButtonLabel(state: ConsoleHistoryState): string {
	return state === "loaded" ? "History loaded" : "Load more history";
}
