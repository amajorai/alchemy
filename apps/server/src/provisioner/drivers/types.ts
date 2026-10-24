import type {
	GameServerFields,
	GameServerHetzner,
} from "@alchemy/db/models/game-server.model";
import type { ProvisionAction } from "@alchemy/shared/api";

export type DriverServer = GameServerFields & {
	_id: { toString: () => string };
};

export interface DriverContext {
	action: ProvisionAction;
	/** Plain agent token for this deployment (only its sha256 is stored). */
	agentToken: string;
	/** Append a line to the job log (streamed to the panel). */
	log: (line: string) => void;
	/**
	 * v4: "network" = reconcile DNS / firewall / ports only and keep the
	 * VM's running state (a `redeploy`). Absent = a full job.
	 */
	scope?: "network" | null;
	server: DriverServer;
	signal: AbortSignal;
	/** Persist fields on the server document before the agent connects (e.g. localPort). */
	updateServer: (patch: Partial<GameServerFields>) => Promise<void>;
	/** Resolve true once the server's agent tunnel is up. */
	waitForAgent: (timeoutMs: number) => Promise<boolean>;
}

export interface DriverResult {
	hetzner?: Partial<GameServerHetzner>;
	hostname?: string | null;
	ipv4?: string | null;
	ipv6?: string | null;
	/**
	 * Waker VM the Floating IP was routed to by a hibernate (F1); null when
	 * none. Undefined: leave the stored value unchanged.
	 */
	wakerServerId?: string | null;
}

export interface ProvisionDriver {
	readonly name: "local" | "alchemy";
	/**
	 * v4: whether a network-scope job of a running server re-applies the
	 * agent (and so needs a rotated token). False: network jobs never touch
	 * the agent (default; local driver: nothing to reconcile).
	 */
	readonly networkJobsRedeployAgent?: boolean;
	/** Re-attach to servers that should be running after an API restart (local driver). */
	recover?: (
		servers: DriverServer[],
		tokenFor: (server: DriverServer) => Promise<string>
	) => Promise<void>;
	run: (ctx: DriverContext) => Promise<DriverResult>;
	shutdown?: () => Promise<void>;
}

/** Statuses whose stack keeps no VM (a network job deploys GS_RUNNING=false). */
const STACK_HIBERNATED = new Set(["hibernated", "hibernating", "suspended"]);

/** Whether a network-scope job must keep the server hibernated (no VM). */
export function hibernatedForStack(
	server: Pick<DriverServer, "desiredState" | "status">
): boolean {
	return (
		STACK_HIBERNATED.has(server.status) || server.desiredState !== "running"
	);
}
