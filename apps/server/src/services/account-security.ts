import type { AccountAuthEvent } from "@alchemy/auth";
import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	type AccountAuditEventType,
	type AccountSecurityDto,
	type AccountSessionDto,
	describeUserAgent,
	sessionClientOf,
} from "@alchemy/shared/account-security";
import mongoose, { type Types } from "mongoose";

import { notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { AppDeps } from "../types";
import { logAccountActivity } from "./activity";

const log = createLogger("account-security");

const SIGN_IN_METHODS: Record<string, string> = {
	backup_code: "with a backup code",
	email_verification: "by verifying the email address",
	otp: "with a one-time code",
	password: "with a password",
	social: "with a social account",
	totp: "with an authenticator code",
};

/** Human message of an account audit event. */
export function accountEventMessage(
	type: AccountAuditEventType,
	metadata: Record<string, unknown> = {}
): string {
	switch (type) {
		case "account.sign_in": {
			const how = SIGN_IN_METHODS[String(metadata.method)] ?? "";
			return how ? `Signed in ${how}` : "Signed in";
		}
		case "account.password_reset_requested":
			return "Password reset requested";
		case "account.password_changed":
			return metadata.via === "reset"
				? "Password changed with a reset link (all sessions signed out)"
				: "Password changed";
		case "account.two_factor_enabled":
			return "Two-factor authentication turned on";
		case "account.two_factor_disabled":
			return "Two-factor authentication turned off";
		case "account.backup_codes_regenerated":
			return "Backup codes regenerated";
		case "account.session_revoked":
			return metadata.current
				? "Signed out of this session"
				: `Signed out a session (${String(metadata.device ?? "unknown device")})`;
		case "account.sessions_revoked":
			return `Signed out ${Number(metadata.count ?? 0)} other session(s)`;
		case "account.api_key_created":
			return `API key "${String(metadata.name ?? "")}" created`;
		case "account.api_key_revoked":
			return "API key deleted";
		case "account.email_changed":
			return "Email address changed";
		case "account.deletion_requested":
			return "Account deletion requested";
		case "account.deletion_canceled":
			return "Account deletion canceled";
		default:
			return type;
	}
}

/** `createAuth({ onAccountEvent })`: Better Auth events into the audit log. */
export async function recordAccountAuthEvent(
	event: AccountAuthEvent
): Promise<void> {
	await logAccountActivity({
		ip: event.ip,
		message: accountEventMessage(event.type, event.metadata),
		metadata: event.metadata ?? {},
		type: event.type,
		userAgent: event.userAgent,
		userId: event.userId,
	});
}

/** Write an account event with the current request's IP and user agent. */
export async function logAccountEvent(
	userId: string,
	type: AccountAuditEventType,
	metadata: Record<string, unknown> = {}
): Promise<void> {
	await logAccountActivity({
		message: accountEventMessage(type, metadata),
		metadata,
		type,
		userId,
	});
}

// ---------------------------------------------------------------------------
// 2FA state (AccountDto.security)
// ---------------------------------------------------------------------------

/**
 * `AccountDto.security` (v6 L8): read from the user row (the session's
 * cached copy can be up to 5 minutes old); the backup codes left come
 * from Better Auth's server-only `viewBackupCodes`.
 */
export async function accountSecurity(
	deps: Pick<AppDeps, "auth">,
	userId: string
): Promise<AccountSecurityDto> {
	if (!isObjectIdString(userId)) {
		return { backupCodesRemaining: null, twoFactorEnabled: false };
	}
	const row = await mongoose.connection
		.collection<{ _id: Types.ObjectId; twoFactorEnabled?: boolean }>("user")
		.findOne(
			{ _id: toObjectId(userId) },
			{ projection: { twoFactorEnabled: 1 } }
		);
	if (!row?.twoFactorEnabled) {
		return { backupCodesRemaining: null, twoFactorEnabled: false };
	}
	let backupCodesRemaining: number | null = null;
	try {
		const view = (
			deps.auth.api as {
				viewBackupCodes?: (input: {
					body: { userId: string };
				}) => Promise<{ backupCodes?: unknown[] }>;
			}
		).viewBackupCodes;
		const result = view ? await view({ body: { userId } }) : null;
		backupCodesRemaining = Array.isArray(result?.backupCodes)
			? result.backupCodes.length
			: null;
	} catch (error) {
		log.warn("could not count backup codes", { error: errorMessage(error) });
	}
	return { backupCodesRemaining, twoFactorEnabled: true };
}

// ---------------------------------------------------------------------------
// Sessions (L8)
// ---------------------------------------------------------------------------

interface SessionRow {
	_id: Types.ObjectId;
	createdAt?: Date;
	expiresAt: Date;
	ipAddress?: string | null;
	token: string;
	updatedAt?: Date;
	userAgent?: string | null;
	userId: Types.ObjectId | string;
}

function sessions() {
	return mongoose.connection.collection<SessionRow>("session");
}

/** The adapter stores `userId` as an ObjectId; match strings too. */
function userIdFilter(userId: string) {
	return isObjectIdString(userId)
		? { $in: [toObjectId(userId), userId] }
		: userId;
}

function iso(date: Date | null | undefined, fallback: Date): string {
	return new Date(date ?? fallback).toISOString();
}

/** One session as the client sees it (never the token). */
export function toAccountSessionDto(
	row: SessionRow,
	currentSessionId: string | null
): AccountSessionDto {
	const id = row._id.toString();
	const userAgent = row.userAgent || null;
	const created = row.createdAt ?? row.expiresAt;
	return {
		client: sessionClientOf(userAgent),
		createdAt: iso(row.createdAt, created),
		current: id === currentSessionId,
		device: describeUserAgent(userAgent),
		expiresAt: iso(row.expiresAt, created),
		id,
		ipAddress: row.ipAddress || null,
		lastActiveAt: iso(row.updatedAt ?? row.createdAt, created),
		userAgent,
	};
}

/**
 * The caller's unexpired sessions, most recently active first, with the
 * current one flagged (and always listed first among equals).
 */
export async function listAccountSessions(
	userId: string,
	currentSessionId: string | null,
	now = new Date()
): Promise<AccountSessionDto[]> {
	const rows = await sessions()
		.find({ expiresAt: { $gt: now }, userId: userIdFilter(userId) })
		.sort({ updatedAt: -1 })
		.limit(200)
		.toArray();
	return rows
		.map((row) => toAccountSessionDto(row, currentSessionId))
		.sort(
			(a, b) =>
				Number(b.current) - Number(a.current) ||
				b.lastActiveAt.localeCompare(a.lastActiveAt)
		);
}

/**
 * Delete one session of the caller. Another user's (or an unknown) id is
 * 404 `not_found`. Returns the removed session.
 */
export async function revokeAccountSession(
	userId: string,
	sessionId: string,
	currentSessionId: string | null
): Promise<AccountSessionDto> {
	if (!isObjectIdString(sessionId)) {
		throw notFound("Session not found");
	}
	const row = await sessions().findOneAndDelete({
		_id: toObjectId(sessionId),
		userId: userIdFilter(userId),
	});
	if (!row) {
		throw notFound("Session not found");
	}
	return toAccountSessionDto(row, currentSessionId);
}

/**
 * v6: whether Better Auth session `sessionId` still exists and is
 * unexpired (sockets opened with it re-check this).
 */
export async function sessionActive(
	sessionId: string,
	now = new Date()
): Promise<boolean> {
	if (!isObjectIdString(sessionId)) {
		return false;
	}
	const row = await sessions().findOne(
		{ _id: toObjectId(sessionId), expiresAt: { $gt: now } },
		{ projection: { _id: 1 } }
	);
	return row !== null;
}

/** Delete every session of the caller except `currentSessionId`. */
export async function revokeOtherAccountSessions(
	userId: string,
	currentSessionId: string | null
): Promise<number> {
	const keep =
		currentSessionId && isObjectIdString(currentSessionId)
			? { _id: { $ne: toObjectId(currentSessionId) } }
			: {};
	const result = await sessions().deleteMany({
		...keep,
		userId: userIdFilter(userId),
	});
	return result.deletedCount;
}
