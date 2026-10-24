/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { routes, safeNextPath } from "./routes";

describe("safeNextPath", () => {
	test("allows relative paths", () => {
		expect(safeNextPath("/deploy?game=tf2")).toBe("/deploy?game=tf2");
	});
	test("rejects external and protocol-relative targets", () => {
		expect(safeNextPath("https://evil.example")).toBe("/dashboard");
		expect(safeNextPath("//evil.example")).toBe("/dashboard");
		expect(safeNextPath("/\\evil.example")).toBe("/dashboard");
		expect(safeNextPath(null)).toBe("/dashboard");
	});
});

describe("routes", () => {
	test("deploy builds query strings", () => {
		expect(routes.deploy()).toBe("/deploy");
		expect(routes.deploy({ game: "cs2", plan: "ember" })).toBe(
			"/deploy?game=cs2&plan=ember"
		);
	});
	test("login encodes next", () => {
		expect(routes.login("/deploy?game=cs2")).toBe(
			"/login?next=%2Fdeploy%3Fgame%3Dcs2"
		);
	});
});

describe("invite route", () => {
	test("encodes the token and survives safeNextPath", () => {
		const path: string = routes.invite("abc_DEF-123");
		expect(path).toBe("/invite/abc_DEF-123");
		expect(String(safeNextPath(path))).toBe(path);
		expect(String(routes.invite("a/b"))).toBe("/invite/a%2Fb");
	});
});
