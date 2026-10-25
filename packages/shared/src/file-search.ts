import { z } from "zod";

/**
 * v7 P7: file search in the file manager (name and content).
 *
 *   GET /api/servers/:id/files/search?root=&name=&content=&limit= -> FsSearchResult   [files.read]
 *
 * The server forwards the query to the agent RPC `fs.search` (feature
 * `fs-search`; older agents give 409 `agent_outdated`). The agent walks
 * `root` as the game uid (owned reads), never follows symlinks, skips
 * {@link FILE_SEARCH_SKIP_DIRS} and binary files, and stops after
 * {@link FILE_SEARCH_MAX_ENTRIES} entries or {@link FILE_SEARCH_TIME_BUDGET_MS}
 * with `truncated: true`. The AI assistant gets a `searchFiles` tool
 * (`files.read`) over the same RPC.
 */

export const FILE_SEARCH_QUERY_MAX_CHARS = 200;
export const FILE_SEARCH_DEFAULT_RESULTS = 200;
export const FILE_SEARCH_MAX_RESULTS = 500;
/** Files larger than this are matched by name only (content search skips them). */
export const FILE_SEARCH_DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
export const FILE_SEARCH_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Directory entries visited before the walk stops (`truncated`). */
export const FILE_SEARCH_MAX_ENTRIES = 20_000;
/** Wall-clock budget of one search on the agent (`truncated` when hit). */
export const FILE_SEARCH_TIME_BUDGET_MS = 5000;
/** RPC timeout the control plane uses for `fs.search` (budget + transfer slack). */
export const FILE_SEARCH_RPC_TIMEOUT_MS = 20_000;
/** Content matches reported per file (each with its own line). */
export const FILE_SEARCH_MAX_MATCHES_PER_FILE = 5;
/** Max characters of a content match preview (the matching line, trimmed around the hit). */
export const FILE_SEARCH_PREVIEW_MAX_CHARS = 200;
/** A file whose first bytes contain NUL is treated as binary and skipped for content. */
export const FILE_SEARCH_BINARY_SNIFF_BYTES = 8192;
/** Directory names never descended into unless `includeSkipped` (world regions, backups, Steam content). */
export const FILE_SEARCH_SKIP_DIRS = [
	"region",
	"entities",
	"poi",
	"backups",
	".alchemy",
	"steamapps",
	".git",
	"node_modules",
] as const;
/** Extensions skipped for content search (always matchable by name). */
export const FILE_SEARCH_SKIP_EXTENSIONS = [
	".jar",
	".zip",
	".gz",
	".tgz",
	".tar",
	".7z",
	".mca",
	".mcr",
	".dat",
	".nbt",
	".png",
	".jpg",
	".ogg",
	".so",
	".dll",
	".exe",
	".vpk",
	".bsp",
	".dem",
] as const;

const Query = z.string().trim().min(1).max(FILE_SEARCH_QUERY_MAX_CHARS);

/** Agent RPC `fs.search` params. At least one of `name` and `content` is required. */
export const FsSearchParamsSchema = z
	.object({
		/** Case-sensitive content match (default false). */
		caseSensitive: z.boolean().default(false),
		/** Literal text searched line by line (no regex). */
		content: Query.optional(),
		/** Descend into {@link FILE_SEARCH_SKIP_DIRS} too (default false). */
		includeSkipped: z.boolean().default(false),
		maxFileBytes: z
			.number()
			.int()
			.min(1)
			.max(FILE_SEARCH_MAX_FILE_BYTES)
			.default(FILE_SEARCH_DEFAULT_MAX_FILE_BYTES),
		maxResults: z
			.number()
			.int()
			.min(1)
			.max(FILE_SEARCH_MAX_RESULTS)
			.default(FILE_SEARCH_DEFAULT_RESULTS),
		/**
		 * Base name filter: a glob when it contains `*` or `?`, else a
		 * substring; case-insensitive (see {@link fileNameMatcher}).
		 */
		name: Query.optional(),
		/** Directory to search, same path rules as `fs.list`. */
		root: z.string().max(4096).default("/"),
	})
	.refine(
		(params) => params.name !== undefined || params.content !== undefined,
		{
			message: "Give a name or content to search for",
			path: ["name"],
		}
	);
export type FsSearchParams = z.input<typeof FsSearchParamsSchema>;

