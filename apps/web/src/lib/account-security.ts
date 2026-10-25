import {
	type AccountAuditEntryDto,
	type AccountAuditQuery,
	type AccountSessionDto,
	BackupCodeSchema,
	describeUserAgent,
	ForgotPasswordInputSchema,
	PASSWORD_RESET_INVALID_TOKEN_ERROR,
	PASSWORD_RESET_PATH,
	ResetPasswordInputSchema,
	type SessionClient,
	TotpCodeSchema,
	TWO_FACTOR_ISSUER,
} from "@alchemy/shared/account-security";
import type { Route } from "next";
import type { z } from "zod";

import { safeNextPath } from "@/lib/routes";

/**
 * Pure helpers for the v6 account security screens (U6 password reset,
 * L8 two-factor sign-in, the Security and Sessions cards and the audit
 * log). Components stay thin; these are unit tested.
 */

const TRAILING_SLASHES = /\/+$/;
const SECRET_GROUPS = /.{1,4}/g;

/** Field name -> first error message. */
export type FieldErrors<K extends string> = Partial<Record<K, string>>;

function fieldErrorsOf<K extends string>(error: z.ZodError): FieldErrors<K> {
	const errors: FieldErrors<K> = {};
	for (const issue of error.issues) {
		const key = String(issue.path[0] ?? "") as K;
		if (key && !errors[key]) {
			errors[key] = issue.message;
		}
	}
	return errors;
}

// ---------------------------------------------------------------------------
// Password reset (U6)
// ---------------------------------------------------------------------------

export type ForgotPasswordResult =
	| { email: string; ok: true }
	| { errors: FieldErrors<"email">; ok: false };

/** Validates the "Forgot password?" form (normalizes the address). */
export function validateForgotPassword(email: string): ForgotPasswordResult {
	const parsed = ForgotPasswordInputSchema.safeParse({ email });
	if (parsed.success) {
		return { email: parsed.data.email, ok: true };
	}
	return { errors: { email: "Enter a valid email address" }, ok: false };
}

/**
 * Where the mailed reset link lands: this site's reset page. `origin` is
 * the page's own origin (`window.location.origin`), so previews and custom
 * domains keep working without NEXT_PUBLIC_SITE_URL.
 */
export function passwordResetRedirectUrl(origin: string): string {
	return `${origin.replace(TRAILING_SLASHES, "")}${PASSWORD_RESET_PATH}`;
}

/** Same confirmation whether or not an account exists (no enumeration). */
export const FORGOT_PASSWORD_CONFIRMATION =
	"If an account exists for that email, we sent a link to reset your password. It expires in 1 hour.";

export type ResetLinkState =
	| { kind: "invalid" }
	| { kind: "missing" }
	| { kind: "ready"; token: string };

interface SearchParamsReader {
	get: (name: string) => string | null;
}

/**
 * State of `/reset-password` from its query: Better Auth redirects there
 * with `?token=` for a good link and `?error=INVALID_TOKEN` for an unknown
 * or expired one.
 */
export function resetLinkState(params: SearchParamsReader): ResetLinkState {
	if (params.get("error") === PASSWORD_RESET_INVALID_TOKEN_ERROR) {
		return { kind: "invalid" };
	}
	const token = params.get("token")?.trim();
	if (!token) {
		return { kind: "missing" };
	}
	return token.length > 512 ? { kind: "invalid" } : { kind: "ready", token };
}

const TOKEN_WORD = /token/i;

/** Better Auth's answer to a reset with an unknown, used or expired token. */
export function isInvalidResetTokenError(
	error: {
		code?: string | null;
		message?: string | null;
		status?: number;
	} | null
): boolean {
	if (!error) {
		return false;
	}
	if (error.code === PASSWORD_RESET_INVALID_TOKEN_ERROR) {
		return true;
	}
	return error.status === 400 && TOKEN_WORD.test(error.message ?? "");
}

export type ResetPasswordField = "confirmPassword" | "newPassword";
export type ResetPasswordResult =
	| { newPassword: string; ok: true; token: string }
	| { errors: FieldErrors<ResetPasswordField>; ok: false };

