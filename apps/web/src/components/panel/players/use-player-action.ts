"use client";

import type { PlayerActionInput } from "@alchemy/shared/players";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { PLAYER_ACTION_LABELS } from "@/lib/panel/players";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";

/** Shared mutation for every player action (sent as console commands server-side). */
export function usePlayerAction() {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (input: PlayerActionInput) =>
			api.players.action(server.id, input),
		onError: (error, input) =>
			toast.error(
				`${PLAYER_ACTION_LABELS[input.action]} failed: ${errorMessage(error)}`
			),
		onSuccess: (result, input) => {
			toast.success(
				`${PLAYER_ACTION_LABELS[input.action]}: ${input.name ?? input.steamId ?? input.userId ?? ""}`.trim(),
				{ description: result.commands.join(" · ") }
			);
			queryClient.invalidateQueries({
				queryKey: panelKeys.playerLists(server.id),
			});
			queryClient.invalidateQueries({ queryKey: panelKeys.players(server.id) });
		},
	});
}
