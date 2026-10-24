"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { queryKeys } from "@/lib/query-keys";

/**
 * Reopen (or recreate) the Polar checkout of a `pending_payment` server and
 * send the browser there (F7c).
 */
export function useCompleteCheckout(serverId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => api.checkout(serverId),
		onError: (error) =>
			toast.error(`Could not open checkout: ${errorMessage(error)}`),
		onSuccess: ({ checkoutUrl, server }) => {
			queryClient.setQueryData(queryKeys.server(serverId), server);
			window.location.assign(checkoutUrl);
		},
	});
}
