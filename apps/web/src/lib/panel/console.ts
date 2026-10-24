import { stripAnsi } from "./ansi";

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
