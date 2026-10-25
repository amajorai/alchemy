/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
	FORGOT_PASSWORD_PATH,
	TRUSTED_DEVICE_DAYS,
} from "@alchemy/shared/account-security";

import {
	type AuthClientError,
	forgotPasswordUrl,
	initialTwoFactorMethod,
	parseTwoFactorCode,
	submitTwoFactorCode,
	TRUST_DEVICE_LABEL,
	type TwoFactorVerifier,
	twoFactorChallengeOf,
	twoFactorCopy,
	twoFactorFailure,
} from "../lib/two-factor";

interface Call {
	body: { code: string; trustDevice?: boolean };
	method: "backup" | "totp";
}

function fakeVerifier(
	answers: (AuthClientError | null | Error)[] = [null]
): TwoFactorVerifier & { calls: Call[] } {
	const calls: Call[] = [];
	const answer = (call: Call) => {
		calls.push(call);
		const next = answers.length > 1 ? answers.shift() : answers[0];
		if (next instanceof Error) {
			return Promise.reject(next);
		}
		return Promise.resolve({ error: next ?? null });
	};
	return {
		calls,
		verifyBackupCode: (body) => answer({ body, method: "backup" }),
		verifyTotp: (body) => answer({ body, method: "totp" }),
	};
}

describe("two-factor challenge detection", () => {
	test("a Better Auth 2FA sign-in response is a challenge", () => {
		expect(
			twoFactorChallengeOf({
				twoFactorMethods: ["totp"],
				twoFactorRedirect: true,
			})
		).toEqual({ methods: ["totp"] });
	});

	test("missing or malformed methods default to none", () => {
		expect(twoFactorChallengeOf({ twoFactorRedirect: true })).toEqual({
			methods: [],
		});
		expect(
			twoFactorChallengeOf({
				twoFactorMethods: ["totp", 3, null],
				twoFactorRedirect: true,
			})
		).toEqual({ methods: ["totp"] });
	});

	test("a finished sign-in (session + user) is not a challenge", () => {
		expect(twoFactorChallengeOf({ token: "t", user: { id: "u1" } })).toBeNull();
		expect(twoFactorChallengeOf({ twoFactorRedirect: "true" })).toBeNull();
		expect(twoFactorChallengeOf(null)).toBeNull();
		expect(twoFactorChallengeOf(undefined)).toBeNull();
		expect(twoFactorChallengeOf("twoFactorRedirect")).toBeNull();
	});

	test("the prompt opens on the authenticator code unless only OTP is offered", () => {
		expect(initialTwoFactorMethod({ methods: ["totp"] })).toBe("totp");
		expect(initialTwoFactorMethod({ methods: [] })).toBe("totp");
		expect(initialTwoFactorMethod({ methods: ["totp", "otp"] })).toBe("totp");
		expect(initialTwoFactorMethod({ methods: ["otp"] })).toBe("backup");
	});
});

describe("code validation", () => {
	test("TOTP codes accept spaces and need 6 digits", () => {
		expect(parseTwoFactorCode("totp", "123 456")).toEqual({
			code: "123456",
			ok: true,
		});
		expect(parseTwoFactorCode("totp", " 123456 ")).toEqual({
			code: "123456",
			ok: true,
		});
		for (const bad of ["", "12345", "1234567", "abcdef", "12 34 5"]) {
			expect(parseTwoFactorCode("totp", bad).ok).toBe(false);
		}
	});

	test("backup codes are trimmed and length-checked", () => {
		expect(parseTwoFactorCode("backup", "  abcde-fghij ")).toEqual({
			code: "abcde-fghij",
			ok: true,
		});
		expect(parseTwoFactorCode("backup", "short").ok).toBe(false);
		expect(parseTwoFactorCode("backup", "x".repeat(33)).ok).toBe(false);
	});
});

