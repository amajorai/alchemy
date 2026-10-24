"use client";

import { Button } from "@alchemy/ui/components/button";
import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useCallback } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { trialUpgradeCheckoutUrl } from "@/lib/panel/plan-change";
import { COMPLETE_STATIC_IP_CHECKOUT } from "@/lib/static-ip";

/**
 * v5 B2 (subscription billing): opens the pending Static IP add-on
 * checkout. `PATCH { staticIp: true }` answers 402 `checkout_required`
 * with the Polar URL in `details.checkoutUrl`; we redirect there.
 */
export function StaticIpCheckoutButton({
	serverId,
	className,
	disabled = false,
}: {
	serverId: string;
	className?: string;
	disabled?: boolean;
}) {
	const mutation = useMutation({
		mutationFn: () => api.updateServer(serverId, { staticIp: true }),
		onError: (error) => {
			const checkoutUrl = trialUpgradeCheckoutUrl(error);
			if (checkoutUrl) {
				toast.message("Redirecting to checkout…");
				window.location.assign(checkoutUrl);
				return;
			}
			toast.error(`Could not open the checkout: ${errorMessage(error)}`);
		},
		onSuccess: () => {
			toast.success(
				"Static IP added. The server is moving to its new address."
			);
		},
	});
	const start = useCallback(() => mutation.mutate(), [mutation]);
	return (
		<Button
			className={className}
			disabled={disabled || mutation.isPending}
			onClick={start}
		>
			{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
			{COMPLETE_STATIC_IP_CHECKOUT}
		</Button>
	);
}
