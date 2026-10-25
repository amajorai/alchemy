"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import { hasPermission, serverAccess } from "@alchemy/shared/permissions";
import { Button } from "@alchemy/ui/components/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Play, Power, RotateCw, Sunrise } from "lucide-react";
import { useCallback } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { queryKeys } from "@/lib/query-keys";
import { isTransitional } from "@/lib/server-status";
import { trialHoursUsedUp } from "@/lib/trial";

export type QuickAction = "start" | "stop" | "restart" | "wake";

const ACTIONS = {
	restart: { icon: RotateCw, label: "Restart", variant: "outline" },
	start: { icon: Play, label: "Start", variant: "default" },
	stop: { icon: Power, label: "Stop", variant: "outline" },
	wake: { icon: Sunrise, label: "Wake", variant: "default" },
} as const;

/** Which quick power actions make sense for a server right now (and are permitted). */
export function availableActions(server: GameServerDto): QuickAction[] {
	if (!hasPermission(serverAccess(server), "power")) {
		return [];
	}
	if (server.status === "hibernated") {
		// An exhausted free trial cannot wake (the card footer says why).
		return trialHoursUsedUp(server) ? [] : ["wake"];
	}
	if (server.status !== "active" || !server.agentConnected) {
		return [];
	}
	switch (server.powerState) {
		case "running":
			return ["restart", "stop"];
		case "starting":
		case "installing":
			return ["stop"];
		case "stopped":
		case "crashed":
		case null:
			return ["start"];
		default:
			return [];
	}
}

async function runAction(
	server: GameServerDto,
	action: QuickAction
): Promise<void> {
	if (action === "wake") {
		await api.wake(server.id);
	} else {
		await api.power(server.id, action);
	}
}

/** Compact start/stop/restart/wake buttons for a server (used by the dashboard). */
export function ServerPowerActions({
	server,
	size = "sm",
}: {
	server: GameServerDto;
	size?: "sm" | "default";
}) {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: (action: QuickAction) => runAction(server, action),
		onError: (error, action) =>
			toast.error(`${ACTIONS[action].label} failed: ${errorMessage(error)}`),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.servers }),
		onSuccess: (_data, action) =>
			toast.success(
				action === "wake"
					? `Waking ${server.name}…`
					: `${ACTIONS[action].label} sent to ${server.name}`
			),
	});

	if (
		isTransitional(server) ||
		(server.status === "active" && server.powerState === "stopping")
	) {
		return (
			<Button disabled size={size} variant="outline">
				<Loader2 className="animate-spin" /> Working…
			</Button>
		);
	}

	const actions = availableActions(server);
	if (!actions.length) {
		return null;
	}

	return (
		<div className="flex items-center gap-1.5">
			{actions.map((action) => (
				<PowerButton
					action={action}
					disabled={mutation.isPending}
					key={action}
					onRun={mutation.mutate}
					pending={mutation.isPending && mutation.variables === action}
					size={size}
				/>
			))}
		</div>
	);
}

function PowerButton({
	action,
	disabled,
	pending,
	size,
	onRun,
}: {
	action: QuickAction;
	disabled: boolean;
	pending: boolean;
	size: "sm" | "default";
	onRun: (action: QuickAction) => void;
}) {
	const { icon: Icon, label, variant } = ACTIONS[action];
	const onClick = useCallback(
		(event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			onRun(action);
		},
		[action, onRun]
	);
	return (
		<Button disabled={disabled} onClick={onClick} size={size} variant={variant}>
			{pending ? <Loader2 className="animate-spin" /> : <Icon />}
			{label}
		</Button>
	);
}