export const FileSearchMatchSchema = z.object({
	/** 1-based line of a content match; absent for a name-only match. */
	line: z.number().int().min(1).optional(),
	/** Path from the data dir root, with a leading `/` (as `fs.list` paths). */
	path: z.string(),
	/** The matching line, trimmed to {@link FILE_SEARCH_PREVIEW_MAX_CHARS}. */
	preview: z.string().max(FILE_SEARCH_PREVIEW_MAX_CHARS).optional(),
	size: z.number().int().min(0),
});
export type FileSearchMatch = z.infer<typeof FileSearchMatchSchema>;

export const FsSearchResultSchema = z.object({
	matches: z.array(FileSearchMatchSchema).max(FILE_SEARCH_MAX_RESULTS),
	/** Entries visited. */
	scanned: z.number().int().min(0),
	/** The walk stopped early (entry or time budget, or `maxResults` reached). */
	truncated: z.boolean(),
});
export type FsSearchResult = z.infer<typeof FsSearchResultSchema>;

/** Query of `GET /api/servers/:id/files/search`. */
export const FileSearchQuerySchema = z
	.object({
		caseSensitive: z
			.enum(["true", "false"])
			.transform((value) => value === "true")
			.optional(),
		content: Query.optional(),
		limit: z.coerce
			.number()
			.int()
			.min(1)
			.max(FILE_SEARCH_MAX_RESULTS)
			.default(FILE_SEARCH_DEFAULT_RESULTS),
		name: Query.optional(),
		root: z.string().max(4096).default("/"),
	})
	.refine((query) => query.name !== undefined || query.content !== undefined, {
		message: "Give a name or content to search for",
		path: ["name"],
	});
export type FileSearchQuery = z.input<typeof FileSearchQuerySchema>;

const GLOB_CHARS = /[*?]/;
const STAR_RUNS = /\*+/g;

/**
 * Base-name matcher shared by the agent and clients: a glob (`*`, `?`)
 * anchored to the whole name when the pattern contains one, else a
 * substring match. Case-insensitive. Globs use a linear matcher, never a
 * regex, so no pattern can backtrack catastrophically.
 */
export function fileNameMatcher(pattern: string): (name: string) => boolean {
	const needle = pattern.trim().toLowerCase();
	if (!GLOB_CHARS.test(needle)) {
		return (name) => name.toLowerCase().includes(needle);
	}
	const glob = needle.replace(STAR_RUNS, "*");
	return (name) => globMatch(glob, name.toLowerCase());
}

/** Iterative `*`/`?` match with backtrack-to-last-star: O(pattern * name), no regex. */
function globMatch(glob: string, text: string): boolean {
	let g = 0;
	let t = 0;
	let star = -1;
	let mark = 0;
	while (t < text.length) {
		if (g < glob.length && (glob[g] === "?" || glob[g] === text[t])) {
			g += 1;
			t += 1;
		} else if (g < glob.length && glob[g] === "*") {
			star = g;
			mark = t;
			g += 1;
		} else if (star === -1) {
			return false;
		} else {
			g = star + 1;
			mark += 1;
			t = mark;
		}
	}
	while (g < glob.length && glob[g] === "*") {
		g += 1;
	}
	return g === glob.length;
}

/** Whether content search skips a file by extension ({@link FILE_SEARCH_SKIP_EXTENSIONS}). */
export function isContentSearchSkipped(name: string): boolean {
	const lower = name.toLowerCase();
	return FILE_SEARCH_SKIP_EXTENSIONS.some((extension) =>
		lower.endsWith(extension)
	);
}

/**
 * Preview of a matching line: the line trimmed, cut to
 * {@link FILE_SEARCH_PREVIEW_MAX_CHARS} around the first hit.
 */
export function searchPreview(
	line: string,
	needle: string,
	caseSensitive = false
): string {
	const text = line.trim();
	if (text.length <= FILE_SEARCH_PREVIEW_MAX_CHARS) {
		return text;
	}
	const haystack = caseSensitive ? text : text.toLowerCase();
	const at = Math.max(
		0,
		haystack.indexOf(caseSensitive ? needle : needle.toLowerCase())
	);
	const half = Math.floor((FILE_SEARCH_PREVIEW_MAX_CHARS - 2) / 2);
	const start = Math.max(
		0,
		Math.min(at - half, text.length - (FILE_SEARCH_PREVIEW_MAX_CHARS - 2))
	);
	const slice = text.slice(start, start + FILE_SEARCH_PREVIEW_MAX_CHARS - 2);
	return `${start > 0 ? "…" : ""}${slice}${start + slice.length < text.length ? "…" : ""}`;
}
