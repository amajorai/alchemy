"use client";

import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Progress } from "@alchemy/ui/components/progress";
import { ExternalLink, FileCog, Gamepad2, Users } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";

import { CopyButton } from "@/components/copy-button";
import {
	formatBytes,
	formatDuration,
	formatPercent,
	formatRate,
} from "@/lib/panel/format";
import { connectInstructions } from "@/lib/panel/game-helpers";
import { dirname, filesHref } from "@/lib/panel/paths";
import { useServerSocket } from "@/lib/panel/use-server-socket";

import { AreaChart } from "../charts";
import { usePanel } from "../panel-context";
import { stateScreenFor } from "../state-screens";
import { JobsTimeline } from "./jobs-timeline";

function ChartCard({
	title,
	value,
	sub,
	children,
}: {
	title: string;
	value: string;
	sub?: string;
	children: React.ReactNode;
}) {
	return (
		<Card size="sm">
			<CardHeader>
				<CardDescription>{title}</CardDescription>
				<CardTitle className="font-semibold text-2xl tabular-nums tracking-[-0.03em]">
					{value}
				</CardTitle>
				{sub ? (
					<CardAction className="text-muted-foreground text-xs">
						{sub}
					</CardAction>
				) : null}
			</CardHeader>
			<CardContent>{children}</CardContent>
		</Card>
	);
}

function ResourceCharts() {
	const { plan } = usePanel();
	const { stats, statsHistory } = useServerSocket();
	const cpuMax = Math.max(1, plan.vcpu) * 100;
	const last = statsHistory.at(-1);
	return (
		<div className="grid gap-4 md:grid-cols-3">
			<ChartCard
				sub={`${plan.vcpu} vCPU`}
				title="CPU"
				value={stats ? formatPercent(stats.cpuPercent) : "—"}
			>
				<AreaChart
					className="text-foreground"
					label="CPU usage over the last minutes"
					max={cpuMax}
					values={statsHistory.map((p) => p.cpuPercent)}
				/>
			</ChartCard>
			<ChartCard
				sub={stats ? `of ${formatBytes(stats.memoryLimitBytes)}` : undefined}
				title="Memory"
				value={stats ? formatBytes(stats.memoryBytes) : "—"}
			>
				<AreaChart
					className="text-muted-foreground"
					label="Memory usage over the last minutes"
					max={100}
					values={statsHistory.map((p) => p.memoryPercent)}
				/>
			</ChartCard>
			<ChartCard
				sub={last ? `↑ ${formatRate(last.netTxRate)}` : undefined}
				title="Network"
				value={last ? `↓ ${formatRate(last.netRxRate)}` : "—"}
			>
				<AreaChart
					className="text-foreground/70"
					label="Network receive (solid) and transmit (dashed) rate"
					secondary={statsHistory.map((p) => p.netTxRate)}
					values={statsHistory.map((p) => p.netRxRate)}
				/>
			</ChartCard>
		</div>
	);
}

function PlayersCard() {
	const { stats, statsHistory } = useServerSocket();
	const players = stats?.players ?? null;
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Users className="size-4 text-muted-foreground" /> Players
				</CardTitle>
				<CardDescription>
					{stats
						? `Uptime ${formatDuration(stats.uptimeSeconds)}`
						: "Not running"}
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				{players ? (
					<>
						<div className="flex items-baseline gap-1">
							<span className="font-semibold text-3xl tabular-nums">
								{players.online}
							</span>
							<span className="text-muted-foreground text-sm">
								/ {players.max} online
							</span>
						</div>
						<AreaChart
							className="text-foreground"
							height={32}
							label="Players online over the last minutes"
							max={Math.max(1, players.max)}
							values={statsHistory.map((p) => p.players ?? 0)}
						/>
					</>
				) : (
					<p className="text-muted-foreground text-sm">
						Player counts appear once the game answers its status query.
					</p>
				)}
				<p className="text-muted-foreground text-xs">
					Auto-hibernate uses this count to scale idle servers to zero.
				</p>
			</CardContent>
		</Card>
	);
}

function ConnectCard() {
	const { server, game } = usePanel();
	const info = connectInstructions(server);
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Gamepad2 className="size-4 text-muted-foreground" /> How to connect
				</CardTitle>
				<CardDescription>{game.name}</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				{info.copyValue ? (
					<div className="flex items-center gap-1 rounded-lg border px-2.5 py-1.5">
						<code className="min-w-0 flex-1 truncate font-mono text-sm">
							{info.copyValue}
						</code>
						<CopyButton label="Copy" value={info.copyValue} />
					</div>
				) : null}
				<ol className="list-decimal space-y-1 pl-4 text-muted-foreground text-sm">
					{info.steps.map((step) => (
						<li key={step}>{step}</li>
					))}
				</ol>
				{info.joinUrl ? (
					<Button
						nativeButton={false}
						render={<a href={info.joinUrl} />}
						size="sm"
						variant="outline"
					>
						<ExternalLink /> Join via Steam
					</Button>
				) : null}
			</CardContent>
		</Card>
	);
}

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

export function OverviewTab() {
	const { server } = usePanel();
	const screen = stateScreenFor(server);
	const live = server.status === "active" && server.agentConnected;
	const charts = live ? <ResourceCharts /> : null;
	const players = live ? <PlayersCard /> : null;
	return (
		<div className="space-y-4">
			{screen}
			<InstallProgressCard />
			{charts}
			<div className="grid gap-4 lg:grid-cols-3">
				<div className="space-y-4 lg:col-span-2">
					<JobsTimeline />
				</div>
				<div className="space-y-4">
					<ConnectCard />
					{players}
					<QuickConfigCard />
				</div>
			</div>
		</div>
	);
}
