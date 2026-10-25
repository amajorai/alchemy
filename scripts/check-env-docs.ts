/**
 * v7 M14: environment variables vs the self-hosting docs.
 *
 *   bun scripts/check-env-docs.ts     exit 1 with the missing and stale names
 *
 * Known variables come from the varlock schemas (`^NAME=` lines of
 * apps/{server,web,native,fumadocs}/.env.schema and packages/db/.env.schema),
 * the shared contract's env names (log drains, metrics, waker rotation,
 * host keys), the agent's `AGENT_ENV_KEYS`, the waker's `WAKER_ENV_KEYS`
 * and the infra stacks' `INFRA_ENV_KEYS` / `INFRA_ENV_PREFIXES`.
 *
 * Documented variables are the backticked names in the table rows of
 * apps/fumadocs/content/docs/self-hosting/{configuration,observability,
 * platform-stack}.mdx: a row documents every name it mentions, and the name
 * in a row's first cell must be a known variable (or prefix).
 *
 * Rules: every schema key is documented; every first-cell name is known;
 * `NAME_*` entries match as prefixes. {@link IGNORED} lists names the docs
 * may mention that are not ours (external tools, game containers).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AGENT_ENV_KEYS } from "../apps/agent/src/config";
import { WAKER_ENV_KEYS } from "../apps/waker/src/main";
import {
	INFRA_ENV_KEYS,
	INFRA_ENV_PREFIXES,
} from "../packages/infra/src/env-keys";
import { INFRA_HOST_KEYS_ENV } from "../packages/shared/src/fleet";
import {
	LOG_DRAIN_ENV,
	LOG_DRAIN_OPTIONAL_ENV,
	LOG_DRAIN_REQUIRED_ENV,
	METRICS_TOKEN_ENV,
} from "../packages/shared/src/observability";
import { WAKER_TOKEN_PREVIOUS_ENV } from "../packages/shared/src/waker";

export const ROOT = join(import.meta.dir, "..");

export const SCHEMA_FILES = [
	"apps/server/.env.schema",
	"apps/web/.env.schema",
	"apps/native/.env.schema",
	"apps/fumadocs/.env.schema",
	"packages/db/.env.schema",
] as const;

export const DOC_FILES = [
	"apps/fumadocs/content/docs/self-hosting/configuration.mdx",
	"apps/fumadocs/content/docs/self-hosting/observability.mdx",
	"apps/fumadocs/content/docs/self-hosting/platform-stack.mdx",
] as const;

/**
 * Names (or `PREFIX_*`) that need no row: the docs may mention them though
 * our code does not read them (external tools, game containers), or a
 * schema declares them without them being an operator setting.
 */
export const IGNORED: Readonly<Record<string, string>> = {
	ALCHEMY_PROFILE: "Alchemy CLI profile selection (external tool)",
	HCLOUD_ENDPOINT: "hcloud CLI / API endpoint override (external tool)",
	HTTPS_PROXY: "standard proxy variable read by Bun/Node, not by our code",
	"MINIO_*": "MinIO container of the local S3 setup (external image)",
	MOTD: "game container variable (itzg/minecraft-server)",
	NODE_ENV: "standard runtime mode; the platform sets it (production) itself",
	NODE_EXTRA_CA_CERTS: "standard Node/Bun CA bundle variable",
	"SRCDS_*": "game container variables (Source dedicated servers)",
	TYPE: "game container variable (itzg/minecraft-server server type)",
	"WXT_*": "browser extension build (WXT), see apps/extension",
};

