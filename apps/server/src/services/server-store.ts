import { toGameServerDto } from "@alchemy/db/dto";
import { isObjectIdString } from "@alchemy/db/ids";
import {
	GameServer,
	type GameServerDoc,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import type { GameServerDto } from "@alchemy/shared/api";
import type { ServerAccess } from "@alchemy/shared/permissions";
import type { QueryFilter, UpdateQuery } from "mongoose";

import { dtoForCurrentClient } from "../lib/client-capabilities";
import type { ServerBus } from "../realtime/bus";

/**
 * All GameServer mutations that should reach open panels go through here so
 * a `server` frame is broadcast with the fresh DTO.
 */
export class ServerStore {
	private readonly bus: ServerBus;
	private readonly dnsZone: string | null;
	private readonly agentBuildId: string | null;

	constructor(
		bus: ServerBus,
		options: { agentBuildId?: string | null; dnsZone: string | null }
	) {
		this.bus = bus;
		this.dnsZone = options.dnsZone;
		this.agentBuildId = options.agentBuildId ?? null;
	}

	/**
	 * Public DTO as seen with `access` (default: the owner's), mapped for
	 * the calling client (v5: pre-v5 clients never see v5 plan ids).
	 */
	toDto(
		server:
			| GameServerDoc
			| (GameServerFields & { _id: { toString: () => string } }),
		access?: ServerAccess
	): GameServerDto {
		return dtoForCurrentClient(this.fullDto(server, access));
	}

	/** The unmapped DTO (bus frames; each socket maps it for its client). */
	fullDto(
		server:
			| GameServerDoc
			| (GameServerFields & { _id: { toString: () => string } }),
		access?: ServerAccess
	): GameServerDto {
		return toGameServerDto(server, {
			access,
			agentBuildId: this.agentBuildId,
			dnsZone: this.dnsZone,
		});
	}

	findById(id: string): Promise<GameServerDoc | null> {
		if (!isObjectIdString(id)) {
			return Promise.resolve(null);
		}
		return GameServer.findById(id).exec();
	}

	/** Atomic update; returns the updated doc (null when the filter did not match). */
	async update(
		id: string,
		update: UpdateQuery<GameServerFields>,
		extraFilter: QueryFilter<GameServerFields> = {}
	): Promise<GameServerDoc | null> {
		if (!isObjectIdString(id)) {
			return null;
		}
		const doc = await GameServer.findOneAndUpdate(
			{ _id: id, ...extraFilter },
			update,
			{
				returnDocument: "after",
			}
		).exec();
		if (doc) {
			this.publish(doc);
		}
		return doc;
	}

	publish(doc: GameServerDoc): void {
		this.bus.publish(doc._id.toString(), {
			server: this.fullDto(doc),
			type: "server",
		});
	}
}
