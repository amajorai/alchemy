import { z } from "zod";

import { ActorTypeSchema } from "./api-keys";

/**
 * Account security (v6 U6 + L8): password reset, two-factor
 * authentication (TOTP + backup codes), the sessions list and the
 * account-wide audit log with CSV export.
 *
 * Password reset and 2FA use Better Auth's own endpoints under
 * `/api/auth/*` (they are not in the route registry, like sign-in):
 *
 *   POST /api/auth/request-password-reset { email, redirectTo }   always 200 (no account enumeration)
 *        redirectTo = `${WEB_URL}${PASSWORD_RESET_PATH}`; the mailed link
 *        (`emailAndPassword.sendResetPassword`) hits the API, which redirects
 *        to `redirectTo?token=<token>` or `?error=INVALID_TOKEN`.
 *   POST /api/auth/reset-password { newPassword, token }           revokes every session of the user
 *   POST /api/auth/two-factor/enable  { password }                 -> { totpURI, backupCodes }
 *   POST /api/auth/two-factor/verify-totp { code, trustDevice }    (enables 2FA on the first success)
 *   POST /api/auth/two-factor/disable { password }
 *   POST /api/auth/two-factor/generate-backup-codes { password }   -> { backupCodes }
 *   POST /api/auth/two-factor/verify-backup-code { code }
 *   Sign-in of a user with 2FA answers `{ twoFactorRedirect: true }`; the
 *   client then shows the code prompt and calls verify-totp or
 *   verify-backup-code (web: `/sign-in/two-factor`, native: a modal).
 *
 * Own routes (session only; API keys get 403 `session_required`):
 *
 *   GET    /api/account/sessions                   -> AccountSessionsResponse
 *   DELETE /api/account/sessions/:sessionId        -> { ok }          (404 `not_found` for other users' ids;
 *                                                                       the current session may be revoked = sign out)
 *   POST   /api/account/sessions/revoke-others     -> RevokeOtherSessionsResponse
 *   GET    /api/account/audit?before=&limit=&serverId=&format=json|csv
 *          -> AccountAuditResponse (json) | text/csv attachment (`alchemy-audit-<date>.csv`, {@link auditCsv})
 *
 * `AccountDto.security` ({@link AccountSecurityDtoSchema}) tells clients
 * whether 2FA is on. Every account security change writes an audit entry
 * ({@link ACCOUNT_AUDIT_EVENT_TYPES}) with the caller's IP and user agent.
 */

// ---------------------------------------------------------------------------
// Password reset (U6)
// ---------------------------------------------------------------------------

/** Better Auth's default minimum, enforced by the server and both forms. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
/** `emailAndPassword.resetPasswordTokenExpiresIn`. */
export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 60 * 60;
/** Web page that asks for the email address (linked as "Forgot password?"). */
export const FORGOT_PASSWORD_PATH = "/forgot-password";
/** Web page the reset link lands on (`?token=` or `?error=INVALID_TOKEN`). */
export const PASSWORD_RESET_PATH = "/reset-password";
/** `?error=` value Better Auth appends when the token is unknown or expired. */
export const PASSWORD_RESET_INVALID_TOKEN_ERROR = "INVALID_TOKEN";

export const PasswordSchema = z
	.string()
	.min(PASSWORD_MIN_LENGTH)
	.max(PASSWORD_MAX_LENGTH);

/** Web/native "Forgot password?" form. */
export const ForgotPasswordInputSchema = z.object({
	email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
});
export type ForgotPasswordInput = z.infer<typeof ForgotPasswordInputSchema>;

/** Web reset form; `confirmPassword` is checked client side only. */
export const ResetPasswordInputSchema = z
	.object({
		confirmPassword: z.string(),
		newPassword: PasswordSchema,
		token: z.string().min(1).max(512),
	})
	.refine((input) => input.newPassword === input.confirmPassword, {
		message: "Passwords do not match",
		path: ["confirmPassword"],
	});
export type ResetPasswordInput = z.infer<typeof ResetPasswordInputSchema>;

// ---------------------------------------------------------------------------
// Two-factor authentication (L8)
// ---------------------------------------------------------------------------

/** `twoFactor({ issuer })`: the name shown in authenticator apps. */
export const TWO_FACTOR_ISSUER = "Alchemy Game Cloud";
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
/** Backup codes generated on enable and on regenerate. */
export const BACKUP_CODE_COUNT = 10;
/** "Trust this device" skips the code prompt for this long. */
export const TRUSTED_DEVICE_DAYS = 30;

