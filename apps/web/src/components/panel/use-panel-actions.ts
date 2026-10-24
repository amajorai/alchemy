"use client";

import type { GameServerDto, PowerAction } from "@alchemy/shared/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { READY_IN } from "@/lib/copy";
import { errorMessage } from "@/lib/errors";
import {
	POWER_DONE_LABELS,
	POWER_PROGRESS_LABELS,
} from "@/lib/panel/live-state";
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

	// One toast per action (v3 U4): loading while the request runs, then a
	// toast.promise that settles when the socket reports the target state.
	const power = useMutation<void, Error, PowerAction, string | number>({
		mutationFn: (action) => socket.sendPower(action),
		onError: (error, action, toastId) =>
			toast.error(`${POWER_LABELS[action]} failed: ${errorMessage(error)}`, {
				id: toastId,
			}),
		onMutate: (action) => toast.loading(POWER_PROGRESS_LABELS[action]),
		onSuccess: (_data, action, toastId) => {
			if (!socket.connected) {
				toast.success(`${POWER_LABELS[action]} signal sent`, { id: toastId });
				return;
			}
			const settled = socket.waitForPower(action).then((result) => {
				if (result === "failed") {
					throw new Error("the game crashed. Check the console for details");
				}
				return result;
			});
			toast.promise(settled, {
				error: (error: unknown) =>
					`${POWER_LABELS[action]} failed: ${errorMessage(error)}`,
				id: toastId,
				loading: POWER_PROGRESS_LABELS[action],
				success: (result) =>
					result === "timeout"
						? `${POWER_LABELS[action]} is taking longer than usual. Check the console.`
						: POWER_DONE_LABELS[action],
			});
		},
	});

	const wake = useMutation({
		mutationFn: () => api.wake(server.id),
		onError: (error) => toast.error(`Wake failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			setServer(next);
			toast.success(`Waking up. Ready in ${READY_IN}.`);
		},
	});

	const hibernate = useMutation({
		mutationFn: () => api.hibernate(server.id),
		onError: (error) => toast.error(`Hibernate failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			setServer(next);
			toast.success("Hibernating. The world is saved first.");
		},
	});

	const redeploy = useMutation({
		mutationFn: () => api.redeploy(server.id),
		onError: (error) => toast.error(`Redeploy failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			setServer(next);
			toast.success("Redeploy queued. Your server is being rebuilt.");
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
