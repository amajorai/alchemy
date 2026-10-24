import { AsyncLocalStorage } from "node:async_hooks";

import type { ActorType } from "@alchemy/shared/api-keys";

/** Who the current request acts as (v4 F3), for activity attribution. */
export interface ActorContext {
	actorType: ActorType;
	/** API key id of an `api_key` request. */
	keyId: string | null;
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