const TOTP_CODE = /^\d{6}$/;
/** Accepts "123 456" and "123456". */
export const TotpCodeSchema = z
	.string()
	.transform((value) => value.replaceAll(/\s/g, ""))
	.pipe(z.string().regex(TOTP_CODE, "Enter the 6-digit code"));

/** Backup codes as Better Auth formats them (`xxxxx-xxxxx`), case-insensitive. */
export const BackupCodeSchema = z.string().trim().min(8).max(32);

/** `AccountDto.security` (absent from pre-v6 APIs). */
export const AccountSecurityDtoSchema = z.object({
	/** Backup codes left (null when 2FA is off or unknown). */
	backupCodesRemaining: z.number().int().min(0).nullable(),
	twoFactorEnabled: z.boolean(),
});
export type AccountSecurityDto = z.infer<typeof AccountSecurityDtoSchema>;

// ---------------------------------------------------------------------------
// Sessions (L8)
// ---------------------------------------------------------------------------

export const SessionClientSchema = z.enum([
	"web",
	"native",
	"extension",
	"unknown",
]);
export type SessionClient = z.infer<typeof SessionClientSchema>;

/** One Better Auth session of the caller. Never carries the session token. */
export const AccountSessionDtoSchema = z.object({
	client: SessionClientSchema,
	createdAt: z.string(),
	/** This is the session making the request. */
	current: z.boolean(),
	/** `describeUserAgent(userAgent)`, e.g. "Firefox on Windows". */
	device: z.string(),
	expiresAt: z.string(),
	id: z.string(),
	ipAddress: z.string().nullable(),
	/** Last activity (Better Auth refreshes `updatedAt` with the session). */
	lastActiveAt: z.string(),
	userAgent: z.string().nullable(),
});
export type AccountSessionDto = z.infer<typeof AccountSessionDtoSchema>;

/** Newest activity first; the current session is always included. */
export const AccountSessionsResponseSchema = z.object({
	sessions: z.array(AccountSessionDtoSchema),
});
export type AccountSessionsResponse = z.infer<
	typeof AccountSessionsResponseSchema
>;

export const RevokeOtherSessionsResponseSchema = z.object({
	revoked: z.number().int().min(0),
});
export type RevokeOtherSessionsResponse = z.infer<
	typeof RevokeOtherSessionsResponseSchema
>;

