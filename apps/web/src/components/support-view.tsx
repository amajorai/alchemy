"use client";

import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import {
	Activity,
	BookOpen,
	ExternalLink,
	Mail,
	MessageCircle,
} from "lucide-react";
import Link from "next/link";

import { routes } from "@/lib/routes";
import { hasContactChannel, supportChannels } from "@/lib/support";
import { useFeatures } from "@/lib/use-billing";

/** Symptom-first fixes (v5 H8); the docs troubleshooting guide goes deeper. */
const TROUBLESHOOTING = [
	{
		fix: "Copy the address from the Connect card again: without the Static IP add-on the IP address can change every time the server wakes. Make sure the game is running (not just the machine) and that you use the right port.",
		symptom: "Players can't connect",
	},
	{
		fix: "Counter-Strike 2 needs a Steam Game Server Login Token for internet play; without one the server is LAN-only. Add it under Settings → Startup variables.",
		symptom: "CS2 server can't be joined over the internet",
	},
	{
		fix: "Open the Console tab and read the last lines before the crash. Recently added mods or plugins are the usual cause; remove them in the Files tab and start again.",
		symptom: "The game keeps crashing",
	},
	{
		fix: "The first boot downloads the game, which can take up to half an hour for CS2. If the progress stops for a long time, use Retry deployment on the server page.",
		symptom: "Stuck installing or provisioning",
	},
	{
		fix: "Minecraft servers need the Minecraft EULA accepted before they start. Accept it in the banner on the server page.",
		symptom: "Minecraft server won't start",
	},
	{
		fix: "Redeploy the server from Settings to update its agent; your files are kept.",
		symptom: "“Agent outdated” message",
	},
	{
		fix: "Open Manage billing in the dashboard to update your card or download invoices. Unpaid servers are suspended, not deleted, and come back after payment.",
		symptom: "Payment failed or server suspended",
	},
] as const;

export function SupportView() {
	const channels = supportChannels(useFeatures());
	return (
		<div className="mx-auto w-full max-w-4xl px-4 py-12 sm:px-6 sm:py-16">
			<h1 className="font-semibold text-3xl tracking-[-0.04em]">Support</h1>
			<p className="mt-2 max-w-2xl text-muted-foreground">
				On a server page, use <strong className="font-medium">Get help</strong>{" "}
				to copy a diagnostics block and include it in your message. It contains
				identifiers only, never passwords or tokens.
			</p>

			<div className="mt-8 grid gap-3 sm:grid-cols-2">
				{channels.email ? (
					<a
						className={cn(
							buttonVariants({ variant: "outline" }),
							"h-auto justify-start p-4"
						)}
						href={`mailto:${channels.email}`}
					>
						<Mail /> Email {channels.email}
					</a>
				) : null}
				{channels.discordUrl ? (
					<a
						className={cn(
							buttonVariants({ variant: "outline" }),
							"h-auto justify-start p-4"
						)}
						href={channels.discordUrl}
						rel="noopener noreferrer"
						target="_blank"
					>
						<MessageCircle /> Community Discord
						<ExternalLink aria-hidden className="ml-auto size-3.5" />
					</a>
				) : null}
				{channels.statusPageUrl ? (
					<a
						className={cn(
							buttonVariants({ variant: "outline" }),
							"h-auto justify-start p-4"
						)}
						href={channels.statusPageUrl}
						rel="noopener noreferrer"
						target="_blank"
					>
						<Activity /> Platform status
						<ExternalLink aria-hidden className="ml-auto size-3.5" />
					</a>
				) : null}
				{channels.troubleshootingUrl ? (
					<a
						className={cn(
							buttonVariants({ variant: "outline" }),
							"h-auto justify-start p-4"
						)}
						href={channels.troubleshootingUrl}
						rel="noopener noreferrer"
						target="_blank"
					>
						<BookOpen /> Troubleshooting guide
						<ExternalLink aria-hidden className="ml-auto size-3.5" />
					</a>
				) : null}
			</div>
			{hasContactChannel(channels) ? null : (
				<p className="mt-4 text-muted-foreground text-sm">
					Contact details for this deployment are listed in the{" "}
					<Link
						className="underline underline-offset-2"
						href={routes.legal("terms")}
					>
						Terms of Service
					</Link>
					.
				</p>
			)}

			<h2 className="mt-14 font-semibold text-xl tracking-[-0.03em]">
				Common problems
			</h2>
			<dl className="mt-4 divide-y rounded-xl border">
				{TROUBLESHOOTING.map((item) => (
					<div
						className="grid gap-1 p-4 sm:grid-cols-[14rem_1fr] sm:gap-6"
						key={item.symptom}
					>
						<dt className="font-medium text-sm">{item.symptom}</dt>
						<dd className="text-muted-foreground text-sm leading-relaxed">
							{item.fix}
						</dd>
					</div>
				))}
			</dl>
		</div>
	);
}
