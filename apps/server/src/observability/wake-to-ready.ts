import { GameServer } from "@alchemy/db/models/game-server.model";
import {
	type WakeSource,
	WakeSourceSchema,
} from "@alchemy/shared/observability";

import { observeWakeToReady } from "./counters";

/**
 * A request older than this is a leftover (a wake that failed or never
 * started the game, then a start much later), not a wake: cleared but not
 * recorded. Above the capacity waits of a wake (5 + 15 + 60 min).
 */
export const MAX_WAKE_TO_READY_SECONDS = 3 * 60 * 60;

/**
 * v6 L13: the agent reports the game running. When a wake request is open
 * (`GameServer.wakeRequest`, set by `queueWake`), clear it atomically (one
 * API instance observes it) and record the time from the request into
 * `alchemy_wake_to_ready_seconds`. Returns the observed seconds, or null.
 */
export async function observeWakeReady(
	serverId: string,
	now = new Date()
): Promise<number | null> {
	const before = await GameServer.findOneAndUpdate(
		{ _id: serverId, wakeRequest: { $ne: null } },
		{ $set: { wakeRequest: null } },
		{ projection: { location: 1, wakeRequest: 1 }, returnDocument: "before" }
	)
		.lean()
		.exec();
	const request = before?.wakeRequest;
	if (!(before && request?.at)) {
		return null;
	}
	const parsed = WakeSourceSchema.safeParse(request.source);
	const source: WakeSource = parsed.success ? parsed.data : "manual";
	const seconds = Math.max(
		0,
		(now.getTime() - new Date(request.at).getTime()) / 1000
	);
	if (seconds > MAX_WAKE_TO_READY_SECONDS) {
		return null;
	}
	observeWakeToReady(before.location, source, seconds);
	return seconds;
}
