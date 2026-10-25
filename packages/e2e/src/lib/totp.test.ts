import { describe, expect, test } from "bun:test";

import {
	base32Decode,
	hotp,
	msUntilNextStep,
	parseTotpUri,
	totp,
} from "./totp";

// RFC 6238 appendix B (SHA1): seed "12345678901234567890", 8 digits.
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");
const RFC_VECTORS: [number, string][] = [
	[59, "94287082"],
	[1_111_111_109, "07081804"],
	[1_111_111_111, "14050471"],
	[1_234_567_890, "89005924"],
	[2_000_000_000, "69279037"],
	[20_000_000_000, "65353130"],
];
// base32 of the RFC seed.
const RFC_SECRET_BASE32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("totp", () => {
	test("matches the RFC 6238 SHA1 vectors", () => {
		for (const [seconds, expected] of RFC_VECTORS) {
			expect(
				totp({ digits: 8, period: 30, secret: RFC_SECRET }, seconds * 1000)
			).toBe(expected);
		}
	});

	test("RFC 4226 HOTP vectors (6 digits)", () => {
		expect(hotp(RFC_SECRET, 0, 6)).toBe("755224");
		expect(hotp(RFC_SECRET, 9, 6)).toBe("520489");
	});

	test("base32 decodes with or without padding and in any case", () => {
		expect(base32Decode(RFC_SECRET_BASE32).equals(RFC_SECRET)).toBe(true);
		expect(base32Decode("mzxw6===").toString()).toBe("foo");
		expect(() => base32Decode("not base32!")).toThrow("invalid base32");
	});

	test("parses an otpauth URI as Better Auth renders it", () => {
		const params = parseTotpUri(
			`otpauth://totp/Alchemy%20Game%20Cloud:someone%40example.com?secret=${RFC_SECRET_BASE32}&issuer=Alchemy%20Game%20Cloud&digits=6&period=30`
		);
		expect(params.digits).toBe(6);
		expect(params.period).toBe(30);
		expect(params.secret.equals(RFC_SECRET)).toBe(true);
		expect(totp(params, 59_000)).toBe("287082");
		expect(msUntilNextStep(params, 59_000)).toBe(1000);
	});

	test("refuses other URIs and algorithms", () => {
		expect(() => parseTotpUri("otpauth://hotp/x?secret=AA")).toThrow();
		expect(() => parseTotpUri("otpauth://totp/x")).toThrow("no secret");
		expect(() =>
			parseTotpUri("otpauth://totp/x?secret=AA&algorithm=SHA256")
		).toThrow("unsupported");
	});
});
