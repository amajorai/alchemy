import { toGameServerDto } from "@alchemy/db/dto";
import { isObjectIdString } from "@alchemy/db/ids";
import {
	GameServer,
	type GameServerDoc,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import type { GameServerDto } from "@alchemy/shared/api";
import type { QueryFilter, UpdateQuery } from "mongoose";

import type { ServerBus } from "../realtime/bus";

/**
 * All GameServer mutations that should reach open panels go through here so
 * a `server` frame is broadcast with the fresh DTO.
 */
export class ServerStore {
	private readonly bus: ServerBus;
	private readonly dnsZone: string | null;

	constructor(bus: ServerBus, options: { dnsZone: string | null }) {
		this.bus = bus;
		this.dnsZone = options.dnsZone;
	}

	toDto(
		server:
			| GameServerDoc
			| (GameServerFields & { _id: { toString: () => string } })
	): GameServerDto {
		return toGameServerDto(server, { dnsZone: this.dnsZone });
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
			server: this.toDto(doc),
			type: "server",
		});
	}
}
