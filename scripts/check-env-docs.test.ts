import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
	checkEnvDocs,
	type DocumentedNames,
	formatEnvDocsReport,
	knownNames,
	parseDocNames,
	parseSchemaKeys,
	ROOT,
	runEnvDocsCheck,
	SCHEMA_FILES,
} from "./check-env-docs";

/** `process.env.X`, `env.X`, `optional(env, "X")`, `requireEnv(env, "X")`, `env["X"]`. */
const ENV_READ =
	/(?:\benv\.([A-Z][A-Z0-9_]+))|(?:(?:optional|requireEnv)\(env, "([A-Z][A-Z0-9_]+)"\))|(?:env\["([A-Z][A-Z0-9_]+)"\])/g;
/** Read by the runtime, not an operator setting. */
const RUNTIME_ONLY = new Set(["INVOCATION_ID"]);

const schema = `# @defaultRequired=true
# @public @type=port
PORT=3000

# A comment
# @optional
SECRET_THING=

# @public @optional
PUBLIC_THING=x
`;

const docs = `
| Variable | Default | Description |
| --- | --- | --- |
| \`PORT\` | \`3000\` | HTTP port. See \`SECRET_THING\` |
| \`OLD_NAME\` | – | gone |
| \`FAMILY_*\` | – | prefix family |
| \`MINIO_ROOT_USER\` | – | external |
| \`SRV\` | – | not a variable |

Outside a table: \`PUBLIC_THING\`
`;

const parseDocs = (text: string): DocumentedNames =>
	parseDocNames(text, "docs.mdx");

describe("check-env-docs", () => {
	test("parses schema keys with their decorators", () => {
		expect(parseSchemaKeys(schema, "s")).toEqual([
			{ file: "s", name: "PORT", optional: false, public: true },
			{ file: "s", name: "SECRET_THING", optional: true, public: false },
			{ file: "s", name: "PUBLIC_THING", optional: true, public: true },
		]);
	});

	test("reads backticked names from table rows only", () => {
		const parsed = parseDocs(docs);
		expect([...parsed.defined.keys()]).toEqual([
			"PORT",
			"OLD_NAME",
			"FAMILY_*",
			"MINIO_ROOT_USER",
		]);
		expect(parsed.mentioned.has("SECRET_THING")).toBe(true);
		expect(parsed.mentioned.has("PUBLIC_THING")).toBe(false);
		expect(parsed.mentioned.has("SRV")).toBe(false);
	});

	test("reports undocumented schema keys and stale documented names", () => {
		const schemaKeys = parseSchemaKeys(schema, "s");
		const report = checkEnvDocs({
			docs: parseDocs(docs),
			ignored: { "MINIO_*": "external" },
			known: {
				names: new Set(["PORT", "SECRET_THING"]),
				prefixes: ["FAMILY_"],
			},
			schemaKeys,
		});
		expect(report.missing.map((key) => key.name)).toEqual(["PUBLIC_THING"]);
		expect(report.stale).toEqual([{ file: "docs.mdx", name: "OLD_NAME" }]);
		const text = formatEnvDocsReport(report);
		expect(text).toContain("PUBLIC_THING");
		expect(text).toContain("OLD_NAME");
	});

	test("prefix families match both ways", () => {
		const report = checkEnvDocs({
			docs: parseDocs("| `BACKUP_*` | x |\n| `PLATFORM_API_ENV_FOO` | y |"),
			ignored: {},
			known: {
				names: new Set(["BACKUP_BUCKET"]),
				prefixes: ["PLATFORM_API_ENV_"],
			},
			schemaKeys: [
				{ file: "s", name: "BACKUP_BUCKET", optional: true, public: false },
			],
		});
		expect(report).toEqual({ missing: [], stale: [] });
	});

	test("every variable the infra stacks read is a known variable", () => {
		const schemaKeys = SCHEMA_FILES.flatMap((file) =>
			parseSchemaKeys(readFileSync(join(ROOT, file), "utf8"), file)
		);
		const known = knownNames(schemaKeys);
		const dir = join(ROOT, "packages/infra/src");
		const unknown = new Set<string>();
		for (const file of readdirSync(dir).filter((name) =>
			name.endsWith(".ts")
		)) {
			const text = readFileSync(join(dir, file), "utf8");
			for (const match of text.matchAll(ENV_READ)) {
				const name = match[1] ?? match[2] ?? match[3];
				if (
					name &&
					!RUNTIME_ONLY.has(name) &&
					!known.names.has(name) &&
					!known.prefixes.some((prefix) => name.startsWith(prefix))
				) {
					unknown.add(name);
				}
			}
		}
		expect([...unknown]).toEqual([]);
	});

	test("the repository docs match the code", () => {
		const report = runEnvDocsCheck();
		if (report.missing.length + report.stale.length > 0) {
			throw new Error(formatEnvDocsReport(report));
		}
		expect(report).toEqual({ missing: [], stale: [] });
	});
});
