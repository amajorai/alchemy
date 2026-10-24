import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import { AccountDeletion } from "@alchemy/db/models/account-deletion.model";
import {
	type ConsentStatusDto,
	consentStatus,
	LEGAL_VERSION,
	needsConsent,
} from "@alchemy/shared/legal";
import mongoose from "mongoose";

import { ApiHttpError, conflict } from "../lib/errors";

/** The consent fields Better Auth stores on `user` (v5 B6). */
interface UserConsentRow {
	termsAcceptedAt?: Date | null;
	termsVersion?: string | null;
}

function users() {
	return mongoose.connection.collection<
		UserConsentRow & { _id: mongoose.Types.ObjectId }
	>("user");
}

/** The stored consent of a user (unknown users read as never consented). */
export async function userConsent(userId: string): Promise<ConsentStatusDto> {
	const row = isObjectIdString(userId)
		? await users().findOne(
				{ _id: toObjectId(userId) },
				{ projection: { termsAcceptedAt: 1, termsVersion: 1 } }
			)
		: null;
	return consentStatus({
		termsAcceptedAt: row?.termsAcceptedAt ?? null,
		termsVersion: row?.termsVersion ?? null,
	});
}

/** 403 `consent_required` (details `{ version }`). */
export const consentRequired = () =>
	new ApiHttpError(
		403,
		"consent_required",
		"Accept the current Terms of Service, Privacy Policy and Acceptable Use Policy first",
		{ version: LEGAL_VERSION }
	);

/**
 * v5 B6: creating, paying for or upgrading servers needs consent to the
 * current `LEGAL_VERSION` (reads keep working for older clients).
 */
export async function assertConsent(userId: string): Promise<void> {
	const status = await userConsent(userId);
	if (status.required) {
		throw consentRequired();
	}
}

/**
 * `POST /api/account/consent`: record acceptance of `version`, which must
 * be the current one (409 `consent_outdated` otherwise).
 */
export async function acceptTerms(
	userId: string,
	version: string,
	now = new Date()
): Promise<ConsentStatusDto> {
	if (needsConsent(version)) {
		throw conflict(
			`Version ${version} is not current; reload and accept ${LEGAL_VERSION}`,
			"consent_outdated"
		);
	}
	await users().updateOne(
		{ _id: toObjectId(userId) },
		{ $set: { termsAcceptedAt: now, termsVersion: version, updatedAt: now } }
	);
	return consentStatus({ termsAcceptedAt: now, termsVersion: version });
}

/** Routes a user with a pending deletion may still call (H7). */
const DELETION_ALLOWED: readonly [method: string, pattern: RegExp][] = [
	["GET", /^\/api\/account\/?$/],
	["GET", /^\/api\/account\/export\/?$/],
	["*", /^\/api\/account\/deletion\/?$/],
];

export function allowedWhileDeletionPending(
	method: string,
	path: string
): boolean {
	return DELETION_ALLOWED.some(
		([allowed, pattern]) =>
			(allowed === "*" || allowed === method.toUpperCase()) &&
			pattern.test(path)
	);
}

/** Whether a user has a scheduled (not yet purged) account deletion. */
export async function deletionPending(userId: string): Promise<boolean> {
	const found = await AccountDeletion.exists({
		status: "scheduled",
		userId,
	}).exec();
	return found !== null;
}

/** 403 `deletion_pending` for every route but the allowed ones (H7). */
export async function assertNotDeletionPending(
	method: string,
	path: string,
	userId: string
): Promise<void> {
	if (allowedWhileDeletionPending(method, path)) {
		return;
	}
	if (await deletionPending(userId)) {
		throw new ApiHttpError(
			403,
			"deletion_pending",
			"This account is scheduled for deletion; cancel the deletion to use it again"
		);
	}
}