/** Validates the reset form with `ResetPasswordInputSchema` and friendly copy. */
export function validateResetPassword(input: {
	confirmPassword: string;
	newPassword: string;
	token: string;
}): ResetPasswordResult {
	const parsed = ResetPasswordInputSchema.safeParse(input);
	if (parsed.success) {
		return {
			newPassword: parsed.data.newPassword,
			ok: true,
			token: parsed.data.token,
		};
	}
	const raw = fieldErrorsOf<ResetPasswordField | "token">(parsed.error);
	const errors: FieldErrors<ResetPasswordField> = {};
	if (raw.newPassword) {
		errors.newPassword = passwordLengthMessage(input.newPassword);
	}
	if (raw.confirmPassword) {
		errors.confirmPassword = input.confirmPassword
			? "Passwords do not match"
			: "Confirm your new password";
	}
	return { errors, ok: false };
}

function passwordLengthMessage(password: string): string {
	return password.length > 128
		? "Use at most 128 characters"
		: "Use at least 8 characters";
}

// ---------------------------------------------------------------------------
// Two-factor sign-in (L8)
// ---------------------------------------------------------------------------

export const TWO_FACTOR_PATH = "/sign-in/two-factor";

export type TwoFactorMode = "backup" | "totp";

/** `/sign-in/two-factor`, keeping a safe `next` for after the challenge. */
export function twoFactorPath(next?: string | null): Route {
	const target = next ? safeNextPath(next) : null;
	return (
		target && target !== "/dashboard"
			? `${TWO_FACTOR_PATH}?next=${encodeURIComponent(target)}`
			: TWO_FACTOR_PATH
	) as Route;
}

/** Whether a sign-in response asks for the second factor. */
export function needsTwoFactor(data: unknown): boolean {
	return (
		typeof data === "object" &&
		data !== null &&
		(data as { twoFactorRedirect?: unknown }).twoFactorRedirect === true
	);
}

export type TwoFactorCodeResult =
	| { code: string; ok: true }
	| { error: string; ok: false };

/** Validates a TOTP ("123 456") or a backup code before calling the API. */
export function parseTwoFactorCode(
	mode: TwoFactorMode,
	value: string
): TwoFactorCodeResult {
	if (mode === "totp") {
		const parsed = TotpCodeSchema.safeParse(value);
		return parsed.success
			? { code: parsed.data, ok: true }
			: {
					error: "Enter the 6-digit code from your authenticator app",
					ok: false,
				};
	}
	const parsed = BackupCodeSchema.safeParse(value);
	return parsed.success
		? { code: parsed.data, ok: true }
		: { error: "Enter one of your backup codes", ok: false };
}

const TWO_FACTOR_INVALID_COPY: Record<TwoFactorMode, string> = {
	backup: "That backup code didn't work. It may already have been used.",
	totp: "That code didn't work. Check the time on your phone and try again.",
};
const HTTP_TOO_MANY_REQUESTS = 429;

/** Better Auth client error as the `twoFactor.verify*` actions return it. */
export interface TwoFactorClientError {
	code?: string | null;
	message?: string | null;
	status?: number | null;
}

export interface TwoFactorSignInFailure {
	message: string;
	/** The challenge is gone (expired cookie, attempts used up): sign in again. */
	restart: boolean;
}

/**
 * User-facing message for a failed `/sign-in/two-factor` verification.
 * Mirrors native `twoFactorFailure` (apps/native/lib/two-factor.ts) so
 * both apps explain expired challenges and lockouts the same way instead
 * of showing Better Auth's raw messages ("Invalid two factor cookie").
 */
export function twoFactorSignInFailure(
	mode: TwoFactorMode,
	error: TwoFactorClientError | null | undefined
): TwoFactorSignInFailure {
	const code = error?.code ?? "";
	if (code === "INVALID_TWO_FACTOR_COOKIE") {
		return {
			message: "The sign-in attempt expired. Sign in again.",
			restart: true,
		};
	}
	if (code === "ACCOUNT_TEMPORARILY_LOCKED") {
		return {
			message:
				"Too many failed attempts. Your account is temporarily locked; try again later.",
			restart: true,
		};
	}
	if (code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE") {
		return {
			message: "Too many attempts. Sign in again to get a new challenge.",
			restart: true,
		};
	}
	if (error?.status === HTTP_TOO_MANY_REQUESTS) {
		return {
			message: "Too many attempts. Wait a minute and try again.",
			restart: false,
		};
	}
	if (code === "INVALID_CODE" || code === "INVALID_BACKUP_CODE") {
		return { message: TWO_FACTOR_INVALID_COPY[mode], restart: false };
	}
	return {
		message: error?.message?.trim() || TWO_FACTOR_INVALID_COPY[mode],
		restart: false,
	};
}

/** The base32 secret inside an `otpauth://` URI, for manual entry. */
export function totpSecretFromUri(uri: string): string | null {
	try {
		const secret = new URL(uri).searchParams.get("secret");
		return secret ? secret.toUpperCase() : null;
	} catch {
		return null;
	}
}

