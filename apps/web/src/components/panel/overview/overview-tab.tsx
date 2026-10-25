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
import { ExternalLink, FileCog } from "lucide-react";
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
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<FileCog className="size-4 text-muted-foreground" /> Quick config
				</CardTitle>
				<CardDescription>Jump straight into the editor.</CardDescription>
			</CardHeader>
			<CardContent>
				<ul className="space-y-1">
					{game.configFiles.map((file) => (
						<li key={file.path}>
							<Link
								className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-foreground/[0.05]"
								href={
									filesHref(`${basePath}/files`, {
										edit: file.path,
										path: dirname(file.path),
									}) as Route
								}
							>
								<span className="font-medium">{file.label}</span>
								<code className="truncate text-muted-foreground text-xs">
									{file.path}
								</code>
							</Link>
						</li>
					))}
				</ul>
				{game.docsUrl ? (
					<a
						className="mt-3 inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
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
		<Card>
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
		<div className="space-y-4">
			<CrashBanner />
			{screen}
			<InstallProgressCard />
			{isOwner ? <GettingStartedCard /> : null}
			{showMetrics ? <MetricsSection live={live} /> : null}
			<div className="grid gap-4 lg:grid-cols-3">
				<div className="space-y-4 lg:col-span-2">
					<JobsTimeline />
				</div>
				<div className="space-y-4">
					<ConnectCard />
					<QuickConfigCard />
				</div>
			</div>
		</div>
	);
}
