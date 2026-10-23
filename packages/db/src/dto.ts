import type { GameServerDto, ProvisionJobDto } from "@alchemy/shared/api";
import { getGame } from "@alchemy/shared/games";

import type { GameServerFields } from "./models/game-server.model";
import type { ProvisionJobFields } from "./models/provision-job.model";
import { maskVariables } from "./variables";

type WithId<T> = T & { _id: { toString: () => string } };

export interface ConnectAddressOptions {
	/** Hetzner DNS zone (GS_DNS_ZONE); when set the address is `<slug>.<zone>:<port>`. */
	dnsZone?: string | null;
}

/** Public address players connect to, or null when the server has no address yet. */
export function connectAddress(
	server: Pick<GameServerFields, "gameId" | "ipv4" | "localPort" | "slug">,
	options: ConnectAddressOptions = {}
): string | null {
	if (server.localPort) {
		return `127.0.0.1:${server.localPort}`;
	}
	const game = getGame(server.gameId);
	const port =
		game?.ports.find((p) => p.name === "game")?.port ?? game?.ports[0]?.port;
	let host: string | null = null;
	if (options.dnsZone) {
		host = `${server.slug}.${options.dnsZone}`;
	} else if (server.ipv4) {
		host = server.ipv4;
	}
	if (!host) {
		return null;
	}
	return port ? `${host}:${port}` : host;
}

const iso = (d: Date | null | undefined): string | null =>
	d ? new Date(d).toISOString() : null;

/** Map a GameServer document (hydrated or lean) to the public DTO. Secrets are masked. */
export function toGameServerDto(
	server: WithId<GameServerFields>,
	options: ConnectAddressOptions = {}
): GameServerDto {
	return {
		agentConnected: Boolean(server.agentConnected),
		autoHibernate: {
			enabled: server.autoHibernate?.enabled ?? true,
			idleMinutes: server.autoHibernate?.idleMinutes ?? 15,
		},
		billing: {
			currentPeriodEnd: iso(server.billing?.currentPeriodEnd),
			mode: server.billing?.mode ?? "free",
			subscriptionId: server.billing?.subscriptionId ?? null,
		},
		connectAddress: connectAddress(server, options),
		createdAt: iso(server.createdAt) ?? new Date(0).toISOString(),
		gameId: server.gameId,
		hostname: server.hostname ?? null,
		id: server._id.toString(),
		ipv4: server.ipv4 ?? null,
		ipv6: server.ipv6 ?? null,
		lastSeenAt: iso(server.lastSeenAt),
		location: server.location,
		name: server.name,
		planId: server.planId,
		powerState: server.powerState ?? null,
		slug: server.slug,
		status: server.status,
		statusMessage: server.statusMessage ?? null,
		updatedAt: iso(server.updatedAt) ?? new Date(0).toISOString(),
		variables: maskVariables(server.gameId, server.variables),
	};
}

export function toProvisionJobDto(
	job: WithId<ProvisionJobFields>
): ProvisionJobDto {
	return {
		action: job.action,
		attempts: job.attempts,
		createdAt: iso(job.createdAt) ?? new Date(0).toISOString(),
		error: job.error ?? null,
		finishedAt: iso(job.finishedAt),
		id: job._id.toString(),
		log: job.log ?? "",
		serverId: job.serverId.toString(),
		startedAt: iso(job.startedAt),
		status: job.status,
	};
}
