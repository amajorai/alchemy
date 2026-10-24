import { expect, test } from "bun:test";
import { rootTestModeFor } from "./helpers";

const NOT_ROOT = /REQUIRE_ROOT_TESTS=1/;

test("root runs the root-only tests", () => {
	expect(rootTestModeFor(0, {})).toBe(true);
	expect(rootTestModeFor(0, { REQUIRE_ROOT_TESTS: "1" })).toBe(true);
});

test("non-root skips them unless REQUIRE_ROOT_TESTS=1", () => {
	expect(rootTestModeFor(1000, {})).toBe(false);
	expect(rootTestModeFor(undefined, { REQUIRE_ROOT_TESTS: "0" })).toBe(false);
});

test("REQUIRE_ROOT_TESTS=1 fails a non-root run instead of skipping", () => {
	expect(() => rootTestModeFor(1000, { REQUIRE_ROOT_TESTS: "1" })).toThrow(
		NOT_ROOT
	);
	expect(() => rootTestModeFor(undefined, { REQUIRE_ROOT_TESTS: "1" })).toThrow(
		NOT_ROOT
	);
});