/** "JBSW Y3DP EHPK 3PXP": groups of four for reading aloud or typing. */
export function formatTotpSecret(secret: string): string {
	return secret.match(SECRET_GROUPS)?.join(" ") ?? secret;
}

/** Plain-text file of backup codes (download on the Security card). */
export function backupCodesText(
	codes: readonly string[],
	email: string,
	now = new Date()
): string {
	return [
		`${TWO_FACTOR_ISSUER} backup codes`,
		`Account: ${email}`,
		`Generated: ${now.toISOString()}`,
		"",
		"Each code works once. Keep them somewhere safe.",
		"",
		...codes,
		"",
	].join("\n");
}

export const BACKUP_CODES_FILE_NAME = "alchemy-backup-codes.txt";

/** "3 backup codes left" / "No backup codes left". */
export function backupCodesRemainingLabel(remaining: number | null): string {
	if (remaining === null) {
		return "Backup codes unavailable";
	}
	if (remaining === 0) {
		return "No backup codes left";
	}
	return `${remaining} backup code${remaining === 1 ? "" : "s"} left`;
}

/** Few enough backup codes left that the card should suggest regenerating. */
export const LOW_BACKUP_CODES = 3;

// ---------------------------------------------------------------------------
// Sessions (L8)
// ---------------------------------------------------------------------------

const CLIENT_LABELS: Record<SessionClient, string> = {
	extension: "Browser extension",
	native: "Mobile app",
	unknown: "Other",
	web: "Web",
};

export interface SessionRow {
	/** Display label of the client ("Web", "Mobile app"…). */
	client: string;
	clientKind: SessionClient;
	current: boolean;
	device: string;
	id: string;
	ip: string;
	lastActiveAt: string;
}

/**
 * Rows for the Sessions card: the current session first, then the most
 * recently active. The device falls back to the user agent when the API
 * sent a generic label.
 */
export function sessionRows(
	sessions: readonly AccountSessionDto[]
): SessionRow[] {
	return [...sessions]
		.sort((a, b) => {
			if (a.current !== b.current) {
				return a.current ? -1 : 1;
			}
			return Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt);
		})
		.map((session) => ({
			client: CLIENT_LABELS[session.client] ?? CLIENT_LABELS.unknown,
			clientKind: session.client in CLIENT_LABELS ? session.client : "unknown",
			current: session.current,
			device: session.device || describeUserAgent(session.userAgent),
			id: session.id,
			ip: session.ipAddress ?? "Unknown IP",
			lastActiveAt: session.lastActiveAt,
		}));
}

/** Number of sessions "Sign out other sessions" would end. */
export function otherSessionCount(
	sessions: readonly AccountSessionDto[]
): number {
	return sessions.filter((session) => !session.current).length;
}

// ---------------------------------------------------------------------------
// Audit log (L8)
// ---------------------------------------------------------------------------

export const AUDIT_PAGE_SIZE = 50;

/** Query string for `GET /api/account/audit` (empty values left out). */
export function auditQueryString(query: Partial<AccountAuditQuery>): string {
	const params = new URLSearchParams();
	if (query.before) {
		params.set("before", query.before);
	}
	if (query.limit !== undefined) {
		params.set("limit", String(query.limit));
	}
	if (query.serverId) {
		params.set("serverId", query.serverId);
	}
	if (query.format && query.format !== "json") {
		params.set("format", query.format);
	}
	const qs = params.toString();
	return qs ? `?${qs}` : "";
}

/** Who did it, for the audit table. */
export function auditActorLabel(entry: AccountAuditEntryDto): string {
	const via = entry.actorType === "api_key" ? " (API key)" : "";
	if (entry.actor) {
		return `${entry.actor.name || entry.actor.email || "Member"}${via}`;
	}
	switch (entry.actorType) {
		case "schedule":
			return "Schedule";
		case "waker":
			return "Player joining";
		case "sftp":
			return "SFTP";
		case "api_key":
			return "API key";
		default:
			return "System";
	}
}

/** Where it happened: the server name, or "Account" for account events. */
export function auditScopeLabel(entry: AccountAuditEntryDto): string {
	if (!entry.serverId) {
		return "Account";
	}
	return entry.serverName ?? "Deleted server";
}

/** Short device label for the audit table; the full UA goes in a title. */
export function auditDeviceLabel(entry: AccountAuditEntryDto): string | null {
	return entry.userAgent ? describeUserAgent(entry.userAgent) : null;
}
