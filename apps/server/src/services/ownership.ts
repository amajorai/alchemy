import { isObjectIdString } from "@alchemy/db/ids";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";

import { notFound } from "../lib/errors";

interface Owned {
	status: string;
	userId: string;
}

/**
 * Ownership guard: a user may only touch their own, non-deleted servers.
 * Anything else is reported as 404 so server ids cannot be probed.
 */
export function assertOwnership<T extends Owned>(
	server: T | null | undefined,
	userId: string
): T {
	if (!server || server.userId !== userId || server.status === "deleted") {
		throw notFound("Server not found");
	}
	return server;
}

export async function loadOwnedServer(
	id: string,
	userId: string
): Promise<GameServerDoc> {
	if (!isObjectIdString(id)) {
		throw notFound("Server not found");
	}
	const server = await GameServer.findOne({ _id: id, userId }).exec();
	return assertOwnership(server, userId);
}
