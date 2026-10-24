/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { TOAST_MOBILE_OFFSET, TOAST_OFFSET } from "./toast-offset";

describe("toast offsets", () => {
	test("both breakpoints read the page-provided bottom offset", () => {
		expect(TOAST_OFFSET.bottom).toBe("var(--toast-offset-bottom, 24px)");
		expect(TOAST_MOBILE_OFFSET.bottom).toBe("var(--toast-offset-bottom, 16px)");
	});
});
