/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { formatMemory, formatRate } from "./format";

describe("formatRate", () => {
	test("sub-cent hourly prices keep precision", () => {
		expect(formatRate(1.2)).toBe("$0.012");
		expect(formatRate(0.35)).toBe("$0.0035");
		expect(formatRate(0.2)).toBe("$0.002");
		expect(formatRate(12)).toBe("$0.12");
		expect(formatRate(6.5)).toBe("$0.065");
	});
	test("whole cents use formatCents", () => {
		expect(formatRate(4)).toBe("$0.04");
		expect(formatRate(1499)).toBe("$14.99");
	});
});

describe("formatMemory", () => {
	test("formats", () => {
		expect(formatMemory(8192)).toBe("8 GB");
		expect(formatMemory(3328)).toBe("3.3 GB");
		expect(formatMemory(512)).toBe("512 MB");
	});
});
