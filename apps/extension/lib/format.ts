import type { GameServerDto, ServerStatus } from "@alchemy/shared/api";
import type { GameId } from "@alchemy/shared/games";
import type { PowerState } from "@alchemy/shared/protocol";

export type Tone = "green" | "yellow" | "red" | "blue" | "gray";

/** Short game labels (kept local so the popup does not bundle zod). */
const GAME_LABELS: Record<GameId, string> = {
	cs2: "CS2",
	"minecraft-bedrock": "Bedrock",
	"minecraft-java": "Minecraft",
	tf2: "TF2",
};

const STATUS: Record<ServerStatus, { label: string; tone: Tone }> = {
	active: { label: "Online", tone: "green" },
	deleted: { label: "Deleted", tone: "gray" },
	deleting: { label: "Deleting", tone: "yellow" },
	error: { label: "Error", tone: "red" },
	hibernated: { label: "Hibernated", tone: "gray" },
	hibernating: { label: "Hibernating", tone: "yellow" },
	installing: { label: "Installing", tone: "blue" },
	pending_payment: { label: "Awaiting payment", tone: "yellow" },
	provisioning: { label: "Provisioning", tone: "blue" },
	queued: { label: "Queued", tone: "blue" },
	suspended: { label: "Suspended", tone: "red" },
	unreachable: { label: "Unreachable", tone: "red" },
	waking: { label: "Waking", tone: "blue" },
};

const POWER: Record<PowerState, { label: string; tone: Tone }> = {
	crashed: { label: "Crashed", tone: "red" },
	installing: { label: "Installing", tone: "blue" },
	running: { label: "Running", tone: "green" },
	starting: { label: "Starting", tone: "yellow" },
	stopped: { label: "Stopped", tone: "gray" },
	stopping: { label: "Stopping", tone: "yellow" },
};

export function gameLabel(gameId: GameId): string {
	return GAME_LABELS[gameId] ?? gameId;
}

/** Badge for a server: the power state while online, otherwise the lifecycle status. */
export function serverBadge(server: GameServerDto): {
	label: string;
	tone: Tone;
} {
	if (server.status === "active") {
		if (!server.agentConnected) {
			return { label: "Agent offline", tone: "red" };
		}
		if (server.powerState) {
			return POWER[server.powerState];
		}
	}
	return STATUS[server.status];
}

export function isTransitional(status: ServerStatus): boolean {
	return (
		status === "queued" ||
		status === "provisioning" ||
		status === "installing" ||
		status === "hibernating" ||
		status === "waking" ||
		status === "deleting"
	);
}