describe("submitting the code", () => {
	test("a valid TOTP code is verified with the trust-device choice", async () => {
		const verifier = fakeVerifier();
		const result = await submitTwoFactorCode(verifier, {
			code: "123 456",
			method: "totp",
			trustDevice: true,
		});
		expect(result).toEqual({ status: "verified" });
		expect(verifier.calls).toEqual([
			{ body: { code: "123456", trustDevice: true }, method: "totp" },
		]);
	});

	test("a backup code goes to verify-backup-code", async () => {
		const verifier = fakeVerifier();
		const result = await submitTwoFactorCode(verifier, {
			code: "abcde-fghij",
			method: "backup",
			trustDevice: false,
		});
		expect(result.status).toBe("verified");
		expect(verifier.calls).toEqual([
			{ body: { code: "abcde-fghij", trustDevice: false }, method: "backup" },
		]);
	});

	test("invalid input never reaches the server", async () => {
		const verifier = fakeVerifier();
		const result = await submitTwoFactorCode(verifier, {
			code: "12",
			method: "totp",
			trustDevice: false,
		});
		expect(result.status).toBe("invalid_input");
		expect(verifier.calls).toHaveLength(0);
	});

	test("a wrong code can be retried, then succeeds", async () => {
		const verifier = fakeVerifier([
			{ code: "INVALID_CODE", message: "Invalid code", status: 401 },
			null,
		]);
		const input = {
			code: "111111",
			method: "totp" as const,
			trustDevice: false,
		};
		const first = await submitTwoFactorCode(verifier, input);
		expect(first).toEqual({
			message:
				"That code is not valid. Check your authenticator app and try again.",
			restart: false,
			status: "failed",
		});
		const second = await submitTwoFactorCode(verifier, {
			...input,
			code: "222222",
		});
		expect(second.status).toBe("verified");
		expect(verifier.calls).toHaveLength(2);
	});

	test("an expired challenge asks the user to sign in again", async () => {
		const verifier = fakeVerifier([
			{ code: "INVALID_TWO_FACTOR_COOKIE", status: 401 },
		]);
		const result = await submitTwoFactorCode(verifier, {
			code: "123456",
			method: "totp",
			trustDevice: false,
		});
		expect(result).toEqual({
			message: "The sign-in attempt expired. Sign in again.",
			restart: true,
			status: "failed",
		});
	});

	test("a network error is reported, not thrown", async () => {
		const verifier = fakeVerifier([new Error("Network request failed")]);
		const result = await submitTwoFactorCode(verifier, {
			code: "123456",
			method: "totp",
			trustDevice: false,
		});
		expect(result).toEqual({
			message: "Network request failed",
			restart: false,
			status: "failed",
		});
	});
});

describe("failure messages", () => {
	test("attempt limits end the challenge", () => {
		expect(
			twoFactorFailure("totp", { code: "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE" })
				.restart
		).toBe(true);
		expect(
			twoFactorFailure("backup", { code: "ACCOUNT_TEMPORARILY_LOCKED" }).restart
		).toBe(true);
	});

	test("rate limiting asks to wait without ending the challenge", () => {
		expect(twoFactorFailure("totp", { status: 429 })).toEqual({
			message: "Too many attempts. Wait a minute and try again.",
			restart: false,
		});
	});

	test("a used backup code says so", () => {
		expect(
			twoFactorFailure("backup", { code: "INVALID_BACKUP_CODE" }).message
		).toBe("That backup code is not valid or was already used.");
	});

	test("unknown errors fall back to the server message", () => {
		expect(twoFactorFailure("totp", { message: "Boom" }).message).toBe("Boom");
		expect(twoFactorFailure("totp", null).message).toBe(
			"Verification failed. Try again."
		);
	});
});

describe("prompt copy and links", () => {
	test("each method offers the other", () => {
		expect(twoFactorCopy("totp").switchLabel).toBe("Use a backup code");
		expect(twoFactorCopy("backup").switchLabel).toBe(
			"Use your authenticator app"
		);
	});

	test("the trust label matches the server's trusted-device period", () => {
		expect(TRUST_DEVICE_LABEL).toBe(
			`Trust this device for ${TRUSTED_DEVICE_DAYS} days`
		);
	});

	test("Forgot password? opens the web reset page", () => {
		expect(forgotPasswordUrl("https://app.example.com/")).toBe(
			`https://app.example.com${FORGOT_PASSWORD_PATH}`
		);
		expect(forgotPasswordUrl(undefined)).toBeNull();
		expect(forgotPasswordUrl("not a url")).toBeNull();
	});
});