const BROWSERS: readonly [RegExp, string][] = [
	[/Edg(?:e|A|iOS)?\//, "Edge"],
	[/OPR\/|Opera/, "Opera"],
	[/Firefox\/|FxiOS\//, "Firefox"],
	[/Chrome\/|CriOS\//, "Chrome"],
	[/Safari\//, "Safari"],
];
const SYSTEMS: readonly [RegExp, string][] = [
	[/iPhone|iPad|iPod/, "iOS"],
	[/Android/, "Android"],
	[/Windows/, "Windows"],
	[/Mac OS X|Macintosh/, "macOS"],
	[/CrOS/, "ChromeOS"],
	[/Linux/, "Linux"],
];
const NATIVE_APP = /Expo|okhttp|CFNetwork|Darwin\//;
const EXTENSION = /AlchemyExtension\//;
const SAFARI = /Safari\//;

function firstMatch(
	value: string,
	table: readonly [RegExp, string][]
): string | null {
	for (const [pattern, name] of table) {
		if (pattern.test(value)) {
			return name;
		}
	}
	return null;
}

/** Which client a session came from (by user agent). */
export function sessionClientOf(userAgent: string | null): SessionClient {
	if (!userAgent) {
		return "unknown";
	}
	if (EXTENSION.test(userAgent)) {
		return "extension";
	}
	if (NATIVE_APP.test(userAgent) && !SAFARI.test(userAgent)) {
		return "native";
	}
	return firstMatch(userAgent, BROWSERS) ? "web" : "unknown";
}

/** Short human label for a user agent: "Chrome on macOS", "Alchemy app on iOS". */
export function describeUserAgent(userAgent: string | null): string {
	if (!userAgent) {
		return "Unknown device";
	}
	const system = firstMatch(userAgent, SYSTEMS);
	const client = sessionClientOf(userAgent);
	let app: string | null;
	if (client === "native") {
		app = "Alchemy app";
	} else if (client === "extension") {
		app = "Browser extension";
	} else {
		app = firstMatch(userAgent, BROWSERS);
	}
	if (app && system) {
		return `${app} on ${system}`;
	}
	return app ?? system ?? "Unknown device";
}

// ---------------------------------------------------------------------------
// Audit log (L8)
// ---------------------------------------------------------------------------

/**
 * Account-level activity types (stored in `activity_logs` with
 * `serverId: null`). Server-scoped types (`server.*`, `power.*`, …) keep
 * their existing names.
 */
export const ACCOUNT_AUDIT_EVENT_TYPES = [
	"account.sign_in",
	"account.password_reset_requested",
	"account.password_changed",
	"account.two_factor_enabled",
	"account.two_factor_disabled",
	"account.backup_codes_regenerated",
	"account.session_revoked",
	"account.sessions_revoked",
	"account.api_key_created",
	"account.api_key_revoked",
	"account.email_changed",
	"account.deletion_requested",
	"account.deletion_canceled",
] as const;
export const AccountAuditEventTypeSchema = z.enum(ACCOUNT_AUDIT_EVENT_TYPES);
export type AccountAuditEventType = z.infer<typeof AccountAuditEventTypeSchema>;

/**
 * IP addresses and user agents on activity entries are cleared after this
 * many days (the entry itself follows the normal activity retention).
 */
export const ACTIVITY_IP_RETENTION_DAYS = 90;
export const AUDIT_PAGE_MAX = 500;
export const AUDIT_PAGE_DEFAULT = 100;
/** A CSV export holds at most this many rows (newest first). */
export const AUDIT_CSV_MAX_ROWS = 10_000;

export const AccountAuditQuerySchema = z.object({
	/** Cursor: ISO `createdAt` of the last entry of the previous page. */
	before: z.iso.datetime().optional(),
	format: z.enum(["json", "csv"]).default("json"),
	limit: z.coerce
		.number()
		.int()
		.min(1)
		.max(AUDIT_PAGE_MAX)
		.default(AUDIT_PAGE_DEFAULT),
	/** Only entries of this server (must be owned or a membership). */
	serverId: z.string().min(1).max(64).optional(),
});
export type AccountAuditQuery = z.infer<typeof AccountAuditQuerySchema>;

/**
 * One audit entry: the caller's own actions anywhere, every action on
 * servers they own, and account-level events (`serverId: null`). `ip` and
 * `userAgent` are present for entries the caller may see them on (their
 * own actions, and members' actions on servers they own) until
 * {@link ACTIVITY_IP_RETENTION_DAYS}.
 */
export const AccountAuditEntryDtoSchema = z.object({
	actor: z
		.object({ email: z.string().nullable(), id: z.string(), name: z.string() })
		.nullable(),
	actorType: ActorTypeSchema,
	createdAt: z.string(),
	id: z.string(),
	ip: z.string().nullable(),
	keyId: z.string().nullable(),
	message: z.string(),
	metadata: z.record(z.string(), z.unknown()),
	serverId: z.string().nullable(),
	/** Name at the time of the request (null for account events or deleted servers). */
	serverName: z.string().nullable(),
	type: z.string(),
	userAgent: z.string().nullable(),
});
export type AccountAuditEntryDto = z.infer<typeof AccountAuditEntryDtoSchema>;

export const AccountAuditResponseSchema = z.object({
	entries: z.array(AccountAuditEntryDtoSchema),
	/** Pass as `before` for the next page; null on the last page. */
	nextCursor: z.string().nullable(),
});
export type AccountAuditResponse = z.infer<typeof AccountAuditResponseSchema>;

/** CSV header, in column order. */
export const AUDIT_CSV_COLUMNS = [
	"createdAt",
	"type",
	"message",
	"serverId",
	"serverName",
	"actorType",
	"actorId",
	"actorEmail",
	"keyId",
	"ip",
	"userAgent",
] as const;

/** Cells starting with these are prefixed with `'` (CSV/formula injection). */
const FORMULA_PREFIX = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

/** One CSV cell: formula-guarded and quoted per RFC 4180 when needed. */
export function csvCell(value: string | null | undefined): string {
	if (value === null || value === undefined || value === "") {
		return "";
	}
	const guarded = FORMULA_PREFIX.test(value) ? `'${value}` : value;
	return NEEDS_QUOTES.test(guarded)
		? `"${guarded.replaceAll('"', '""')}"`
		: guarded;
}

/** RFC 4180 CSV (CRLF line ends, header first) of audit entries. */
export function auditCsv(entries: readonly AccountAuditEntryDto[]): string {
	const rows = entries.map((entry) =>
		[
			entry.createdAt,
			entry.type,
			entry.message,
			entry.serverId,
			entry.serverName,
			entry.actorType,
			entry.actor?.id ?? null,
			entry.actor?.email ?? null,
			entry.keyId,
			entry.ip,
			entry.userAgent,
		]
			.map(csvCell)
			.join(",")
	);
	return `${[AUDIT_CSV_COLUMNS.join(","), ...rows].join("\r\n")}\r\n`;
}
