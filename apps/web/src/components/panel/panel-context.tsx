"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import { GAMES, type GameDefinition } from "@alchemy/shared/games";
import {
	hasPermission,
	type Permission,
	type ServerAccess,
	serverAccess,
} from "@alchemy/shared/permissions";
import {
	LOCATIONS,
	type LocationId,
	PLANS,
	type Plan,
} from "@alchemy/shared/plans";
import { createContext, useContext } from "react";

export interface PanelValue {
	/** What the signed-in user may do on this server (F5). */
	access: ServerAccess;
	/** Base URL of the panel, e.g. "/servers/abc". */
	basePath: string;
	/** Shorthand for `hasPermission(access, permission)`; UI hint only. */
	can: (permission: Permission) => boolean;
	game: GameDefinition;
	/** The signed-in user owns the server. */
	isOwner: boolean;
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
	const access = serverAccess(server);
	return {
		access,
		basePath: `/servers/${server.id}`,
		can: (permission) => hasPermission(access, permission),
		game: GAMES[server.gameId],
		isOwner: access.role === "owner",
		location: LOCATIONS[server.location],
		plan: PLANS[server.planId],
		server,
	};
}

/** Whether the agent tunnel is up, i.e. console/files/backups can work. */
export function agentAvailable(server: GameServerDto): boolean {
	return server.agentConnected && server.status !== "hibernated";
}

export interface PanelNavigationValue {
	/**
	 * Ask before leaving when an editor holds unsaved changes. Resolves true
	 * when navigation may proceed (nothing dirty, or the user chose Discard).
	 */
	confirmNavigation: () => Promise<boolean>;
	/** Navigate to `href` after {@link confirmNavigation}. */
	navigate: (href: string) => void;
	/** Register an unsaved-changes guard; returns the unregister function. */
	registerNavigationGuard: (
		id: string,
		isDirty: () => boolean,
		label: string
	) => () => void;
}

export const PanelNavigationContext =
	createContext<PanelNavigationValue | null>(null);

const PASSTHROUGH_NAVIGATION: PanelNavigationValue = {
	confirmNavigation: () => Promise.resolve(true),
	navigate: (href) => window.location.assign(href),
	registerNavigationGuard: () => () => undefined,
};

/** Unsaved-changes guard API of the panel (no-op outside the panel). */
export function usePanelNavigation(): PanelNavigationValue {
	return useContext(PanelNavigationContext) ?? PASSTHROUGH_NAVIGATION;
}
