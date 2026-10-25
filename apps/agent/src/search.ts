import { join } from "node:path";
import {
	FILE_SEARCH_BINARY_SNIFF_BYTES,
	FILE_SEARCH_MAX_ENTRIES,
	FILE_SEARCH_MAX_MATCHES_PER_FILE,
	FILE_SEARCH_SKIP_DIRS,
	FILE_SEARCH_TIME_BUDGET_MS,
	type FileSearchMatch,
	type FsSearchResult,
	fileNameMatcher,
	isContentSearchSkipped,
	searchPreview,
} from "@alchemy/shared/file-search";
import { toAgentError } from "./errors";
import {
	runFsRead,
	type SearchGrep,
	type SearchWalk,
	type SearchWalkFile,
} from "./owned";
import type { Owner } from "./owner";
import { INTERNAL_MARKERS, resolveSafePath, type SafePath } from "./paths";
import type { ParsedParams } from "./rpc";

/**
 * Characters of a long matching line the helper sends back around the hit;
 * {@link searchPreview} then cuts the preview from it.
 */
const HIT_WINDOW_CHARS = 2000;
const LEADING_SLASHES = /^\/+/;

/** Limits of one search (tests inject tiny ones). */
export interface SearchLimits {
	maxEntries: number;
	timeBudgetMs: number;
}

export const DEFAULT_SEARCH_LIMITS: SearchLimits = {
	maxEntries: FILE_SEARCH_MAX_ENTRIES,
	timeBudgetMs: FILE_SEARCH_TIME_BUDGET_MS,
};

export interface SearchScope {
	owner: () => Owner | null;
	readonly root: string;
}

/** `/a/b` (search paths are rooted at the data dir with a leading slash). */
function rooted(rel: string): string {
	return `/${rel}`;
}

/** Host path of a walked file (its `rel` starts with the root's `rel`). */
function absolutePath(root: SafePath, rel: string): string {
	return join(root.abs, root.rel === "" ? rel : rel.slice(root.rel.length + 1));
}

/** Files whose content is searched: name filter, size and extension skips. */
function contentCandidates(
	files: SearchWalkFile[],
	maxFileBytes: number
): SearchWalkFile[] {
	return files.filter(
		(file) => file.size <= maxFileBytes && !isContentSearchSkipped(file.name)
	);
}

function nameOnlyResult(
	walk: SearchWalk,
	files: SearchWalkFile[],
	maxResults: number
): FsSearchResult {
	if (files.length > maxResults) {
		const last = files[maxResults - 1] as SearchWalkFile;
		return {
			matches: files.slice(0, maxResults).map((file) => ({
				path: rooted(file.rel),
				size: file.size,
			})),
			scanned: last.seen,
			truncated: true,
		};
	}
	return {
		matches: files.map((file) => ({ path: rooted(file.rel), size: file.size })),
		scanned: walk.scanned,
		truncated: walk.truncated,
	};
}

/**
 * v7 P7 `fs.search`: walk `root` as the game's file owner (owned reads),
 * breadth first, never following symlinks, skipping
 * {@link FILE_SEARCH_SKIP_DIRS} unless `includeSkipped`. `name` matches
 * the base name ({@link fileNameMatcher}); `content` is a literal line
 * match in text files up to `maxFileBytes` (binary files and
 * {@link isContentSearchSkipped} extensions are skipped). With both, a
 * file must match both. Only regular files are reported. Stops at
 * `maxResults`, the entry limit or the time budget with `truncated`.
 */
export async function searchFiles(
	scope: SearchScope,
	params: ParsedParams<"fs.search">,
	limits: SearchLimits = DEFAULT_SEARCH_LIMITS
): Promise<FsSearchResult> {
	try {
		const deadline = Date.now() + limits.timeBudgetMs;
		const root = await resolveSafePath(
			scope.root,
			params.root.replace(LEADING_SLASHES, "")
		);
		const owner = scope.owner();
		const walk = await runFsRead<SearchWalk>(owner, {
			deadline,
			dir: root.abs,
			hide: [...INTERNAL_MARKERS],
			maxEntries: limits.maxEntries,
			op: "searchWalk",
			rel: root.rel,
			skipDirs: params.includeSkipped ? [] : [...FILE_SEARCH_SKIP_DIRS],
		});
		const { content, name } = params;
		const matchesName = name === undefined ? null : fileNameMatcher(name);
		const named = matchesName
			? walk.files.filter((file) => matchesName(file.name))
			: walk.files;
		if (content === undefined) {
			return nameOnlyResult(walk, named, params.maxResults);
		}
		const candidates = contentCandidates(named, params.maxFileBytes);
		if (candidates.length === 0) {
			return { matches: [], scanned: walk.scanned, truncated: walk.truncated };
		}
		const grep = await runFsRead<SearchGrep>(owner, {
			caseSensitive: params.caseSensitive,
			deadline,
			files: candidates.map((file) => absolutePath(root, file.rel)),
			maxFileBytes: params.maxFileBytes,
			maxMatches: params.maxResults,
			maxMatchesPerFile: FILE_SEARCH_MAX_MATCHES_PER_FILE,
			needle: content,
			op: "searchGrep",
			root: root.abs,
			sniffBytes: FILE_SEARCH_BINARY_SNIFF_BYTES,
			windowChars: HIT_WINDOW_CHARS,
		});
		const matches: FileSearchMatch[] = grep.hits.map((hit) => {
			const file = candidates[hit.file] as SearchWalkFile;
			return {
				line: hit.line,
				path: rooted(file.rel),
				preview: searchPreview(hit.text, content, params.caseSensitive),
				size: file.size,
			};
		});
		return {
			matches,
			scanned: walk.scanned,
			truncated: walk.truncated || grep.truncated,
		};
	} catch (error) {
		throw toAgentError(error);
	}
}
