import {
	type CreateServerInput,
	CreateServerResponseSchema,
	type GameServerDto,
} from "@alchemy/shared/api";
import { expect } from "@playwright/test";

import type { Api } from "./api";

/** Provisioning a local agent + fake game; generous for cold CI runners. */
export const PROVISION_TIMEOUT_MS = 120_000;
const POLL_INTERVALS_MS = [250, 500, 1000];

export type ServerPredicate = (server: GameServerDto | null) => boolean;

export const isRunning: ServerPredicate = (server) =>
	server?.status === "active" &&
	server.agentConnected &&
	server.powerState === "running";

export const isHibernated: ServerPredicate = (server) =>
	server?.status === "hibernated";

export const isGone: ServerPredicate = (server) =>
	server === null || server.status === "deleted";

export type CreateServerOptions = Partial<CreateServerInput>;

/** Create a server through the API (billing is disabled, so it is queued immediately). */
export async function createServer(
	api: Api,
	options: CreateServerOptions = {}
): Promise<GameServerDto> {
	const gameId = options.gameId ?? "minecraft-java";
	const input = {
		acceptEula: true,
		gameId,
		location: "fsn1",
		name: `e2e-${Date.now().toString(36)}`,
		planId: "spark",
		...options,
	} satisfies Partial<CreateServerInput>;
	const response = await api.post("/api/servers", input);
	expect(
		response.status,
		`create server: ${JSON.stringify(response.json).slice(0, 400)}`
	).toBe(201);
	return CreateServerResponseSchema.parse(response.json).server;
}

/** Poll GET /api/servers/:id until `predicate` holds; returns the last DTO. */
export async function waitForServer(
	api: Api,
	id: string,
	predicate: ServerPredicate,
	label: string,
	timeout = PROVISION_TIMEOUT_MS
): Promise<GameServerDto | null> {
	let last: GameServerDto | null = null;
	await expect
		.poll(
			async () => {
				last = await api.server(id);
				return predicate(last);
			},
			{
				intervals: POLL_INTERVALS_MS,
				message: `server ${id} ${label}`,
				timeout,
			}
		)
		.toBe(true);
	return last;
}

/** Delete a server and wait until the local agent is torn down. */
export async function deleteServer(api: Api, id: string): Promise<void> {
	const response = await api.delete(`/api/servers/${id}`);
	if (response.status === 404) {
		return;
	}
	expect(response.status, JSON.stringify(response.json)).toBeLessThan(300);
	await waitForServer(api, id, isGone, "deleted");
}
