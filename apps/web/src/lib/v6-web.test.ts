/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type {
	AccountAuditEntryDto,
	AccountSessionDto,
} from "@alchemy/shared/account-security";
import {
	PASSWORD_RESET_INVALID_TOKEN_ERROR,
	TRUSTED_DEVICE_DAYS,
} from "@alchemy/shared/account-security";
import type { PlatformStatusDto } from "@alchemy/shared/observability";

import {
	auditActorLabel,
	auditDeviceLabel,
	auditQueryString,
	auditScopeLabel,
	BACKUP_CODES_FILE_NAME,
	backupCodesRemainingLabel,
	backupCodesText,
	FORGOT_PASSWORD_CONFIRMATION,
	formatTotpSecret,
	isInvalidResetTokenError,
	needsTwoFactor,
	otherSessionCount,
	parseTwoFactorCode,
	passwordResetRedirectUrl,
	resetLinkState,
	sessionRows,
	totpSecretFromUri,
	twoFactorPath,
	twoFactorSignInFailure,
	validateForgotPassword,
	validateResetPassword,
} from "./account-security";
import {
	KIND_INFO,
	newChannelDraft,
	validateChannelDraft,
} from "./panel/notifications";
import { QR_QUIET_ZONE, qrPathFromModules, qrSvg } from "./qr";
import { routes } from "./routes";
import {
	SECURITY_TXT_PATH,
	securityContactEmail,
	securityTxt,
	securityTxtExpires,
} from "./security-txt";
import {
	formatUptime,
	incidentBars,
	meanUptime,
	STATUS_PATH,
	statusPageLink,
	statusViewModel,
	uptimeBars,
} from "./status";

function params(values: Record<string, string>) {
	return new URLSearchParams(values);
}

describe("v6 U6 password reset helpers", () => {
	test("forgot password validates and normalizes the address", () => {
		expect(validateForgotPassword("  Me@Example.COM ")).toEqual({
			email: "me@example.com",
			ok: true,
		});
		const bad = validateForgotPassword("nope");
		expect(bad.ok).toBe(false);
		expect(
			FORGOT_PASSWORD_CONFIRMATION.startsWith("If an account exists")
		).toBe(true);
	});

	test("reset redirect URL is the site's reset page", () => {
		expect(passwordResetRedirectUrl("https://app.example.com/")).toBe(
			"https://app.example.com/reset-password"
		);
		expect(String(routes.forgotPassword)).toBe("/forgot-password");
		expect(String(routes.resetPassword)).toBe("/reset-password");
	});

	test("reset link state reads ?token= and ?error=INVALID_TOKEN", () => {
		expect(resetLinkState(params({ token: "abc" }))).toEqual({
			kind: "ready",
			token: "abc",
		});
		expect(
			resetLinkState(params({ error: PASSWORD_RESET_INVALID_TOKEN_ERROR }))
		).toEqual({ kind: "invalid" });
		expect(resetLinkState(params({}))).toEqual({ kind: "missing" });
		expect(resetLinkState(params({ token: "x".repeat(600) }))).toEqual({
			kind: "invalid",
		});
	});

	test("reset form validation", () => {
		expect(
			validateResetPassword({
				confirmPassword: "longenough",
				newPassword: "longenough",
				token: "t",
			})
		).toEqual({ newPassword: "longenough", ok: true, token: "t" });
		const short = validateResetPassword({
			confirmPassword: "short",
			newPassword: "short",
			token: "t",
		});
		expect(short).toEqual({
			errors: { newPassword: "Use at least 8 characters" },
			ok: false,
		});
		const mismatch = validateResetPassword({
			confirmPassword: "different1",
			newPassword: "longenough",
			token: "t",
		});
		expect(mismatch).toEqual({
			errors: { confirmPassword: "Passwords do not match" },
			ok: false,
		});
		const empty = validateResetPassword({
			confirmPassword: "",
			newPassword: "longenough",
			token: "t",
		});
		expect(empty.ok ? null : empty.errors.confirmPassword).toBe(
			"Confirm your new password"
		);
	});

	test("invalid token errors are recognised", () => {
		expect(isInvalidResetTokenError({ code: "INVALID_TOKEN" })).toBe(true);
		expect(
			isInvalidResetTokenError({ message: "Invalid token", status: 400 })
		).toBe(true);
		expect(
			isInvalidResetTokenError({ message: "Password too short", status: 400 })
		).toBe(false);
		expect(isInvalidResetTokenError(null)).toBe(false);
	});
});

