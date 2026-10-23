"use client";

import type { ProvisionAction, ProvisionJobDto } from "@alchemy/shared/api";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { cn } from "@alchemy/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import {
	CheckCircle2,
	ChevronRight,
	CircleDashed,
	Loader2,
	XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime, formatDuration } from "@/lib/panel/format";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";

const ACTION_LABELS: Record<ProvisionAction, string> = {
	deploy: "Deploy VM",
	destroy: "Destroy infrastructure",
	hibernate: "Hibernate (scale to zero)",
	redeploy: "Redeploy",
	wake: "Wake from hibernation",
};

function StatusIcon({ status }: { status: ProvisionJobDto["status"] }) {
	switch (status) {
		case "succeeded":
			return <CheckCircle2 className="size-4 text-emerald-500" />;
		case "failed":
			return <XCircle className="size-4 text-red-500" />;
		case "running":
			return <Loader2 className="size-4 animate-spin text-amber-500" />;
		case "canceled":
			return <XCircle className="size-4 text-muted-foreground" />;
		default:
			return <CircleDashed className="size-4 text-muted-foreground" />;
	}
}

function jobDuration(job: ProvisionJobDto): string | null {
	if (!job.startedAt) {
		return null;
	}
	const end = job.finishedAt ? new Date(job.finishedAt).getTime() : Date.now();
	return formatDuration((end - new Date(job.startedAt).getTime()) / 1000);
}

function JobLog({ log }: { log: string }) {
	const ref = useRef<HTMLPreElement>(null);
	const stickRef = useRef(true);
	const onScroll = useCallback(() => {
		const el = ref.current;
		if (el) {
			stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
		}
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll whenever the log grows.
	useEffect(() => {
		const el = ref.current;
		if (el && stickRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [log]);
	return (
		<pre
			className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg border bg-black p-3 font-mono text-[11px] text-neutral-300 leading-relaxed"
			onScroll={onScroll}
			ref={ref}
		>
			{log.trim() ? log : "No output yet."}
		</pre>
	);
}

function JobRow({
	job,
	defaultOpen,
}: {
	job: ProvisionJobDto;
	defaultOpen: boolean;
}) {
	const [open, setOpen] = useState(defaultOpen);
	const toggle = useCallback(() => setOpen((v) => !v), []);
	useEffect(() => {
		if (defaultOpen) {
			setOpen(true);
		}
	}, [defaultOpen]);
	const duration = jobDuration(job);
	return (
		<li className="border-b last:border-b-0">
			<button
				aria-expanded={open}
				className="flex w-full items-center gap-3 px-1 py-2.5 text-left hover:bg-foreground/[0.03]"
				onClick={toggle}
				type="button"
			>
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 text-muted-foreground transition-transform",
						open && "rotate-90"
					)}
				/>
				<StatusIcon status={job.status} />
				<div className="min-w-0 flex-1">
					<div className="truncate font-medium text-sm">
						{ACTION_LABELS[job.action]}
					</div>
					<div className="text-muted-foreground text-xs">
						<time
							dateTime={job.createdAt}
							title={formatDateTime(job.createdAt)}
						>
							{formatAgo(job.createdAt)}
						</time>
						{duration ? ` · ${duration}` : null}
						{job.attempts > 1 ? ` · attempt ${job.attempts}` : null}
					</div>
				</div>
				<Badge
					className="capitalize"
					variant={job.status === "failed" ? "destructive" : "outline"}
				>
					{job.status}
				</Badge>
			</button>
			{open ? (
				<div className="space-y-2 pb-3 pl-8">
					{job.error ? (
						<p className="text-red-500 text-xs">{job.error}</p>
					) : null}
					<JobLog log={job.log} />
				</div>
			) : null}
		</li>
	);
}

/** Provisioning / hibernate / wake job history with live log streaming. */
export function JobsTimeline() {
	const { server } = usePanel();
	const query = useQuery({
		queryFn: () => api.jobs(server.id),
		queryKey: panelKeys.jobs(server.id),
		refetchInterval: (q) =>
			q.state.data?.jobs.some(
				(j) => j.status === "running" || j.status === "queued"
			)
				? 15_000
				: false,
	});
	const [showAll, setShowAll] = useState(false);
	const toggleAll = useCallback(() => setShowAll((v) => !v), []);
	const jobs = query.data?.jobs ?? [];
	const sorted = [...jobs].sort(
		(a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
	);
	const visible = showAll ? sorted : sorted.slice(0, 5);

	return (
		<Card>
			<CardHeader>
				<CardTitle>Infrastructure jobs</CardTitle>
				<CardDescription>
					Alchemy deploys on Hetzner Cloud: VM, volume, firewall and agent.
				</CardDescription>
			</CardHeader>
			<CardContent>
				{query.isPending ? (
					<div className="space-y-2">
						<Skeleton className="h-10" />
						<Skeleton className="h-10" />
					</div>
				) : null}
				{query.isError ? (
					<p className="text-muted-foreground text-sm">
						Couldn't load jobs: {errorMessage(query.error)}
					</p>
				) : null}
				{query.isSuccess && sorted.length === 0 ? (
					<p className="text-muted-foreground text-sm">No jobs yet.</p>
				) : null}
				{visible.length > 0 ? (
					<ul>
						{visible.map((job) => (
							<JobRow
								defaultOpen={
									job.status === "running" ||
									(job.status === "failed" && job.id === sorted[0]?.id)
								}
								job={job}
								key={job.id}
							/>
						))}
					</ul>
				) : null}
				{sorted.length > 5 ? (
					<Button
						className="mt-2"
						onClick={toggleAll}
						size="xs"
						variant="ghost"
					>
						{showAll ? "Show fewer" : `Show all ${sorted.length} jobs`}
					</Button>
				) : null}
			</CardContent>
		</Card>
	);
}
