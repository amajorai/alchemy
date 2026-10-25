/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { signInUrl } from "../lib/settings";

/**
 * v6 L8 / U6: the extension has no password, two-factor or reset form of
 * its own. It reuses the web app's Better Auth session cookie
 * (`credentials: "include"`) and sends signed-out users to the web sign-in
 * page, where 2FA and "Forgot password?" are handled. If the extension ever
 * gains its own sign-in, these tests fail and it must add the same 2FA
 * prompt as the native app (`apps/native/lib/two-factor.ts`).
 */

const ROOT = join(import.meta.dir, "..");
const SOURCE_DIRS = ["entrypoints", "lib"];
const SOURCE_FILE = /\.(ts|tsx)$/;
const CREDENTIAL_ENDPOINTS =
	/\/api\/auth\/(sign-in|sign-up|two-factor|request-password-reset|reset-password)/;
const BETTER_AUTH_IMPORT = /from\s+["']better-auth/;
const PASSWORD_INPUT = /type=["']password["']/;

function sourceFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...sourceFiles(path));
		} else if (SOURCE_FILE.test(entry.name)) {
			files.push(path);
		}
	}
	return files;
}

const sources = SOURCE_DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir))).map(
	(path) => ({ path, text: readFileSync(path, "utf8") })
);

describe("extension authentication", () => {
	test("scans the extension's sources", () => {
		expect(sources.length).toBeGreaterThan(5);
	});

	test("never calls Better Auth credential endpoints", () => {
		for (const { path, text } of sources) {
			expect({ match: CREDENTIAL_ENDPOINTS.test(text), path }).toEqual({
				match: false,
				path,
			});
		}
	});

	test("has no Better Auth client and no password field", () => {
		for (const { path, text } of sources) {
			expect({
				betterAuth: BETTER_AUTH_IMPORT.test(text),
				password: PASSWORD_INPUT.test(text),
				path,
			}).toEqual({ betterAuth: false, password: false, path });
		}
	});

	test("signed-out users sign in on the web app", () => {
		expect(signInUrl("https://app.example.com")).toBe(
			"https://app.example.com/login"
		);
		expect(signInUrl("https://app.example.com/")).toBe(
			"https://app.example.com/login"
		);
	});
});
