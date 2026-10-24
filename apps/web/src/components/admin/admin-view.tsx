"use client";

import type {
	FleetAgentDto,
	FleetResponse,
	FleetRolloutDto,
} from "@alchemy/shared/fleet";
import { getGame } from "@alchemy/shared/games";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Progress } from "@alchemy/ui/components/progress";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@alchemy/ui/components/table";
import { cn } from "@alchemy/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Loader2,
	Pause,
	Play,
	RefreshCw,
	Rocket,
	Search,
	ShieldAlert,
	X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import {
	filterAgents,
	haltedReasonText,
	rolloutActions,
	rolloutProgress,
	shortBuildId,
} from "@/lib/admin";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatRelativeTime } from "@/lib/format";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { useAccount } from "@/lib/use-billing";

import { RedeployDialog } from "./redeploy-dialog";

const FLEET_POLL_MS = 30_000;

function Stat({
	label,
	value,
	tone = "default",
}: {
	label: string;
	value: string | number;
	tone?: "default" | "warning";
}) {
	return (
		<div className="min-w-0 bg-background px-4 py-3">
			<span className="label-caps block">{label}</span>
			<span
				className={cn(
					"mt-1 block font-mono text-lg tabular-nums",
					tone === "warning" && "text-amber-500"
				)}
			>
				{value}
			</span>
		</div>
	);
}

function SummaryStrip({ fleet }: { fleet: FleetResponse }) {
	const { summary, provisioner } = fleet;
	const backoff =
		provisioner.hetznerBackoffUntil &&
		Date.parse(provisioner.hetznerBackoffUntil) > Date.now()
			? formatRelativeTime(provisioner.hetznerBackoffUntil)
			: null;
	return (
		<div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-3 lg:grid-cols-6">
			<Stat label="Servers" value={summary.total} />
			<Stat label="Connected" value={summary.connected} />
			<Stat
				label="Outdated"
				tone={summary.outdated > 0 ? "warning" : "default"}
				value={summary.outdated}
			/>
			<Stat
				label="Egress missing"
				tone={summary.egressMissing > 0 ? "warning" : "default"}
				value={summary.egressMissing}
			/>
			<Stat
				label="Jobs running"
				value={`${provisioner.running} / ${provisioner.concurrency}`}
			/>
			<Stat
				label="Provider backoff"
				tone={backoff ? "warning" : "default"}
				value={backoff ? `until ${backoff}` : "none"}
			/>
		</div>
	);
}

function AgentRow({
	agent,
	currentBuildId,
}: {
	agent: FleetAgentDto;
	currentBuildId: string;
}) {
	const game = getGame(agent.gameId);
	const egress = agent.agent?.egress ?? null;
	return (
		<TableRow>
			<TableCell className="max-w-0">
				<Link
					className="block truncate font-medium hover:underline"
					href={routes.server(agent.serverId)}
				>
					{agent.name}
				</Link>
				<span className="block truncate font-mono text-muted-foreground text-xs">
					{agent.slug} · {agent.ownerEmail ?? "no owner"}
				</span>
			</TableCell>
			<TableCell className="hidden text-xs md:table-cell">
				{game?.shortName ?? agent.gameId} ·{" "}
				<span className="uppercase">{agent.location}</span>
				<div className="text-muted-foreground">{agent.status}</div>
			</TableCell>
			<TableCell>
				<div className="flex flex-wrap items-center gap-1.5">
					<code
						className="font-mono text-xs"
						title={agent.agent?.buildId ?? undefined}
					>
						{shortBuildId(agent.agent?.buildId)}
					</code>
					{agent.outdated ? (
						<Badge title={`Current: ${currentBuildId}`} variant="secondary">
							Outdated
						</Badge>
					) : null}
				</div>
				<div className="text-muted-foreground text-xs">
					{agent.agent ? `v${agent.agent.version}` : "never connected"}
				</div>
			</TableCell>
			<TableCell className="hidden sm:table-cell">
				{egress === "missing" ? (
					<Badge
						title="The container egress rules are missing on this VM"
						variant="destructive"
					>
						<ShieldAlert /> Missing
					</Badge>
				) : (
					<span className="text-muted-foreground text-xs">
						{egress ?? "unknown"}
					</span>
				)}
			</TableCell>
			<TableCell className="text-right text-xs">
				<span className="inline-flex items-center gap-1.5">
					<span
						aria-hidden
						className={cn(
							"size-1.5 rounded-full",
							agent.agentConnected ? "bg-emerald-500" : "bg-muted-foreground/40"
						)}
					/>
					{agent.agentConnected
						? "Connected"
						: `Seen ${formatRelativeTime(agent.lastSeenAt)}`}
				</span>
			</TableCell>
		</TableRow>
	);
}

