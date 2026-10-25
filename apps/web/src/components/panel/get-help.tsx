"use client";

import { Button } from "@alchemy/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import {
	BookOpen,
	ClipboardCopy,
	LifeBuoy,
	Mail,
	MessageCircle,
} from "lucide-react";
import Link from "next/link";
import { useCallback } from "react";
import { toast } from "sonner";

import { routes } from "@/lib/routes";
import {
	diagnosticsBlock,
	supportChannels,
	supportMailto,
} from "@/lib/support";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "./panel-context";

/** The "Get help" entries (v5 H8): copy diagnostics, then a support channel. */
export function GetHelpMenuItems() {
	const { server } = usePanel();
	const channels = supportChannels(useFeatures());
	const copy = useCallback(async () => {
		try {
			await navigator.clipboard.writeText(
				diagnosticsBlock(server, { userAgent: navigator.userAgent })
			);
			toast.success(
				"Diagnostics copied. Paste them into your support request."
			);
		} catch {
			toast.error("Could not copy. Open the support page instead.");
		}
	}, [server]);
	const email = useCallback(() => {
		if (channels.email) {
			window.location.href = supportMailto(
				channels.email,
				`Help with server ${server.slug}`,
				`Describe the problem here.\n\n${diagnosticsBlock(server, {
					userAgent: navigator.userAgent,
				})}`
			);
		}
	}, [channels.email, server]);
	return (
		<DropdownMenuGroup>
			<DropdownMenuItem onClick={copy}>
				<ClipboardCopy /> Copy diagnostics
			</DropdownMenuItem>
			{channels.email ? (
				<DropdownMenuItem onClick={email}>
					<Mail /> Email support
				</DropdownMenuItem>
			) : null}
			{channels.discordUrl ? (
				<DropdownMenuItem
					render={
						<a
							href={channels.discordUrl}
							rel="noopener noreferrer"
							target="_blank"
						/>
					}
				>
					<MessageCircle /> Discord
				</DropdownMenuItem>
			) : null}
			{channels.troubleshootingUrl ? (
				<DropdownMenuItem
					render={
						<a
							href={channels.troubleshootingUrl}
							rel="noopener noreferrer"
							target="_blank"
						/>
					}
				>
					<BookOpen /> Troubleshooting guide
				</DropdownMenuItem>
			) : null}
			<DropdownMenuItem render={<Link href={routes.support} />}>
				<LifeBuoy /> Support page
			</DropdownMenuItem>
		</DropdownMenuGroup>
	);
}

/** Standalone "Get help" menu, for states without the power actions menu. */
export function GetHelp() {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>
				<LifeBuoy /> Get help
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-60">
				<GetHelpMenuItems />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
