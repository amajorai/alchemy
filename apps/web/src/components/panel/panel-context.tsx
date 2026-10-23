"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import { GAMES, type GameDefinition } from "@alchemy/shared/games";
import {
	LOCATIONS,
	type LocationId,
	PLANS,
	type Plan,
} from "@alchemy/shared/plans";
import { createContext, useContext } from "react";

export interface PanelValue {
	/** Base URL of the panel, e.g. "/servers/abc". */
	basePath: string;
	game: GameDefinition;
	location: (typeof LOCATIONS)[LocationId];
	plan: Plan;
	server: GameServerDto;
}

export const PanelContext = createContext<PanelValue | null>(null);

/** The loaded server + its catalog entries. Only available inside the server panel layout. */
export function usePanel(): PanelValue {
	const value = useContext(PanelContext);
	if (!value) {
		throw new Error("usePanel must be used inside the server panel layout");
	}
	return value;
}

export function buildPanelValue(server: GameServerDto): PanelValue {
	return {
		basePath: `/servers/${server.id}`,
		game: GAMES[server.gameId],
		location: LOCATIONS[server.location],
		plan: PLANS[server.planId],
		server,
	};
}

/** Whether the agent tunnel is up, i.e. console/files/backups can work. */
export function agentAvailable(server: GameServerDto): boolean {
	return server.agentConnected && server.status !== "hibernated";
}
