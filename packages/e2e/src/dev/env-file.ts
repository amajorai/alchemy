/**
 * Pure helpers of `bun run setup` (M17): read and merge dotenv text without
 * ever overwriting a value the developer set.
 */

const ACTIVE_LINE = /^([A-Z][A-Z0-9_]*)=(.*)$/;
const COMMENTED_LINE = /^#\s*([A-Z][A-Z0-9_]*)=/;
const QUOTED = /^(["'])(.*)\1$/;
const INLINE_COMMENT = /\s+#.*$/;
const PACKAGE_MANAGER = /^bun@(\d+\.\d+\.\d+)$/;

/** Values of the active `KEY=value` lines (quotes and inline comments removed). */
export function envValues(text: string): Map<string, string> {
	const values = new Map<string, string>();
	for (const raw of text.split("\n")) {
		const match = ACTIVE_LINE.exec(raw.trim());
		if (!match?.[1]) {
			continue;
		}
		const value = (match[2] ?? "").trim();
		const quoted = QUOTED.exec(value);
		values.set(
			match[1],
			quoted ? (quoted[2] ?? "") : value.replace(INLINE_COMMENT, "")
		);
	}
	return values;
}

/**
 * True for a value that is not a real setting: empty, or the
 * `.env.example` placeholder (`change-me…`).
 */
export function isPlaceholder(value: string | undefined): boolean {
	const trimmed = value?.trim() ?? "";
	return trimmed === "" || trimmed.toLowerCase().startsWith("change-me");
}

export interface EnvMerge {
	/** Keys that received a value. */
	filled: string[];
	/** Keys skipped because the developer already set them. */
	kept: string[];
	text: string;
}

/**
 * Give each key of `fills` a value in dotenv `text`, never overwriting a
 * real value: an active line with a placeholder value is replaced, a
 * commented-out `# KEY=` line is uncommented in place, otherwise the line is
 * appended. Keys outside `schemaKeys` (the app's `.env.schema`) are ignored,
 * so a fill can never introduce an undeclared variable.
 */
export function mergeEnvText(
	text: string,
	fills: Readonly<Record<string, string>>,
	schemaKeys: readonly string[]
): EnvMerge {
	const lines = text.split("\n");
	const filled: string[] = [];
	const kept: string[] = [];
	const declared = new Set(schemaKeys);
	for (const [key, value] of Object.entries(fills)) {
		if (!declared.has(key)) {
			continue;
		}
		const active = lines.findIndex(
			(line) => ACTIVE_LINE.exec(line.trim())?.[1] === key
		);
		if (active !== -1) {
			const current = envValues(lines[active] ?? "").get(key);
			if (isPlaceholder(current)) {
				lines[active] = `${key}=${value}`;
				filled.push(key);
			} else {
				kept.push(key);
			}
			continue;
		}
		const commented = lines.findIndex(
			(line) => COMMENTED_LINE.exec(line.trim())?.[1] === key
		);
		if (commented === -1) {
			if (lines.at(-1) === "") {
				lines.splice(-1, 0, `${key}=${value}`);
			} else {
				lines.push(`${key}=${value}`);
			}
		} else {
			lines[commented] = `${key}=${value}`;
		}
		filled.push(key);
	}
	return { filled, kept, text: lines.join("\n") };
}

/**
 * Null when the running Bun matches the root `packageManager` (`bun@x.y.z`),
 * else a message saying what to install.
 */
export function bunVersionProblem(
	running: string,
	packageManager: string | undefined
): string | null {
	const wanted = PACKAGE_MANAGER.exec(packageManager ?? "")?.[1];
	if (!wanted) {
		return `the root package.json has no "packageManager": "bun@x.y.z" (got ${JSON.stringify(packageManager ?? null)})`;
	}
	if (running === wanted) {
		return null;
	}
	return `this repository needs Bun ${wanted} (package.json "packageManager"), but Bun ${running} is running; install it with: curl -fsSL https://bun.sh/install | bash -s "bun-v${wanted}"`;
}
