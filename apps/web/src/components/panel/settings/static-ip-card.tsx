"use client";

import { hasStaticIp } from "@alchemy/shared/api";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardAction,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, MapPin } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { PriceTag } from "@/components/price-tag";
import { StaticIpCheckoutButton } from "@/components/static-ip-checkout-button";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { trialUpgradeCheckoutUrl } from "@/lib/panel/plan-change";
import { queryKeys } from "@/lib/query-keys";
import {
	STATIC_IP_DESCRIPTION,
	STATIC_IP_PENDING_NOTE,
	STATIC_IP_TITLE,
	staticIpBillingNote,
	staticIpCheckoutPending,
	staticIpPriceLabel,
	WITHOUT_STATIC_IP_NOTE,
} from "@/lib/static-ip";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "../panel-context";

/** Confirmation text for turning the add-on on or off. */
function confirmText(enable: boolean, billingNote: string): string {
	if (enable) {
		return `A static IP is created and your server moves to it with a short network redeploy, so the address changes once, then stays the same across hibernation. ${billingNote}`;
	}
	return "The static IP is released and the server gets a new address now. After that the address may change each time it wakes, and auto-wake on connect is turned off.";
}

/**
 * Settings → Static IP (v5 B2): the add-on that keeps the address across
 * hibernation and enables wake-on-connect. Needs `settings` and `billing`;
 * not offered for free trials (upgrade first) or by older APIs.
 */
export function StaticIpCard() {
	const { server, can } = usePanel();
	const features = useFeatures();
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const enabled = hasStaticIp(server);
	const mutation = useMutation({
		mutationFn: (staticIp: boolean) =>
			api.updateServer(server.id, { staticIp }),
		onError: (error) => {
			const checkoutUrl = trialUpgradeCheckoutUrl(error);
			if (checkoutUrl) {
				toast.message("Redirecting to checkout…");
				window.location.assign(checkoutUrl);
				return;
			}
			toast.error(`Could not change the static IP: ${errorMessage(error)}`);
		},
		onSuccess: (next, staticIp) => {
			queryClient.setQueryData(queryKeys.server(server.id), next);
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			toast.success(
				staticIp
					? "Static IP added. The server is moving to its new address."
					: "Static IP removed. The server is moving to a new address."
			);
		},
	});
	const openConfirm = useCallback(() => setConfirming(true), []);
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!mutation.isPending) {
				setConfirming(open);
			}
		},
		[mutation.isPending]
	);
	const confirm = useCallback(() => {
		mutation.mutate(!enabled);
		setConfirming(false);
	}, [enabled, mutation]);
	const offered =
		server.staticIp !== undefined &&
		!server.trial &&
		features.staticIpAddon === true &&
		can("settings") &&
		can("billing");
	if (!offered) {
		return null;
	}
	const { mode } = server.billing;
	const billingNote = staticIpBillingNote(mode);
	const pending = !enabled && staticIpCheckoutPending(server);
	let badgeLabel = "Off";
	if (enabled) {
		badgeLabel = "On";
	} else if (pending) {
		badgeLabel = "Checkout pending";
	}
	let description = STATIC_IP_DESCRIPTION;
	if (pending) {
		description = `${STATIC_IP_DESCRIPTION} ${STATIC_IP_PENDING_NOTE}`;
	} else if (!enabled) {
		description = `${STATIC_IP_DESCRIPTION} ${WITHOUT_STATIC_IP_NOTE}`;
	}
	return (
		<Card className="scroll-mt-32" id="static-ip">
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<MapPin className="size-4 text-muted-foreground" /> {STATIC_IP_TITLE}
				</CardTitle>
				<CardDescription>{description}</CardDescription>
				<CardAction>
					<Badge variant={enabled ? "secondary" : "outline"}>
						{badgeLabel}
					</Badge>
				</CardAction>
			</CardHeader>
			<CardFooter className="flex-wrap justify-between gap-3">
				<PriceTag free={mode === "free"}>
					<span className="font-mono text-xs">
						{staticIpPriceLabel(mode)}{" "}
						<span className="text-muted-foreground">{billingNote}</span>
					</span>
				</PriceTag>
				{pending ? (
					<StaticIpCheckoutButton
						disabled={server.status === "deleting"}
						serverId={server.id}
					/>
				) : (
					<Button
						disabled={mutation.isPending || server.status === "deleting"}
						onClick={openConfirm}
						variant={enabled ? "outline" : "default"}
					>
						{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
						{enabled ? "Remove static IP" : "Add static IP"}
					</Button>
				)}
			</CardFooter>
			<AlertDialog onOpenChange={onOpenChange} open={confirming}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{enabled ? "Remove the static IP?" : "Add a static IP?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{confirmText(!enabled, billingNote)}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={confirm}
							variant={enabled ? "destructive" : "default"}
						>
							{enabled ? "Remove static IP" : "Add static IP"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
