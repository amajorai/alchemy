/**
 * Generate the docs site's API reference from the route registry (v4 F3).
 *
 * Builds the same OpenAPI 3.1 document the API serves at `/api/openapi.json`
 * (`buildOpenApiDocument(API_ROUTES)` from `@alchemy/shared/openapi`) and
 * writes one MDX page per tag to `apps/fumadocs/content/docs/api/reference/`:
 * method, path, auth, permission, version, and the query, request and
 * response JSON schemas in collapsible blocks. fumadocs-openapi would need a
 * newer fumadocs than the docs app pins, so the pages are plain MDX.
 *
 *   bun scripts/generate-api-reference.ts           # (re)write the pages
 *   bun scripts/generate-api-reference.ts --check   # exit 1 when a page is stale (CI)
 *
 * The output is deterministic: run it after changing a route or schema in
 * `packages/shared` and commit the result.
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
	API_ROUTES,
	type ApiRoute,
	buildOpenApiDocument,
	type RouteAccess,
	type RouteAuth,
} from "../packages/shared/src/openapi";

export const REFERENCE_DIR = join(
	import.meta.dir,
	"..",
	"apps",
	"fumadocs",
	"content",
	"docs",
	"api",
	"reference"
);

/** Placeholder origin in the generated document (pages only show paths). */
const DOC_SERVER_URL = "https://api.example.com";
const DOC_VERSION = "v4";

type JsonObject = Record<string, unknown>;

export interface ReferencePage {
	/** Number of operations on the page. */
	count: number;
	slug: string;
	tag: string;
}

export interface GeneratedReference {
	/** File name (relative to the reference dir) -> content. */
	files: Map<string, string>;
	pages: ReferencePage[];
}

const AUTH_LABELS: Record<RouteAuth, string> = {
	operator: "Operator session (`ADMIN_EMAILS`)",
	public: "None (public)",
	session: "Session only (API keys get `403 session_required`)",
	user: "Session or API key",
};

const RESPONSE_KIND_LABELS: Record<string, string> = {
	file: "File download (`Content-Disposition: attachment`)",
	multipart: "JSON, request is `multipart/form-data`",
	redirect: "`302` redirect to a short-lived presigned URL",
	stream: "Server-sent text stream",
	svg: "`image/svg+xml`",
	websocket: "WebSocket upgrade (`101`)",
};

const NON_SLUG = /[^a-z0-9]+/g;
const EDGE_HYPHENS = /^-+|-+$/g;
const MDX_SPECIAL = /[{}<>]/g;
const INLINE_CODE = /(`[^`]*`)/;

/** `"Account"` -> `"account"`, `"Public status"` -> `"public-status"`. */
export function tagSlug(tag: string): string {
	return tag.toLowerCase().replace(NON_SLUG, "-").replace(EDGE_HYPHENS, "");
}

/** Escape MDX expression and JSX characters outside inline code spans. */
export function escapeMdxText(text: string): string {
	return text
		.split(INLINE_CODE)
		.map((part) =>
			part.startsWith("`") && part.endsWith("`") && part.length > 1
				? part
				: part.replace(MDX_SPECIAL, (char) => `\\${char}`)
		)
		.join("");
}

/** Escape a JSX attribute value written in double quotes. */
function escapeAttribute(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

export function accessLabel(access: RouteAccess | undefined): string | null {
	if (access === undefined) {
		return null;
	}
	if (access === "owner") {
		return "Server owner";
	}
	if (access === "member") {
		return "Any access to the server";
	}
	const list = typeof access === "string" ? [access] : [...access];
	return list.map((permission) => `\`${permission}\``).join(" + ");
}

/** Values whose one-line JSON is at most this long stay on one line. */
const INLINE_JSON_MAX_CHARS = 72;

