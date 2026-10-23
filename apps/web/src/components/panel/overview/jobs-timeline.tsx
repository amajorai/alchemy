"use client";

import type { ProvisionJobStatus } from "@alchemy/shared/api";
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
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { cn } from "@alchemy/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import {
	CheckCircle2,
	ChevronRight,
	CircleDashed,
	Loader2,
	Lock,
	XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime, formatDuration } from "@/lib/panel/format";
import {
	ACTION_LABELS,
	ERROR_CLASS_LABELS,
	inlineJobLog,
	type JobListItem,
	jobStartsOpen,
	needsJobDetail,
	sortJobs,
	timelineCollapsedByDefault,
} from "@/lib/panel/jobs";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";

const VISIBLE_JOBS = 5;
const ACTIVE_POLL_MS = 15_000;

function StatusIcon({ status }: { status: ProvisionJobStatus }) {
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

function jobDuration(job: JobListItem): string | null {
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

function RestrictedLog() {
	return (
		<p className="flex items-center gap-1.5 text-muted-foreground text-xs">
			<Lock className="size-3.5" />
			Log available to admins (members with the Settings permission).
		</p>
	);
}

function isAccessDenied(error: unknown): boolean {
	return (
		error instanceof ApiRequestError &&
		(error.status === 403 || error.status === 404)
	);
}

/** Full log of an expanded v3 job, fetched on demand (v3 H7/H8). */
function JobDetailLog({ job }: { job: JobListItem }) {
	const { server } = usePanel();
	const detail = useQuery({
		queryFn: () => api.jobDetail(server.id, job.id),
		queryKey: panelKeys.jobDetail(server.id, job.id),
		// Live frames append to the cached log; no polling needed.
		staleTime: Number.POSITIVE_INFINITY,
	});
	if (detail.isError) {
		if (isAccessDenied(detail.error)) {
			return <RestrictedLog />;
		}
		return (
			<p className="text-muted-foreground text-xs">
				Couldn't load the log: {errorMessage(detail.error)}
			</p>
		);
	}
	if (detail.isPending) {
		const tail = inlineJobLog(job);
		return tail ? (
			<JobLog log={tail} />
		) : (
			<Skeleton className="h-24 rounded-lg" />
		);
	}
	return (
		<>
			{detail.data.error ? (
				<p className="text-red-500 text-xs">{detail.data.error}</p>
			) : null}
			<JobLog log={detail.data.log} />
		</>
	);
}

function JobBody({ job }: { job: JobListItem }) {
	const { can } = usePanel();
	const classLabel =
		job.status === "failed" && job.errorClass
			? ERROR_CLASS_LABELS[job.errorClass]
			: null;
	let log: React.ReactNode;
	if (!needsJobDetail(job)) {
		// Pre-v3 API: the list already carries the full log.
		log = <JobLog log={job.log ?? ""} />;
	} else if (can("settings")) {
		log = <JobDetailLog job={job} />;
	} else {
		log = <RestrictedLog />;
	}
	return (
		<div className="space-y-2 pb-3 pl-8">
			{classLabel ? (
				<p className="text-muted-foreground text-xs">{classLabel}</p>
			) : null}
			{job.error ? <p className="text-red-500 text-xs">{job.error}</p> : null}
			{log}
		</div>
	);
}

function JobRow({
	job,
	defaultOpen,
}: {
	job: JobListItem;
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
				className="flex w-full items-center gap-3 rounded-md px-1 py-2.5 text-left outline-none hover:bg-foreground/[0.03] focus-visible:ring-2 focus-visible:ring-ring"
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
			{open ? <JobBody job={job} /> : null}
		</li>
	);
}

function CollapsedSummary({ job }: { job: JobListItem }) {
	return (
		<p className="flex items-center gap-2 text-muted-foreground text-sm">
			<StatusIcon status={job.status} />
			<span>
				{ACTION_LABELS[job.action]} succeeded{" "}
				<time
					dateTime={job.finishedAt ?? job.createdAt}
					title={formatDateTime(job.finishedAt ?? job.createdAt)}
				>
					{formatAgo(job.finishedAt ?? job.createdAt)}
				</time>
			</span>
		</p>
	);
}

/** Deploy / hibernate / wake history with on-demand logs and a live tail. */
export function JobsTimeline() {
	const { server } = usePanel();
	const query = useQuery({
		queryFn: () => api.jobs(server.id),
		queryKey: panelKeys.jobs(server.id),
		refetchInterval: (q) =>
			q.state.data?.jobs.some(
				(j) => j.status === "running" || j.status === "queued"
			)
				? ACTIVE_POLL_MS
				: false,
		refetchIntervalInBackground: false,
	});
	const [showAll, setShowAll] = useState(false);
	/** null: follow the default (collapsed while the latest job succeeded). */
	const [expanded, setExpanded] = useState<boolean | null>(null);
	const toggleAll = useCallback(() => setShowAll((v) => !v), []);
	const sorted = sortJobs(query.data?.jobs ?? []);
	const [latest] = sorted;
	const collapsible = timelineCollapsedByDefault(sorted);
	const collapsed = collapsible && expanded !== true;
	const toggleExpanded = useCallback(
		() => setExpanded(collapsed ? true : null),
		[collapsed]
	);
	const visible = showAll ? sorted : sorted.slice(0, VISIBLE_JOBS);

	let body: React.ReactNode = null;
	if (query.isPending) {
		body = (
			<div className="space-y-2">
				<Skeleton className="h-10" />
				<Skeleton className="h-10" />
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load deployments: {errorMessage(query.error)}
			</p>
		);
	} else if (sorted.length === 0) {
		body = <p className="text-muted-foreground text-sm">No deployments yet.</p>;
	} else if (collapsed && latest) {
		body = <CollapsedSummary job={latest} />;
	} else {
		body = (
			<>
				<ul>
					{visible.map((job) => (
						<JobRow
							defaultOpen={jobStartsOpen(job, latest?.id)}
							job={job}
							key={job.id}
						/>
					))}
				</ul>
				{sorted.length > VISIBLE_JOBS ? (
					<Button
						className="mt-2"
						onClick={toggleAll}
						size="xs"
						variant="ghost"
					>
						{showAll ? "Show fewer" : `Show all ${sorted.length} jobs`}
					</Button>
				) : null}
			</>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Deployments</CardTitle>
				<CardDescription>
					Deploys, hibernation and wake-ups of this server's VM.
				</CardDescription>
				{collapsible ? (
					<CardAction>
						<Button
							aria-expanded={!collapsed}
							onClick={toggleExpanded}
							size="xs"
							variant="ghost"
						>
							{collapsed ? "Show history" : "Hide history"}
						</Button>
					</CardAction>
				) : null}
			</CardHeader>
			<CardContent>{body}</CardContent>
		</Card>
	);
}
