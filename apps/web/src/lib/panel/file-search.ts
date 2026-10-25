import {
	FILE_SEARCH_QUERY_MAX_CHARS,
	type FileSearchMatch,
} from "@alchemy/shared/file-search";

import { ApiRequestError } from "@/lib/api";

import { dirname, filesHref, normalizePath } from "./paths";

/**
 * v7 P7: file search in the file manager. Typing searches file names
 * (debounced); Enter searches file contents for the same text.
 */

/** Debounce of the name search while typing. */
export const FILE_SEARCH_DEBOUNCE_MS = 300;
/** Shortest text a name search starts on while typing (Enter searches any length). */
export const FILE_SEARCH_MIN_NAME_CHARS = 2;
export const FILE_SEARCH_OUTDATED_MESSAGE =
	"Search isn't available until the server is updated";

export type FileSearchMode = "name" | "content";

export interface FileSearchRequest {
	caseSensitive: boolean;
	content?: string;
	name?: string;
	/** Directory searched, with a leading `/` (`/` = data root). */
	root: string;
}

/**
 * The request for the search box state, or null when there is nothing to
 * search yet (empty text, or a name search shorter than
 * {@link FILE_SEARCH_MIN_NAME_CHARS}).
 */
export function fileSearchRequest(
	dir: string,
	text: string,
	mode: FileSearchMode,
	caseSensitive: boolean
): FileSearchRequest | null {
	const query = text.trim().slice(0, FILE_SEARCH_QUERY_MAX_CHARS);
	if (!query) {
		return null;
	}
	const root = `/${normalizePath(dir)}`;
	if (mode === "content") {
		return { caseSensitive, content: query, root };
	}
	if (query.length < FILE_SEARCH_MIN_NAME_CHARS) {
		return null;
	}
	return { caseSensitive: false, name: query, root };
}

export interface FileSearchLine {
	line: number;
	preview: string;
}

export interface FileSearchGroup {
	/** Content matches, in line order; empty for a name match. */
	lines: FileSearchLine[];
	/** Data-root relative path without a leading `/` (as `FileEntry.path`). */
	path: string;
	size: number;
}

/** One row per file, content matches grouped under it (agent order kept). */
export function groupSearchMatches(
	matches: readonly FileSearchMatch[]
): FileSearchGroup[] {
	const groups = new Map<string, FileSearchGroup>();
	for (const match of matches) {
		const path = normalizePath(match.path);
		let group = groups.get(path);
		if (!group) {
			group = { lines: [], path, size: match.size };
			groups.set(path, group);
		}
		if (match.line !== undefined) {
			group.lines.push({ line: match.line, preview: match.preview ?? "" });
		}
	}
	for (const group of groups.values()) {
		group.lines.sort((a, b) => a.line - b.line);
	}
	return [...groups.values()];
}

/** Editor URL for a result: opens the file and reveals `line` when given. */
export function searchResultHref(
	base: string,
	path: string,
	line?: number
): string {
	const normalized = normalizePath(path);
	return filesHref(base, {
		edit: normalized,
		line,
		path: dirname(normalized),
	});
}

/** User-facing text for a failed search. */
export function fileSearchErrorMessage(error: unknown): string {
	if (error instanceof ApiRequestError) {
		if (error.code === "agent_outdated") {
			return FILE_SEARCH_OUTDATED_MESSAGE;
		}
		return error.message || "Search failed";
	}
	return error instanceof Error && error.message
		? error.message
		: "Search failed";
}

export interface TextSegment {
	match: boolean;
	text: string;
}

/** Split `text` around literal occurrences of `needle` (for <mark>). */
export function highlightSegments(
	text: string,
	needle: string,
	caseSensitive = false
): TextSegment[] {
	const query = needle.trim();
	if (!query) {
		return [{ match: false, text }];
	}
	const haystack = caseSensitive ? text : text.toLowerCase();
	const target = caseSensitive ? query : query.toLowerCase();
	const segments: TextSegment[] = [];
	let from = 0;
	let at = haystack.indexOf(target, from);
	while (at !== -1) {
		if (at > from) {
			segments.push({ match: false, text: text.slice(from, at) });
		}
		segments.push({ match: true, text: text.slice(at, at + target.length) });
		from = at + target.length;
		at = haystack.indexOf(target, from);
	}
	if (from < text.length) {
		segments.push({ match: false, text: text.slice(from) });
	}
	return segments;
}

/** The line to reveal, clamped to the file (null when none or empty). */
export function editorLine(
	line: number | null | undefined,
	lineCount: number
): number | null {
	if (!line || lineCount < 1) {
		return null;
	}
	return Math.min(Math.max(1, Math.floor(line)), lineCount);
}

/** The last search of a folder, kept while a result is open in the editor. */
export interface RememberedFileSearch<S> {
	dir: string;
	state: S;
}

/** What to remember after a search change in `dir` (null once cleared). */
export function rememberFileSearch<S extends { text: string }>(
	dir: string,
	state: S
): RememberedFileSearch<S> | null {
	return state.text.trim() ? { dir, state } : null;
}

/** The search a remounted browser of `dir` starts with. */
export function restoredFileSearch<S>(
	last: RememberedFileSearch<S> | null,
	dir: string,
	empty: S
): S {
	return last?.dir === dir ? last.state : empty;
}

/**
 * Folder the editor returns to on close: the searched folder when the file
 * was opened from search results (so they come back), else its own folder.
 */
export function editorReturnDir(
	last: RememberedFileSearch<unknown> | null,
	editPath: string | null,
	dir: string
): string {
	if (last) {
		return last.dir;
	}
	return editPath ? dirname(editPath) : dir;
}