/** One-line JSON with a space after `,` and `:` (`{ "a": [1, 2] }`). */
function inlineJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(inlineJson).join(", ")}]`;
	}
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as JsonObject).map(
			([key, item]) => `${JSON.stringify(key)}: ${inlineJson(item)}`
		);
		return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
	}
	return JSON.stringify(value);
}

/**
 * Pretty-print JSON like `JSON.stringify(value, null, 2)`, but keep small
 * objects and arrays on one line so long schemas stay readable.
 */
export function formatJson(value: unknown, indent = ""): string {
	const inline = inlineJson(value);
	if (
		value === null ||
		typeof value !== "object" ||
		indent.length + inline.length <= INLINE_JSON_MAX_CHARS
	) {
		return inline;
	}
	const inner = `${indent}  `;
	if (Array.isArray(value)) {
		const items = value.map((item) => `${inner}${formatJson(item, inner)}`);
		return `[\n${items.join(",\n")}\n${indent}]`;
	}
	const entries = Object.entries(value as JsonObject).map(
		([key, item]) =>
			`${inner}${JSON.stringify(key)}: ${formatJson(item, inner)}`
	);
	return entries.length === 0 ? "{}" : `{\n${entries.join(",\n")}\n${indent}}`;
}

function jsonBlock(title: string, value: unknown): string {
	return [
		`<Accordion title="${escapeAttribute(title)}">`,
		"",
		"```json",
		formatJson(value),
		"```",
		"",
		"</Accordion>",
	].join("\n");
}

function operationOf(document: JsonObject, route: ApiRoute): JsonObject {
	const paths = document.paths as Record<string, Record<string, JsonObject>>;
	const operation = paths[route.path]?.[route.method.toLowerCase()];
	if (!operation) {
		throw new Error(
			`Route ${route.method} ${route.path} is missing from the OpenAPI document`
		);
	}
	return operation;
}

function schemaBlocks(operation: JsonObject): string[] {
	const blocks: string[] = [];
	const parameters = (operation.parameters as JsonObject[] | undefined) ?? [];
	const query = parameters.filter((parameter) => parameter.in === "query");
	if (query.length > 0) {
		blocks.push(
			jsonBlock(
				"Query parameters",
				Object.fromEntries(
					query.map((parameter) => [
						parameter.name,
						{
							required: parameter.required,
							...(parameter.schema as JsonObject),
						},
					])
				)
			)
		);
	}
	const body = operation.requestBody as
		| { content: Record<string, { schema: unknown }> }
		| undefined;
	const bodySchema = body?.content["application/json"]?.schema;
	if (bodySchema) {
		blocks.push(jsonBlock("Request body", bodySchema));
	}
	const responses = operation.responses as Record<
		string,
		{ content?: Record<string, { schema: unknown }> } | undefined
	>;
	const okSchema = responses["200"]?.content?.["application/json"]?.schema;
	if (okSchema) {
		blocks.push(jsonBlock("Response 200", okSchema));
	}
	return blocks;
}

function renderOperation(route: ApiRoute, operation: JsonObject): string {
	const rows: [string, string][] = [["Auth", AUTH_LABELS[route.auth]]];
	const access = accessLabel(route.access);
	if (access) {
		rows.push(["Permission", access]);
	}
	if (route.responseKind && route.responseKind !== "json") {
		rows.push([
			"Response",
			RESPONSE_KIND_LABELS[route.responseKind] ?? route.responseKind,
		]);
	}
	rows.push(
		["Since", route.since],
		["Operation id", `\`${String(operation.operationId)}\``]
	);
	const lines = [
		`## \`${route.method} ${route.path}\``,
		"",
		`${escapeMdxText(route.summary)}.`,
		"",
		"| | |",
		"| --- | --- |",
		...rows.map(([label, value]) => `| ${label} | ${value} |`),
	];
	const blocks = schemaBlocks(operation);
	if (blocks.length > 0) {
		lines.push(
			"",
			'<Accordions type="multiple">',
			"",
			blocks.join("\n\n"),
			"",
			"</Accordions>"
		);
	}
	return lines.join("\n");
}

const HEADER_NOTE =
	"{/* Generated by scripts/generate-api-reference.ts from @alchemy/shared/openapi. Do not edit by hand. */}";

function renderTagPage(
	tag: string,
	routes: readonly ApiRoute[],
	document: JsonObject
): string {
	const count = routes.length;
	return [
		"---",
		`title: ${tag}`,
		`description: Generated reference for the ${count} ${tag} route${count === 1 ? "" : "s"} (auth, permission and JSON schemas).`,
		"---",
		"",
		HEADER_NOTE,
		"",
		"Schemas are the JSON Schema form of the zod contract in `packages/shared`. Errors use the shared `ApiError` body described in the [API overview](/docs/api#errors).",
		"",
		routes
			.map((route) => renderOperation(route, operationOf(document, route)))
			.join("\n\n"),
		"",
	].join("\n");
}

