"use client";

import type { UpdateServerInput } from "@alchemy/shared/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { queryKeys } from "@/lib/query-keys";

import { usePanel } from "../panel-context";

/** `PATCH /api/servers/:id` with cache updates and toasts (Settings cards). */
export function useServerUpdate(successMessage: string) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (input: UpdateServerInput) =>
			api.updateServer(server.id, input),
		onError: (error) => toast.error(`Could not save: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.setQueryData(queryKeys.server(server.id), next);
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			toast.success(successMessage);
		},
	});
}
