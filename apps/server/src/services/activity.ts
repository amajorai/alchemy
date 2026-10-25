import { toObjectId } from "@alchemy/db/ids";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import type { AccountAuditEventType } from "@alchemy/shared/account-security";
import type { ActivityEntryDto } from "@alchemy/shared/api";
import type { ActorType } from "@alchemy/shared/api-keys";

import { currentActor, storedUserAgent } from "../lib/actor-context";

import { createLogger, errorMessage } from "../lib/logger";
import { findUsers } from "./users";

const log = createLogger("activity");

export interface ActivityInput {
	/**
	 * v4 F3: who acted. Defaults to the request's actor for user actions
	 * (`api_key` with `keyId` for key requests), else "system".
	 */
	actorType?: ActorType;
	/**
	 * v6 L8: client IP. Defaults to the request's (trusted-proxy aware) for
	 * user actions; system entries have none.
	 */
	ip?: string | null;
	/** v4 F3: the API key of an `api_key` action (defaults from the request). */
	keyId?: string | null;
	message: string;
	metadata?: Record<string, unknown>;
	serverId: string;
	type: string;
	/** v6 L8: User-Agent (defaults from the request like `ip`; at most 512 chars). */
	userAgent?: string | null;
	userId?: string | null;
}

/** Receives every activity entry after it was written (v3 F1 notifier). */
export type ActivityListener = (
	entry: ActivityInput & { createdAt: Date }
) => void;

const listeners = new Set<ActivityListener>();

/** Observe activity entries in-process; returns the unsubscribe function. */
export function onActivity(listener: ActivityListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function notifyListeners(input: ActivityInput): void {
	const entry = { ...input, createdAt: new Date() };
	for (const listener of [...listeners]) {
		try {
			listener(entry);
		} catch (error) {
			log.warn("activity listener failed", {
				error: errorMessage(error),
				type: input.type,
			});
		}
	}
}

interface StoredActivity {
	actorType: ActorType | null;
	ip: string | null;
	keyId: string | null;
	message: string;
	metadata: Record<string, unknown>;
	serverId: string | null;
	type: string;
	userAgent: string | null;
	userId: string | null;
}

async function writeActivity(entry: StoredActivity): Promise<void> {
	try {
		await ActivityLog.create({
			actorType: entry.actorType,
			keyId: entry.keyId,
			message: entry.message.slice(0, 2000),
			metadata: entry.metadata,
			serverId: entry.serverId === null ? null : toObjectId(entry.serverId),
			type: entry.type,
			userId: entry.userId,
			// v6 L8: only stored when known (the retention sweep unsets them).
			...(entry.ip ? { ip: entry.ip } : {}),
			...(entry.userAgent ? { userAgent: entry.userAgent } : {}),
		});
	} catch (error) {
		log.warn("failed to write activity", {
			error: errorMessage(error),
			serverId: entry.serverId,
			type: entry.type,
		});
	}
}

/**
 * Append an activity entry and notify listeners. Never throws (activity is
 * best-effort).
 */
export async function logActivity(raw: ActivityInput): Promise<void> {
	const input = withActor(raw);
	notifyListeners(input);
	await writeActivity({
		actorType: input.actorType ?? null,
		ip: input.ip ?? null,
		keyId: input.keyId ?? null,
		message: input.message,
		metadata: input.metadata ?? {},
		serverId: input.serverId,
		type: input.type,
		userAgent: storedUserAgent(input.userAgent),
		userId: input.userId ?? null,
	});
}

/** v6 L8: an account-level audit entry (`serverId: null`). */
export interface AccountActivityInput {
	ip?: string | null;
	message: string;
	metadata?: Record<string, unknown>;
	type: AccountAuditEventType;
	userAgent?: string | null;
	userId: string;
}

/**
 * v6 L8: append an account event (sign-in, password, 2FA, sessions, API
 * keys, deletion). IP and user agent default to the current request's.
 * Never throws; account events do not reach the notifier.
 */
export async function logAccountActivity(
	raw: AccountActivityInput
): Promise<void> {
	const actor = currentActor();
	await writeActivity({
		actorType: actor?.actorType ?? "user",
		ip: raw.ip === undefined ? (actor?.ip ?? null) : raw.ip,
		keyId: actor?.keyId ?? null,
		message: raw.message,
		metadata: raw.metadata ?? {},
		serverId: null,
		type: raw.type,
		userAgent: storedUserAgent(
			raw.userAgent === undefined ? actor?.userAgent : raw.userAgent
		),
		userId: raw.userId,
	});
}

/**
 * Fill `actorType` / `keyId` and (v6 L8) the client IP and user agent
 * from the request's actor (v4 F3). System entries get neither.
 */
function withActor(input: ActivityInput): ActivityInput {
	const actor = currentActor();
	if (!(input.userId && actor)) {
		return input.actorType
			? input
			: { ...input, actorType: input.userId ? "user" : "system" };
	}
	return {
		...input,
		actorType: input.actorType ?? actor.actorType,
		ip: input.ip === undefined ? (actor.ip ?? null) : input.ip,
		keyId: input.actorType ? input.keyId : (input.keyId ?? actor.keyId),
		userAgent:
			input.userAgent === undefined
				? (actor.userAgent ?? null)
				: input.userAgent,
	};
}

export type ActivityDto = ActivityEntryDto;

/**
 * Who reads a feed (v6 L8): `ip` and `userAgent` are only sent to the
 * server owner and, on their own entries, to the actor.
 */
export interface ActivityViewer {
	isOwner: boolean;
	userId: string;
}

/** Newest first; `actor` resolves the acting user (members are attributed, F5). */
export async function listActivity(
	serverId: string,
	limit = 100,
	viewer: ActivityViewer | null = null
): Promise<ActivityDto[]> {
	const rows = await ActivityLog.find({ serverId: toObjectId(serverId) })
		.sort({ createdAt: -1 })
		.limit(Math.min(Math.max(limit, 1), 500))
		.lean()
		.exec();
	const actors = await findUsers(rows.map((row) => row.userId));
	return rows.map((row) => {
		const actor = row.userId ? actors.get(row.userId) : undefined;
		const origin =
			viewer && (viewer.isOwner || row.userId === viewer.userId)
				? { ip: row.ip ?? null, userAgent: row.userAgent ?? null }
				: {};
		return {
			actor: actor
				? { email: actor.email || null, id: actor.id, name: actor.name }
				: null,
			actorType: row.actorType ?? (row.userId ? "user" : "system"),
			createdAt: new Date(row.createdAt).toISOString(),
			id: row._id.toString(),
			keyId: row.keyId ?? null,
			message: row.message,
			metadata: row.metadata ?? {},
			type: row.type,
			userId: row.userId ?? null,
			...origin,
		};
	});
}