function renderIndexPage(
	pages: readonly ReferencePage[],
	total: number
): string {
	return [
		"---",
		"title: Reference",
		`description: Every public route (${total}) with its auth, permission and schemas, generated from the OpenAPI document.`,
		"icon: FileCode",
		"---",
		"",
		HEADER_NOTE,
		"",
		"These pages are generated from the same route registry that the API serves as an OpenAPI 3.1 document at `GET /api/openapi.json`. Import that URL into Postman, Insomnia or an OpenAPI client generator to get typed clients.",
		"",
		"| Section | Routes |",
		"| --- | --- |",
		...pages.map(
			(page) =>
				`| [${page.tag}](/docs/api/reference/${page.slug}) | ${page.count} |`
		),
		"",
		"Auth values:",
		"",
		...Object.values(AUTH_LABELS).map((label) => `- ${label}`),
		"",
	].join("\n");
}

/** Render every reference file for a route list. */
export function generateApiReference(
	routes: readonly ApiRoute[] = API_ROUTES
): GeneratedReference {
	const document = buildOpenApiDocument(routes, {
		serverUrl: DOC_SERVER_URL,
		version: DOC_VERSION,
	});
	const byTag = new Map<string, ApiRoute[]>();
	for (const route of routes) {
		const list = byTag.get(route.tag) ?? [];
		list.push(route);
		byTag.set(route.tag, list);
	}
	const pages: ReferencePage[] = [...byTag].map(([tag, list]) => ({
		count: list.length,
		slug: tagSlug(tag),
		tag,
	}));
	const slugs = new Set(pages.map((page) => page.slug));
	if (slugs.size !== pages.length || slugs.has("index")) {
		throw new Error("Two tags map to the same reference page");
	}
	const files = new Map<string, string>();
	files.set("index.mdx", renderIndexPage(pages, routes.length));
	for (const page of pages) {
		files.set(
			`${page.slug}.mdx`,
			renderTagPage(page.tag, byTag.get(page.tag) ?? [], document)
		);
	}
	files.set(
		"meta.json",
		`${JSON.stringify({ pages: ["index", ...pages.map((page) => page.slug)], title: "Reference" }, null, 2)}\n`
	);
	return { files, pages };
}

/** Files that differ from `dir`: stale or missing, plus generated-looking leftovers. */
export function staleFiles(
	generated: GeneratedReference,
	dir: string = REFERENCE_DIR
): string[] {
	const stale: string[] = [];
	for (const [name, content] of generated.files) {
		const path = join(dir, name);
		if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
			stale.push(name);
		}
	}
	if (existsSync(dir)) {
		for (const name of readdirSync(dir)) {
			if (!generated.files.has(name)) {
				stale.push(name);
			}
		}
	}
	return stale.sort();
}

/** Write the reference into `dir`, removing files no tag produces any more. */
export function writeApiReference(
	generated: GeneratedReference,
	dir: string = REFERENCE_DIR
): string[] {
	const changed = staleFiles(generated, dir);
	mkdirSync(dir, { recursive: true });
	for (const name of changed) {
		const content = generated.files.get(name);
		if (content === undefined) {
			rmSync(join(dir, name), { force: true });
		} else {
			writeFileSync(join(dir, name), content);
		}
	}
	return changed;
}

if (import.meta.main) {
	const generated = generateApiReference();
	if (process.argv.includes("--check")) {
		const stale = staleFiles(generated);
		if (stale.length > 0) {
			process.stderr.write(
				`API reference is out of date (${stale.join(", ")}).\nRun: bun scripts/generate-api-reference.ts\n`
			);
			process.exit(1);
		}
		process.stdout.write(
			`API reference is current (${generated.files.size} files).\n`
		);
	} else {
		const changed = writeApiReference(generated);
		process.stdout.write(
			changed.length > 0
				? `Updated ${changed.length} file(s): ${changed.join(", ")}\n`
				: "API reference already current.\n"
		);
	}
}
