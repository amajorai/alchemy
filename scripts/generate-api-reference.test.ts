/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { API_ROUTES } from "../packages/shared/src/openapi";
import {
	accessLabel,
	escapeMdxText,
	formatJson,
	generateApiReference,
	REFERENCE_DIR,
	staleFiles,
	tagSlug,
	writeApiReference,
} from "./generate-api-reference";

const ROUTE_HEADING = /^## `(GET|POST|PUT|PATCH|DELETE) \/\S+`$/gm;

describe("generate-api-reference", () => {
	test("one page per tag, plus index and meta", () => {
		const { files, pages } = generateApiReference();
		const tags = new Set(API_ROUTES.map((route) => route.tag));
		expect(pages.map((page) => page.tag)).toEqual([...tags]);
		expect(files.size).toBe(tags.size + 2);
		const meta = JSON.parse(files.get("meta.json") ?? "{}") as {
			pages: string[];
		};
		expect(meta.pages).toEqual(["index", ...pages.map((page) => page.slug)]);
	});

	test("every route is documented exactly once", () => {
		const { files } = generateApiReference();
		const headings = [...files.values()].flatMap((content) =>
			[...content.matchAll(ROUTE_HEADING)].map((match) => match[0])
		);
		expect(headings).toHaveLength(API_ROUTES.length);
		for (const route of API_ROUTES) {
			expect(headings).toContain(`## \`${route.method} ${route.path}\``);
		}
	});

	test("pages carry auth, permission and schemas", () => {
		const { files } = generateApiReference();
		const backups = files.get("backups.mdx") ?? "";
		expect(backups).toContain("| Permission | `backups` |");
		expect(backups).toContain("| Auth | Session or API key |");
		expect(backups).toContain('<Accordion title="Response 200">');
		const account = files.get("account.mdx") ?? "";
		expect(account).toContain("Session only");
	});

	test("output is deterministic", () => {
		const first = generateApiReference();
		const second = generateApiReference();
		expect([...first.files]).toEqual([...second.files]);
	});

	test("committed reference is current", () => {
		expect(staleFiles(generateApiReference(), REFERENCE_DIR)).toEqual([]);
	});

	test("check and write detect stale, missing and leftover files", () => {
		const dir = mkdtempSync(join(tmpdir(), "api-ref-"));
		try {
			const generated = generateApiReference();
			expect(staleFiles(generated, dir)).toHaveLength(generated.files.size);
			writeFileSync(join(dir, "old-tag.mdx"), "stale");
			writeApiReference(generated, dir);
			expect(staleFiles(generated, dir)).toEqual([]);
			writeFileSync(join(dir, "backups.mdx"), "edited by hand");
			expect(staleFiles(generated, dir)).toEqual(["backups.mdx"]);
			writeApiReference(generated, dir);
			expect(readFileSync(join(dir, "backups.mdx"), "utf8")).toBe(
				generated.files.get("backups.mdx") ?? ""
			);
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});

	test("helpers", () => {
		expect(tagSlug("Public status")).toBe("public-status");
		expect(escapeMdxText("Path {id} `{keep}` <b>")).toBe(
			"Path \\{id\\} `{keep}` \\<b\\>"
		);
		expect(accessLabel(["files.write", "power"])).toBe(
			"`files.write` + `power`"
		);
		expect(accessLabel("owner")).toBe("Server owner");
		expect(accessLabel(undefined)).toBeNull();
		expect(formatJson({ a: [1, 2], b: "x" })).toBe('{ "a": [1, 2], "b": "x" }');
		expect(formatJson({ long: "x".repeat(80) })).toBe(
			`{\n  "long": "${"x".repeat(80)}"\n}`
		);
		expect(JSON.parse(formatJson({ nested: { list: ["a", "b"] } }))).toEqual({
			nested: { list: ["a", "b"] },
		});
	});
});
