"use client";

import type { GameServerDto, PowerAction } from "@alchemy/shared/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useServerSocket } from "@/lib/panel/use-server-socket";
import { queryKeys } from "@/lib/query-keys";

const POWER_LABELS: Record<PowerAction, string> = {
	kill: "Kill",
	restart: "Restart",
	start: "Start",
	stop: "Stop",
};

/** Power / wake / hibernate / redeploy mutations shared by the header and state screens. */
export function usePanelActions(server: GameServerDto) {
	const queryClient = useQueryClient();
	const socket = useServerSocket();

	const setServer = (next: GameServerDto) => {
		queryClient.setQueryData(queryKeys.server(server.id), next);
		queryClient.invalidateQueries({ exact: true, queryKey: queryKeys.servers });
	};

	const power = useMutation({
		mutationFn: (action: PowerAction) => socket.sendPower(action),
		onError: (error, action) =>
			toast.error(`${POWER_LABELS[action]} failed: ${errorMessage(error)}`),
		onSuccess: (_data, action) =>
			toast.success(`${POWER_LABELS[action]} signal sent`),
	});

	const wake = useMutation({
		mutationFn: () => api.wake(server.id),
		onError: (error) => toast.error(`Wake failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			setServer(next);
			toast.success("Waking up — your VM is being recreated from its volume");
		},
	});

	const hibernate = useMutation({
		mutationFn: () => api.hibernate(server.id),
		onError: (error) => toast.error(`Hibernate failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			setServer(next);
			toast.success("Hibernating — the world is saved to your volume");
		},
	});

	const redeploy = useMutation({
		mutationFn: () => api.redeploy(server.id),
		onError: (error) => toast.error(`Redeploy failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			setServer(next);
			toast.success("Redeploy queued — your VM is being recreated");
		},
	});

	return {
		busy:
			power.isPending ||
			wake.isPending ||
			hibernate.isPending ||
			redeploy.isPending,
		hibernate,
		pendingPower: power.isPending ? power.variables : undefined,
		power,
		redeploy,
		wake,
	};
}
