"use client";

import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Progress } from "@alchemy/ui/components/progress";
import { ExternalLink } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";

import { dirname, filesHref } from "@/lib/panel/paths";
import { useServerSocket } from "@/lib/panel/use-server-socket";

import { CrashBanner } from "../crash-banner";
import { usePanel } from "../panel-context";
import { stateScreenFor } from "../state-screens";
import { ConnectCard } from "./connect-card";
import { GettingStartedCard } from "./getting-started-card";
import { JobsTimeline } from "./jobs-timeline";
import { MetricsSection } from "./metrics-section";

function QuickConfigCard() {
	const { game, basePath } = usePanel();
	return (
		<Card variant="plain">
			<CardHeader>
				<CardTitle>Quick config</CardTitle>
			</CardHeader>
			<CardContent>
				<ul className="-mx-2">
					{game.configFiles.map((file) => (
						<li key={file.path}>
							<Link
								className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-foreground/[0.04]"
								href={
									filesHref(`${basePath}/files`, {
										edit: file.path,
										path: dirname(file.path),
									}) as Route
								}
							>
								<span>{file.label}</span>
								<code className="truncate font-mono text-muted-foreground text-xs">
									{file.path}
								</code>
							</Link>
						</li>
					))}
				</ul>
				{game.docsUrl ? (
					<a
						className="mt-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"
						href={game.docsUrl}
						rel="noopener noreferrer"
						target="_blank"
					>
						Game server docs <ExternalLink className="size-3" />
					</a>
				) : null}
			</CardContent>
		</Card>
	);
}

function InstallProgressCard() {
	const { install } = useServerSocket();
	if (!install) {
		return null;
	}
	const percent = Math.round(install.progress * 100);
	return (
		<Card variant="plain">
			<CardHeader>
				<CardTitle>Installing game files</CardTitle>
				<CardDescription>{install.message}</CardDescription>
				<CardAction className="text-sm tabular-nums">{percent}%</CardAction>
			</CardHeader>
			<CardContent>
				<Progress value={percent} />
			</CardContent>
		</Card>
	);
}

const NO_HISTORY_STATUSES = new Set([
	"pending_payment",
	"queued",
	"provisioning",
	"deleting",
	"deleted",
]);

export function OverviewTab() {
	const { server, can, isOwner } = usePanel();
	const screen = stateScreenFor(server);
	const live = server.status === "active" && server.agentConnected;
	const showMetrics =
		can("console.read") && !NO_HISTORY_STATUSES.has(server.status);
	return (
		<div className="space-y-10">
			<CrashBanner />
			{screen}
			<InstallProgressCard />
			{isOwner ? <GettingStartedCard /> : null}
			<ConnectCard />
			{showMetrics ? <MetricsSection live={live} /> : null}
			<div className="grid gap-10 lg:grid-cols-3">
				<div className="lg:col-span-2">
					<JobsTimeline />
				</div>
				<QuickConfigCard />
			</div>
		</div>
	);
}
