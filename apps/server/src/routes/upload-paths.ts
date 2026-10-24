export class UploadPathError extends Error {}

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SEPARATORS = /[\\/]+/;
const MAX_SEGMENT = 255;
const MAX_DEPTH = 32;

/**
 * Normalize a multipart filename (which may carry a relative path from a
 * folder upload, e.g. "plugins/Essentials/config.yml") into a safe relative
 * path. Rejects "..", control characters and empty names.
 */
export function sanitizeUploadName(name: string): string {
	if (!name || CONTROL_CHARS.test(name)) {
		throw new UploadPathError(`Invalid file name "${name}"`);
	}
	const segments = name.split(SEPARATORS).filter((s) => s !== "" && s !== ".");
	if (segments.length === 0) {
		throw new UploadPathError(`Invalid file name "${name}"`);
	}
	if (segments.length > MAX_DEPTH) {
		throw new UploadPathError(`Path too deep: "${name}"`);
	}
	for (const segment of segments) {
		if (
			segment === ".." ||
			segment.length > MAX_SEGMENT ||
			segment.trim() === ""
		) {
			throw new UploadPathError(`Invalid path segment in "${name}"`);
		}
	}
	return segments.join("/");
}

/** Join the target directory and a sanitized relative name ("" = data root). */
export function joinUploadPath(dir: string, relative: string): string {
	const base = dir
		.split(SEPARATORS)
		.filter((s) => s !== "" && s !== ".")
		.join("/");
	if (base.split("/").includes("..")) {
		throw new UploadPathError("Invalid target directory");
	}
	return base ? `${base}/${relative}` : relative;
}
