/**
 * Path helpers for the file manager. All paths are relative to the server data
 * root, use "/" separators and never start with "/" ("" is the root), matching
 * `FileEntry.path` in the agent protocol.
 */

const SLASHES = /\/+/g;
const INVALID_NAME_CHARS = /[\\/\0]/;
const OCTAL_MODE = /^[0-7]{3,4}$/;

/** Normalize a user-supplied path: strip leading/trailing slashes, collapse "//" and resolve "." / "..". */
export function normalizePath(path: string): string {
	const parts: string[] = [];
	for (const part of path.replace(SLASHES, "/").split("/")) {
		if (part === "" || part === ".") {
			continue;
		}
		if (part === "..") {
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return parts.join("/");
}

export function joinPath(...segments: string[]): string {
	return normalizePath(segments.filter(Boolean).join("/"));
}

export function dirname(path: string): string {
	const normalized = normalizePath(path);
	const index = normalized.lastIndexOf("/");
	return index === -1 ? "" : normalized.slice(0, index);
}

export function basename(path: string): string {
	const normalized = normalizePath(path);
	const index = normalized.lastIndexOf("/");
	return index === -1 ? normalized : normalized.slice(index + 1);
}

/** Lower-case extension without the dot, handling double extensions like "tar.gz". */
export function extension(path: string): string {
	const name = basename(path).toLowerCase();
	if (name.endsWith(".tar.gz")) {
		return "tar.gz";
	}
	const index = name.lastIndexOf(".");
	return index <= 0 ? "" : name.slice(index + 1);
}

/** Breadcrumb segments for a path: [{ name: "world", path: "world" }, ...]. */
export function pathSegments(path: string): { name: string; path: string }[] {
	const parts = normalizePath(path).split("/").filter(Boolean);
	return parts.map((name, index) => ({
		name,
		path: parts.slice(0, index + 1).join("/"),
	}));
}

/** Returns an error message when `name` is not a valid single file name. */
export function validateFileName(name: string): string | null {
	const trimmed = name.trim();
	if (!trimmed) {
		return "Name is required";
	}
	if (trimmed === "." || trimmed === "..") {
		return "Invalid name";
	}
	if (INVALID_NAME_CHARS.test(trimmed)) {
		return "Name cannot contain slashes";
	}
	if (trimmed.length > 255) {
		return "Name is too long";
	}
	return null;
}

export function isValidMode(mode: string): boolean {
	return OCTAL_MODE.test(mode);
}

const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "tar.gz", "tgz"]);

export function isArchive(path: string): boolean {
	return ARCHIVE_EXTENSIONS.has(extension(path));
}

/** Strip a known archive extension, for a default extraction folder name. */
export function stripArchiveExtension(name: string): string {
	const ext = extension(name);
	if (!ARCHIVE_EXTENSIONS.has(ext)) {
		return name;
	}
	return name.slice(0, name.length - ext.length - 1) || name;
}

const MONACO_LANGUAGES: Record<string, string> = {
	bash: "shell",
	cfg: "ini",
	conf: "ini",
	css: "css",
	env: "ini",
	html: "html",
	ini: "ini",
	java: "java",
	js: "javascript",
	json: "json",
	json5: "json",
	lua: "lua",
	md: "markdown",
	mjs: "javascript",
	properties: "ini",
	py: "python",
	sh: "shell",
	sql: "sql",
	toml: "ini",
	ts: "typescript",
	vdf: "plaintext",
	xml: "xml",
	yaml: "yaml",
	yml: "yaml",
};

/** Monaco language id for a file path. */
export function languageForPath(path: string): string {
	return MONACO_LANGUAGES[extension(path)] ?? "plaintext";
}

/**
 * Files tab URL with the directory (`path`), the open file (`edit`) and the
 * editor line to reveal (`line`, v7 P7) as search params.
 */
export function filesHref(
	base: string,
	params: { path?: string; edit?: string; line?: number }
): string {
	const search = new URLSearchParams();
	if (params.path) {
		search.set("path", params.path);
	}
	if (params.edit) {
		search.set("edit", params.edit);
		if (params.line !== undefined && params.line >= 1) {
			search.set("line", String(Math.floor(params.line)));
		}
	}
	const qs = search.toString();
	return qs ? `${base}?${qs}` : base;
}

/** Convert an octal mode ("755") to rwx flags per class (owner, group, other). */
export function modeToFlags(mode: string): boolean[][] {
	const digits = mode.slice(-3).padStart(3, "0");
	return [...digits].map((digit) => {
		const value = Number.parseInt(digit, 8) || 0;
		return [value >= 4, Math.floor(value / 2) % 2 === 1, value % 2 === 1];
	});
}

export function flagsToMode(flags: boolean[][]): string {
	return flags
		.map(([r, w, x]) => String((r ? 4 : 0) + (w ? 2 : 0) + (x ? 1 : 0)))
		.join("");
}

/** "rwxr-xr-x" style rendering of an octal mode. */
export function modeToString(mode: string): string {
	return modeToFlags(mode)
		.map(([r, w, x]) => `${r ? "r" : "-"}${w ? "w" : "-"}${x ? "x" : "-"}`)
		.join("");
}

const LINE_PARAM = /^[1-9]\d{0,8}$/;

/** The `line` search param as a 1-based line, or null. */
export function parseLineParam(value: string | null): number | null {
	return value && LINE_PARAM.test(value) ? Number(value) : null;
}