describe("v6 L8 two-factor helpers", () => {
	test("sign-in response detection and the challenge path", () => {
		expect(needsTwoFactor({ twoFactorRedirect: true })).toBe(true);
		expect(needsTwoFactor({ token: "x" })).toBe(false);
		expect(needsTwoFactor(null)).toBe(false);
		expect(String(twoFactorPath())).toBe("/sign-in/two-factor");
		expect(String(twoFactorPath("/dashboard"))).toBe("/sign-in/two-factor");
		expect(String(twoFactorPath("/servers/abc"))).toBe(
			"/sign-in/two-factor?next=%2Fservers%2Fabc"
		);
		// Open redirects are dropped.
		expect(String(twoFactorPath("//evil.example"))).toBe("/sign-in/two-factor");
		expect(TRUSTED_DEVICE_DAYS).toBe(30);
	});

	test("TOTP and backup code parsing", () => {
		expect(parseTwoFactorCode("totp", "123 456")).toEqual({
			code: "123456",
			ok: true,
		});
		expect(parseTwoFactorCode("totp", "12345").ok).toBe(false);
		expect(parseTwoFactorCode("totp", "abcdef").ok).toBe(false);
		expect(parseTwoFactorCode("backup", " abcde-fghij ")).toEqual({
			code: "abcde-fghij",
			ok: true,
		});
		expect(parseTwoFactorCode("backup", "abc").ok).toBe(false);
	});

	test("TOTP secret for manual entry", () => {
		const uri =
			"otpauth://totp/Alchemy%20Game%20Cloud:me%40example.com?secret=jbswy3dpehpk3pxp&issuer=Alchemy%20Game%20Cloud";
		expect(totpSecretFromUri(uri)).toBe("JBSWY3DPEHPK3PXP");
		expect(totpSecretFromUri("not a uri")).toBeNull();
		expect(formatTotpSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
		expect(formatTotpSecret("ABCDEF")).toBe("ABCD EF");
	});

	test("backup codes file and remaining label", () => {
		const text = backupCodesText(
			["aaaaa-bbbbb", "ccccc-ddddd"],
			"me@example.com",
			new Date("2026-10-25T00:00:00Z")
		);
		expect(text).toContain("Account: me@example.com");
		expect(text).toContain("aaaaa-bbbbb\nccccc-ddddd\n");
		expect(BACKUP_CODES_FILE_NAME.endsWith(".txt")).toBe(true);
		expect(backupCodesRemainingLabel(10)).toBe("10 backup codes left");
		expect(backupCodesRemainingLabel(1)).toBe("1 backup code left");
		expect(backupCodesRemainingLabel(0)).toBe("No backup codes left");
		expect(backupCodesRemainingLabel(null)).toBe("Backup codes unavailable");
	});

	test("QR path covers the module matrix with a quiet zone", () => {
		const modules = [1, 1, 0, 0, 1, 0, 1, 1, 1];
		const qr = qrPathFromModules(modules);
		expect(qr.size).toBe(3 + QR_QUIET_ZONE * 2);
		expect(qr.path).toBe("M4 4h2v1h-2zM5 5h1v1h-1zM4 6h3v1h-3z");
		expect(() => qrPathFromModules([1, 0])).toThrow();
		const real = qrSvg("otpauth://totp/A:b?secret=JBSWY3DPEHPK3PXP&issuer=A");
		// Version 3 or larger (29+ modules) plus the quiet zone.
		expect(real.size).toBeGreaterThanOrEqual(29 + QR_QUIET_ZONE * 2);
		expect(real.path.startsWith(`M${QR_QUIET_ZONE} ${QR_QUIET_ZONE}h7`)).toBe(
			true
		);
	});
});

function session(over: Partial<AccountSessionDto>): AccountSessionDto {
	return {
		client: "web",
		createdAt: "2026-10-01T00:00:00.000Z",
		current: false,
		device: "Chrome on macOS",
		expiresAt: "2026-11-01T00:00:00.000Z",
		id: "s",
		ipAddress: "203.0.113.7",
		lastActiveAt: "2026-10-20T00:00:00.000Z",
		userAgent: null,
		...over,
	};
}

describe("v6 L8 sessions list", () => {
	test("current first, then most recently active", () => {
		const rows = sessionRows([
			session({ id: "old", lastActiveAt: "2026-10-01T00:00:00.000Z" }),
			session({ id: "new", lastActiveAt: "2026-10-24T00:00:00.000Z" }),
			session({
				client: "native",
				current: true,
				device: "",
				id: "me",
				ipAddress: null,
				lastActiveAt: "2026-09-01T00:00:00.000Z",
				userAgent: "Expo/1.0 CFNetwork Darwin/23 iPhone",
			}),
		]);
		expect(rows.map((row) => row.id)).toEqual(["me", "new", "old"]);
		expect(rows[0]).toMatchObject({
			client: "Mobile app",
			clientKind: "native",
			current: true,
			device: "Alchemy app on iOS",
			ip: "Unknown IP",
		});
		expect(rows[1].ip).toBe("203.0.113.7");
	});

	test("other sessions count", () => {
		expect(
			otherSessionCount([
				session({ current: true, id: "a" }),
				session({ id: "b" }),
				session({ id: "c" }),
			])
		).toBe(2);
		expect(otherSessionCount([session({ current: true })])).toBe(0);
	});
});

function auditEntry(over: Partial<AccountAuditEntryDto>): AccountAuditEntryDto {
	return {
		actor: { email: "me@example.com", id: "u1", name: "Me" },
		actorType: "user",
		createdAt: "2026-10-24T10:00:00.000Z",
		id: "e1",
		ip: "198.51.100.1",
		keyId: null,
		message: "Signed in",
		metadata: {},
		serverId: null,
		serverName: null,
		type: "account.sign_in",
		userAgent:
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
		...over,
	};
}

describe("v6 L8 audit log", () => {
	test("query string", () => {
		expect(auditQueryString({})).toBe("");
		expect(
			auditQueryString({
				before: "2026-10-24T10:00:00.000Z",
				limit: 50,
				serverId: "srv",
			})
		).toBe("?before=2026-10-24T10%3A00%3A00.000Z&limit=50&serverId=srv");
		expect(auditQueryString({ format: "csv" })).toBe("?format=csv");
		expect(auditQueryString({ format: "json" })).toBe("");
	});

	test("row labels", () => {
		const entry = auditEntry({});
		expect(auditScopeLabel(entry)).toBe("Account");
		expect(auditActorLabel(entry)).toBe("Me");
		expect(auditDeviceLabel(entry)).toBe("Chrome on macOS");
		expect(
			auditScopeLabel(auditEntry({ serverId: "s", serverName: "SMP" }))
		).toBe("SMP");
		expect(auditScopeLabel(auditEntry({ serverId: "s" }))).toBe(
			"Deleted server"
		);
		expect(auditActorLabel(auditEntry({ actorType: "api_key" }))).toBe(
			"Me (API key)"
		);
		expect(
			auditActorLabel(auditEntry({ actor: null, actorType: "schedule" }))
		).toBe("Schedule");
		expect(
			auditActorLabel(auditEntry({ actor: null, actorType: "system" }))
		).toBe("System");
		expect(auditDeviceLabel(auditEntry({ userAgent: null }))).toBeNull();
	});
});

describe("v6 F1 Slack notifications", () => {
	test("Slack is offered with a real hint and validated", () => {
		expect(KIND_INFO.slack.placeholder).toContain("hooks.slack.com");
		expect(KIND_INFO.slack.hint.toLowerCase()).not.toContain("coming soon");
		const draft = { ...newChannelDraft(), kind: "slack" as const };
		expect(
			validateChannelDraft(
				{ ...draft, target: "https://hooks.slack.com/services/T0/B0/xyz" },
				"create"
			)
		).toEqual({});
		expect(
			validateChannelDraft(
				{ ...draft, target: "https://example.com/hook" },
				"create"
			).target
		).toBe("Paste a Slack incoming-webhook URL");
	});
});

const STATUS: PlatformStatusDto = {
	checkedAt: "2026-10-25T12:00:00.000Z",
	components: [
		{ id: "api", label: "Dashboard and API", status: "operational" },
		{
			id: "provisioning",
			label: "Server creation and changes",
			status: "degraded",
		},
		{ id: "wake", label: "Wake on connect", status: "operational" },
	],
	history: [
		{ date: "2026-10-24", uptimePct: 99.5, worst: "degraded" },
		{ date: "2026-10-25", uptimePct: 100, worst: "operational" },
	],
	status: "degraded",
};

describe("v6 L12 status view model", () => {
	test("banner, components and history", () => {
		const model = statusViewModel(STATUS);
		expect(model.banner).toEqual({
			title: "Some systems are degraded",
			tone: "degraded",
		});
		expect(model.components[1]).toMatchObject({
			id: "provisioning",
			statusLabel: "Degraded performance",
		});
		expect(model.history).toHaveLength(90);
		expect(model.history?.at(-1)).toMatchObject({
			date: "2026-10-25",
			tone: "operational",
		});
		expect(model.history?.at(-2)).toMatchObject({
			date: "2026-10-24",
			label: "2026-10-24: 99.50% uptime, degraded performance",
			tone: "degraded",
		});
		expect(model.history?.[0]).toMatchObject({
			date: "2026-07-28",
			tone: "none",
		});
		expect(model.uptimeLabel).toBe("99.75%");
	});

	test("operational without history", () => {
		const model = statusViewModel({
			...STATUS,
			components: STATUS.components.map((c) => ({
				...c,
				status: "operational" as const,
			})),
			history: undefined,
			status: "operational",
		});
		expect(model.banner.title).toBe("All systems operational");
		expect(model.history).toBeNull();
		expect(model.uptimeLabel).toBeNull();
		expect(statusViewModel({ ...STATUS, history: [] }).history).toBeNull();
	});

	test("uptime formatting never rounds up to 100%", () => {
		expect(formatUptime(100)).toBe("100%");
		expect(formatUptime(99.999)).toBe("99.99%");
		expect(formatUptime(0)).toBe("0.00%");
		expect(
			meanUptime([{ date: "2026-10-01", uptimePct: null, worst: null }])
		).toBeNull();
		expect(
			uptimeBars([], "2026-10-25T00:00:00.000Z", 3).map((b) => b.date)
		).toEqual(["2026-10-23", "2026-10-24", "2026-10-25"]);
	});

	test("status link prefers the external page", () => {
		expect(statusPageLink(undefined)).toEqual({
			external: false,
			href: STATUS_PATH,
		});
		expect(statusPageLink({ statusPageUrl: null }).href).toBe("/status");
		expect(
			statusPageLink({ statusPageUrl: "https://status.example.com" })
		).toEqual({ external: true, href: "https://status.example.com" });
		expect(String(routes.platformStatus)).toBe(STATUS_PATH);
	});
});

describe("v6 OPS-2 security.txt", () => {
	test("contact falls back from SECURITY_CONTACT_EMAIL to support", () => {
		expect(
			securityContactEmail({
				SECURITY_CONTACT_EMAIL: "security@example.com",
				SUPPORT_EMAIL: "help@example.com",
			})
		).toBe("security@example.com");
		expect(securityContactEmail({ SUPPORT_EMAIL: " help@example.com " })).toBe(
			"help@example.com"
		);
		expect(securityContactEmail({}, "mailto:api@example.com")).toBe(
			"api@example.com"
		);
		expect(securityContactEmail({ SECURITY_CONTACT_EMAIL: "bad" })).toBeNull();
	});

	test("RFC 9116 body with a one-year expiry", () => {
		const now = new Date("2026-10-25T08:30:15.123Z");
		expect(securityTxtExpires(now)).toBe("2027-10-25T08:30:15Z");
		const body = securityTxt({
			canonicalUrl: `https://app.example.com${SECURITY_TXT_PATH}`,
			contactEmail: "security@example.com",
			now,
			policyUrl:
				"https://docs.example.com/docs/security#reporting-a-vulnerability",
		});
		expect(body).toBe(
			[
				"Contact: mailto:security@example.com",
				"Expires: 2027-10-25T08:30:15Z",
				"Policy: https://docs.example.com/docs/security#reporting-a-vulnerability",
				"Preferred-Languages: en",
				"Canonical: https://app.example.com/.well-known/security.txt",
				"",
			].join("\n")
		);
		expect(
			securityTxt({ contactEmail: "a@b.co", now }).includes("Policy:")
		).toBe(false);
	});
});

describe("v6 L8 two-factor sign-in failures", () => {
	test("dead challenges ask the user to sign in again", () => {
		expect(
			twoFactorSignInFailure("totp", {
				code: "INVALID_TWO_FACTOR_COOKIE",
				message: "Invalid two factor cookie",
				status: 401,
			})
		).toEqual({
			message: "The sign-in attempt expired. Sign in again.",
			restart: true,
		});
		expect(
			twoFactorSignInFailure("totp", {
				code: "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
				message: "Too many attempts. Please request a new code.",
			})
		).toEqual({
			message: "Too many attempts. Sign in again to get a new challenge.",
			restart: true,
		});
		const locked = twoFactorSignInFailure("backup", {
			code: "ACCOUNT_TEMPORARILY_LOCKED",
		});
		expect(locked.restart).toBe(true);
		expect(locked.message).toContain("temporarily locked");
	});

	test("rate limits wait without restarting", () => {
		expect(
			twoFactorSignInFailure("totp", {
				message: "Too many requests",
				status: 429,
			})
		).toEqual({
			message: "Too many attempts. Wait a minute and try again.",
			restart: false,
		});
	});

	test("wrong codes get friendly copy per mode, not Better Auth's", () => {
		const totp = twoFactorSignInFailure("totp", {
			code: "INVALID_CODE",
			message: "Invalid code",
		});
		expect(totp.restart).toBe(false);
		expect(totp.message).toContain("Check the time on your phone");
		const backup = twoFactorSignInFailure("backup", {
			code: "INVALID_BACKUP_CODE",
			message: "Invalid backup code",
		});
		expect(backup.restart).toBe(false);
		expect(backup.message).toContain("backup code didn't work");
	});

	test("unknown errors fall back to the server message", () => {
		expect(
			twoFactorSignInFailure("totp", {
				code: "SOMETHING_ELSE",
				message: "Boom",
			})
		).toEqual({ message: "Boom", restart: false });
		expect(twoFactorSignInFailure("backup", null).restart).toBe(false);
	});
});

describe("v6 L12 status incidents", () => {
	test("degraded and outage days are listed newest first", () => {
		const model = statusViewModel({
			...STATUS,
			history: [
				{ date: "2026-10-13", uptimePct: 80, worst: "outage" },
				{ date: "2026-10-24", uptimePct: 99.5, worst: "degraded" },
				{ date: "2026-10-25", uptimePct: 100, worst: "operational" },
			],
		});
		expect(model.incidents.map((bar) => [bar.date, bar.tone])).toEqual([
			["2026-10-24", "degraded"],
			["2026-10-13", "outage"],
		]);
		expect(model.incidents[1]?.label).toBe("2026-10-13: 80.00% uptime, outage");
	});

	test("an all-operational history has no incidents", () => {
		expect(
			incidentBars(
				uptimeBars(
					[{ date: "2026-10-25", uptimePct: 100, worst: "operational" }],
					"2026-10-25T00:00:00.000Z",
					3
				)
			)
		).toEqual([]);
		expect(
			statusViewModel({ ...STATUS, history: undefined }).incidents
		).toEqual([]);
	});
});