const SCHEMA_KEY = /^([A-Z][A-Z0-9_]*)=/;
const TABLE_ROW = /^\s*\|/;
const TABLE_DIVIDER = /^\s*\|[\s:|-]+\|\s*$/;
const BACKTICKED = /`([^`]+)`/g;
/** An env-like name, optionally ending in `_*` (a prefix family). */
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*(?:_\*|_)?$/;
const PREFIX_SUFFIX = /_\*$|_$/;
const CELL_SEPARATOR = /(?<!\\)\|/;
/** All-caps words that are not variables (DNS record types, protocols). */
const NOT_VARIABLES = new Set([
	"AAAA",
	"CNAME",
	"HTTP",
	"HTTPS",
	"ICMP",
	"SRV",
	"TCP",
	"TXT",
	"UDP",
]);

export interface SchemaKey {
	readonly file: string;
	readonly name: string;
	readonly optional: boolean;
	readonly public: boolean;
}

/** `^NAME=` keys of a varlock schema with their `@optional` / `@public` decorators. */
export const parseSchemaKeys = (text: string, file: string): SchemaKey[] => {
	const keys: SchemaKey[] = [];
	let decorators: string[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("#")) {
			decorators.push(trimmed);
			continue;
		}
		const match = SCHEMA_KEY.exec(trimmed);
		if (match?.[1]) {
			const comments = decorators.join(" ");
			keys.push({
				file,
				name: match[1],
				optional: comments.includes("@optional"),
				public: comments.includes("@public"),
			});
		}
		decorators = [];
	}
	return keys;
};

const isEnvName = (token: string): boolean =>
	token.length >= 3 && ENV_NAME.test(token) && !NOT_VARIABLES.has(token);

export interface DocumentedNames {
	/** First-cell names: each must be a known variable or prefix. */
	readonly defined: Map<string, string>;
	/** Every env-like backticked name in a table row. */
	readonly mentioned: Set<string>;
}

/** Backticked env names in the table rows of an mdx page. */
export const parseDocNames = (
	text: string,
	file: string,
	into: DocumentedNames = { defined: new Map(), mentioned: new Set() }
): DocumentedNames => {
	for (const line of text.split("\n")) {
		if (!TABLE_ROW.test(line) || TABLE_DIVIDER.test(line)) {
			continue;
		}
		const cells = line.split(CELL_SEPARATOR).slice(1);
		const first = cells[0] ?? "";
		for (const [, token] of line.matchAll(BACKTICKED)) {
			if (token && isEnvName(token)) {
				into.mentioned.add(token);
			}
		}
		for (const [, token] of first.matchAll(BACKTICKED)) {
			if (token && isEnvName(token) && !into.defined.has(token)) {
				into.defined.set(token, file);
			}
		}
	}
	return into;
};

const prefixOf = (name: string): string | null =>
	PREFIX_SUFFIX.test(name) ? name.replace(PREFIX_SUFFIX, "_") : null;

export interface KnownNames {
	readonly names: Set<string>;
	readonly prefixes: string[];
}

/** Whether `name` (or the `PREFIX_*` family) is covered by `names`/`prefixes`. */
const covers = (known: KnownNames, name: string): boolean => {
	const prefix = prefixOf(name);
	if (prefix) {
		return (
			known.prefixes.includes(prefix) ||
			[...known.names].some((candidate) => candidate.startsWith(prefix))
		);
	}
	return (
		known.names.has(name) ||
		known.prefixes.some((candidate) => name.startsWith(candidate))
	);
};

export interface EnvDocsReport {
	/** Schema keys no docs table mentions. */
	readonly missing: SchemaKey[];
	/** First-cell names that are neither known nor ignored. */
	readonly stale: { file: string; name: string }[];
}

export const checkEnvDocs = (input: {
	readonly docs: DocumentedNames;
	readonly ignored?: Readonly<Record<string, string>>;
	readonly known: KnownNames;
	readonly schemaKeys: readonly SchemaKey[];
}): EnvDocsReport => {
	const ignored: KnownNames = {
		names: new Set(
			Object.keys(input.ignored ?? IGNORED).filter((name) => !prefixOf(name))
		),
		prefixes: Object.keys(input.ignored ?? IGNORED)
			.map(prefixOf)
			.filter((prefix): prefix is string => prefix !== null),
	};
	const documented: KnownNames = {
		names: input.docs.mentioned,
		prefixes: [...input.docs.mentioned]
			.map(prefixOf)
			.filter((prefix): prefix is string => prefix !== null),
	};
	const seen = new Set<string>();
	const missing = input.schemaKeys.filter((key) => {
		if (
			seen.has(key.name) ||
			covers(documented, key.name) ||
			covers(ignored, key.name)
		) {
			return false;
		}
		seen.add(key.name);
		return true;
	});
	const stale = [...input.docs.defined]
		.filter(([name]) => !(covers(input.known, name) || covers(ignored, name)))
		.map(([name, file]) => ({ file, name }))
		.sort((a, b) => a.name.localeCompare(b.name));
	return { missing, stale };
};

/** Every variable our code reads, from the schemas and the exported lists. */
export const knownNames = (schemaKeys: readonly SchemaKey[]): KnownNames => ({
	names: new Set([
		...schemaKeys.map((key) => key.name),
		LOG_DRAIN_ENV.drain,
		LOG_DRAIN_ENV.opsAlertWebhook,
		...Object.values(LOG_DRAIN_REQUIRED_ENV).flat(),
		...Object.values(LOG_DRAIN_OPTIONAL_ENV).flat(),
		METRICS_TOKEN_ENV,
		WAKER_TOKEN_PREVIOUS_ENV,
		INFRA_HOST_KEYS_ENV,
		...AGENT_ENV_KEYS,
		...WAKER_ENV_KEYS,
		...INFRA_ENV_KEYS,
	]),
	prefixes: [...INFRA_ENV_PREFIXES],
});

export const runEnvDocsCheck = (root: string = ROOT): EnvDocsReport => {
	const schemaKeys = SCHEMA_FILES.flatMap((file) =>
		parseSchemaKeys(readFileSync(join(root, file), "utf8"), file)
	);
	const docs: DocumentedNames = { defined: new Map(), mentioned: new Set() };
	for (const file of DOC_FILES) {
		parseDocNames(readFileSync(join(root, file), "utf8"), file, docs);
	}
	return checkEnvDocs({ docs, known: knownNames(schemaKeys), schemaKeys });
};

export const formatEnvDocsReport = (report: EnvDocsReport): string => {
	const lines: string[] = [];
	if (report.missing.length > 0) {
		lines.push(
			`Undocumented (add a row to ${DOC_FILES[0]}):`,
			...report.missing.map(
				(key) =>
					`  ${key.name}  (${key.file}${key.optional ? ", optional" : ""}${key.public ? ", public" : ""})`
			)
		);
	}
	if (report.stale.length > 0) {
		lines.push(
			"Documented but not read anywhere (remove the row, or add the name to IGNORED with a reason):",
			...report.stale.map((entry) => `  ${entry.name}  (${entry.file})`)
		);
	}
	return lines.length > 0
		? lines.join("\n")
		: "env docs: every variable is documented and every documented variable exists";
};

if (import.meta.main) {
	const report = runEnvDocsCheck();
	const output = formatEnvDocsReport(report);
	const failed = report.missing.length + report.stale.length > 0;
	(failed ? console.error : console.log)(output);
	process.exit(failed ? 1 : 0);
}