function FleetTable({ fleet }: { fleet: FleetResponse }) {
	const searchId = useId();
	const outdatedId = useId();
	const egressId = useId();
	const [q, setQ] = useState("");
	const [outdatedOnly, setOutdatedOnly] = useState(false);
	const [egressMissing, setEgressMissing] = useState(false);
	const agents = useMemo(
		() => filterAgents(fleet.agents, { egressMissing, outdatedOnly, q }),
		[egressMissing, fleet.agents, outdatedOnly, q]
	);
	const onQ = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setQ(event.target.value),
		[]
	);
	return (
		<Card>
			<CardHeader>
				<CardTitle>Agents</CardTitle>
				<CardDescription>
					Current build{" "}
					<code className="font-mono">
						{shortBuildId(fleet.currentBuildId)}
					</code>{" "}
					· {agents.length} of {fleet.agents.length} shown
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-3">
				<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
					<div className="relative flex-1">
						<Label className="sr-only" htmlFor={searchId}>
							Search servers
						</Label>
						<Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
						<Input
							className="pl-8"
							id={searchId}
							onChange={onQ}
							placeholder="Name, slug, owner or id"
							type="search"
							value={q}
						/>
					</div>
					<div className="flex items-center gap-2">
						<Checkbox
							checked={outdatedOnly}
							id={outdatedId}
							onCheckedChange={setOutdatedOnly}
						/>
						<Label className="font-normal" htmlFor={outdatedId}>
							Outdated only
						</Label>
					</div>
					<div className="flex items-center gap-2">
						<Checkbox
							checked={egressMissing}
							id={egressId}
							onCheckedChange={setEgressMissing}
						/>
						<Label className="font-normal" htmlFor={egressId}>
							Egress missing
						</Label>
					</div>
				</div>
				{agents.length === 0 ? (
					<p className="py-6 text-center text-muted-foreground text-sm">
						No servers match.
					</p>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Server</TableHead>
								<TableHead className="hidden md:table-cell">Game</TableHead>
								<TableHead>Build</TableHead>
								<TableHead className="hidden sm:table-cell">Egress</TableHead>
								<TableHead className="text-right">Agent</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{agents.map((agent) => (
								<AgentRow
									agent={agent}
									currentBuildId={fleet.currentBuildId}
									key={agent.serverId}
								/>
							))}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}

function RolloutRow({ rollout }: { rollout: FleetRolloutDto }) {
	const queryClient = useQueryClient();
	const progress = rolloutProgress(rollout);
	const actions = rolloutActions(rollout.status);
	const act = useMutation({
		mutationFn: (kind: "halt" | "resume" | "cancel") => {
			if (kind === "halt") {
				return api.admin.haltRollout(rollout.id);
			}
			return kind === "resume"
				? api.admin.resumeRollout(rollout.id)
				: api.admin.cancelRollout(rollout.id);
		},
		onError: (error) => toast.error(errorMessage(error)),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.adminFleet }),
	});
	const halt = useCallback(() => act.mutate("halt"), [act]);
	const resume = useCallback(() => act.mutate("resume"), [act]);
	const cancel = useCallback(() => act.mutate("cancel"), [act]);
	const halted = haltedReasonText(rollout.haltedReason);
	return (
		<li className="grid gap-2 py-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2 text-sm">
					<Badge variant={rollout.status === "running" ? "default" : "outline"}>
						{rollout.status}
					</Badge>
					<span>
						{progress.done} / {progress.total} servers
						{progress.failed > 0 ? ` · ${progress.failed} failed` : ""}
					</span>
					<span className="text-muted-foreground text-xs">
						to {shortBuildId(rollout.targetBuildId)} · by {rollout.createdBy} ·{" "}
						{formatRelativeTime(rollout.createdAt)}
					</span>
				</div>
				<div className="flex gap-1">
					{actions.halt ? (
						<Button
							disabled={act.isPending}
							onClick={halt}
							size="xs"
							variant="outline"
						>
							<Pause /> Halt
						</Button>
					) : null}
					{actions.resume ? (
						<Button
							disabled={act.isPending}
							onClick={resume}
							size="xs"
							variant="outline"
						>
							<Play /> Resume
						</Button>
					) : null}
					{actions.cancel ? (
						<Button
							disabled={act.isPending}
							onClick={cancel}
							size="xs"
							variant="ghost"
						>
							<X /> Cancel
						</Button>
					) : null}
				</div>
			</div>
			<Progress aria-label="Rollout progress" value={progress.percent} />
			<ol className="flex flex-wrap gap-1">
				{rollout.batches.map((batch) => (
					<li
						className={cn(
							"rounded border px-1.5 py-0.5 font-mono text-[10px]",
							batch.status === "failed" && "border-red-500/50 text-red-500",
							batch.status === "running" && "border-foreground"
						)}
						key={batch.index}
						title={`${batch.succeeded} ok, ${batch.failed} failed of ${batch.servers}`}
					>
						#{batch.index} {batch.status}
					</li>
				))}
			</ol>
			{halted ? <p className="text-amber-500 text-xs">{halted}</p> : null}
		</li>
	);
}

