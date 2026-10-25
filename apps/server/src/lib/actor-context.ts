import { AsyncLocalStorage } from "node:async_hooks";

import { ACTIVITY_USER_AGENT_MAX_CHARS } from "@alchemy/db/models/activity-log.model";
import type { ActorType } from "@alchemy/shared/api-keys";

/** Who the current request acts as (v4 F3), for activity attribution. */
export interface ActorContext {
	actorType: ActorType;
	/**
	 * v6 L8: client address of the request (`clientIp`, trusted-proxy
	 * aware); null when unknown.
	 */
	ip?: string | null;
	/** API key id of an `api_key` request. */
	keyId: string | null;
	/** v6 L8: the request's User-Agent (truncated); null when absent. */
	userAgent?: string | null;
}

const storage = new AsyncLocalStorage<ActorContext>();

/** Run `fn` with `context` as the current actor (set by the auth middleware). */
export function runAsActor<T>(context: ActorContext, fn: () => T): T {
	return storage.run(context, fn);
}

/** The current request's actor, if any. */
export function currentActor(): ActorContext | undefined {
	return storage.getStore();
}

/** v6 L8: a User-Agent as stored on activity entries (trimmed, at most 512 chars). */
export function storedUserAgent(
	value: string | null | undefined
): string | null {
	const trimmed = value?.trim() ?? "";
	return trimmed ? trimmed.slice(0, ACTIVITY_USER_AGENT_MAX_CHARS) : null;
}