function RolloutsCard({ rollouts }: { rollouts: FleetRolloutDto[] }) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Rollouts</CardTitle>
				<CardDescription>Staged redeploys, newest first.</CardDescription>
			</CardHeader>
			<CardContent>
				{rollouts.length === 0 ? (
					<p className="text-muted-foreground text-sm">No rollouts yet.</p>
				) : (
					<ul className="divide-y">
						{rollouts.map((rollout) => (
							<RolloutRow key={rollout.id} rollout={rollout} />
						))}
					</ul>
				)}
			</CardContent>
		</Card>
	);
}

function NotAnOperator() {
	return (
		<div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
			<Empty className="rounded-xl border py-16">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<ShieldAlert />
					</EmptyMedia>
					<EmptyTitle>Page not found</EmptyTitle>
					<EmptyDescription>
						This page doesn't exist or you don't have access to it.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		</div>
	);
}

/** Operator fleet view (v4 F4): agents, builds, egress, staged redeploys. */
export function AdminView() {
	const account = useAccount();
	const isAdmin = account.data?.isAdmin === true;
	const [redeploying, setRedeploying] = useState(false);
	const fleet = useQuery({
		enabled: isAdmin,
		queryFn: () => api.admin.fleet(),
		queryKey: queryKeys.adminFleet,
		refetchInterval: FLEET_POLL_MS,
		refetchIntervalInBackground: false,
	});
	const openRedeploy = useCallback(() => setRedeploying(true), []);
	const refresh = useCallback(() => fleet.refetch(), [fleet]);

	if (account.isPending) {
		return (
			<div className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6">
				<Skeleton className="h-64 rounded-xl" />
			</div>
		);
	}
	if (!isAdmin) {
		return <NotAnOperator />;
	}
	return (
		<div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-10 sm:px-6">
			<div className="flex flex-col justify-between gap-4 border-b pb-6 sm:flex-row sm:items-end">
				<div>
					<h1 className="font-semibold text-3xl tracking-[-0.04em]">Fleet</h1>
					<p className="mt-1.5 text-muted-foreground text-sm">
						Agent builds, egress rules and staged redeploys.
					</p>
				</div>
				<div className="flex gap-2">
					<Button
						aria-label="Refresh"
						disabled={fleet.isFetching}
						onClick={refresh}
						size="icon"
						variant="outline"
					>
						{fleet.isFetching ? (
							<Loader2 className="animate-spin" />
						) : (
							<RefreshCw />
						)}
					</Button>
					<Button onClick={openRedeploy}>
						<Rocket /> Redeploy fleet
					</Button>
				</div>
			</div>
			{fleet.isPending ? <Skeleton className="h-64 rounded-xl" /> : null}
			{fleet.isError ? (
				<Card>
					<CardHeader>
						<CardTitle>Couldn't load the fleet</CardTitle>
						<CardDescription>{errorMessage(fleet.error)}</CardDescription>
						<CardAction>
							<Button onClick={refresh} variant="outline">
								Try again
							</Button>
						</CardAction>
					</CardHeader>
				</Card>
			) : null}
			{fleet.data ? (
				<>
					<SummaryStrip fleet={fleet.data} />
					<RolloutsCard rollouts={fleet.data.rollouts} />
					<FleetTable fleet={fleet.data} />
				</>
			) : null}
			<RedeployDialog onOpenChange={setRedeploying} open={redeploying} />
		</div>
	);
}
