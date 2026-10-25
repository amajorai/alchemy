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
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useQuery } from "@tanstack/react-query";
import { History, RefreshCw } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { activityIcon, actorVia } from "@/components/activity/activity-meta";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import {
	type ActivityEntry,
	fetchActivity,
	panelKeys,
} from "@/lib/panel/queries";

import { useServerSocket } from "@/lib/panel/use-server-socket";

import { usePanel } from "../panel-context";
import { CrashesCard } from "./crashes-card";

function dayLabel(iso: string): string {
	const date = new Date(iso);
	const today = new Date();
	const yesterday = new Date();
	yesterday.setDate(today.getDate() - 1);
	if (date.toDateString() === today.toDateString()) {
		return "Today";
	}
	if (date.toDateString() === yesterday.toDateString()) {
		return "Yesterday";
	}
	return date.toLocaleDateString("en", {
		day: "numeric",
		month: "long",
		weekday: "long",
		year: "numeric",
	});
}

function ActivityItem({ entry }: { entry: ActivityEntry }) {
	const Icon = activityIcon(entry);
	return (
		<li className="flex gap-3 py-2.5">
			<div className="flex size-7 shrink-0 items-center justify-center rounded-lg border text-muted-foreground">
				<Icon className="size-3.5" />
			</div>
			<div className="min-w-0 flex-1">
				<p className="break-words text-sm">{entry.message}</p>
				<p className="text-muted-foreground text-xs">
					<time
						dateTime={entry.createdAt}
						title={formatDateTime(entry.createdAt)}
					>
						{formatAgo(entry.createdAt)}
					</time>
					{entry.actor ? (
						<>
							{" · "}
							<span title={entry.actor.email ?? undefined}>
								{entry.actor.name}
							</span>
						</>
					) : null}
					{actorVia(entry) ? <> · {actorVia(entry)}</> : null}
					{" · "}
					<code className="font-mono">{entry.type}</code>
					{entry.ip ? (
						<>
							{" · "}
							<span className="font-mono" title={entry.userAgent ?? undefined}>
								{entry.ip}
							</span>
						</>
					) : null}
				</p>
			</div>
		</li>
	);
}

const ACTIVITY_POLL_MS = 30_000;

export function ActivityTab() {
	const { server } = usePanel();
	const [filter, setFilter] = useState("");
	const { connected } = useServerSocket();
	const query = useQuery({
		queryFn: () => fetchActivity(server.id),
		queryKey: panelKeys.activity(server.id),
		// Socket frames (status, backups, schedules, disk) invalidate this list,
		// so it only polls while the socket is down (v4 U10).
		refetchInterval: connected ? false : ACTIVITY_POLL_MS,
		refetchIntervalInBackground: false,
	});
	const onFilter = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setFilter(event.target.value),
		[]
	);
	const onRefresh = useCallback(() => query.refetch(), [query]);

	const groups = useMemo(() => {
		const needle = filter.trim().toLowerCase();
		const entries = (query.data ?? []).filter(
			(e) =>
				!needle ||
				e.message.toLowerCase().includes(needle) ||
				e.type.toLowerCase().includes(needle)
		);
		const byDay = new Map<string, ActivityEntry[]>();
		for (const entry of entries) {
			const label = dayLabel(entry.createdAt);
			const list = byDay.get(label) ?? [];
			list.push(entry);
			byDay.set(label, list);
		}
		return [...byDay.entries()];
	}, [filter, query.data]);

	let body: React.ReactNode;
	if (query.isPending) {
		body = (
			<div className="space-y-3">
				{["a", "b", "c", "d"].map((k) => (
					<Skeleton className="h-10" key={k} />
				))}
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load activity: {errorMessage(query.error)}
			</p>
		);
	} else if (query.data === null) {
		body = (
			<Empty>
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<History />
					</EmptyMedia>
					<EmptyTitle>Activity log unavailable</EmptyTitle>
					<EmptyDescription>
						This API server doesn't expose an activity feed yet.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	} else if (groups.length === 0) {
		body = (
			<Empty>
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<History />
					</EmptyMedia>
					<EmptyTitle>
						{filter ? "No matching events" : "No activity yet"}
					</EmptyTitle>
					<EmptyDescription>
						Power actions, file changes, backups and billing events show up
						here.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	} else {
		body = (
			<div className="space-y-4">
				{groups.map(([label, entries]) => (
					<section key={label}>
						<h3 className="sticky top-0 bg-background py-1 font-medium text-muted-foreground text-xs">
							{label}
						</h3>
						<ul className="divide-y">
							{entries.map((entry) => (
								<ActivityItem entry={entry} key={entry.id} />
							))}
						</ul>
					</section>
				))}
			</div>
		);
	}

	return (
		<div className="space-y-4">
			<CrashesCard />
			<Card>
				<CardHeader>
					<CardTitle>Activity</CardTitle>
					<CardDescription>
						Audit log of everything that happened to this server.
					</CardDescription>
					<CardAction className="flex items-center gap-1">
						<Input
							aria-label="Filter activity"
							className="hidden h-8 w-48 sm:block"
							onChange={onFilter}
							placeholder="Filter"
							value={filter}
						/>
						<Button
							aria-label="Refresh"
							disabled={query.isFetching}
							onClick={onRefresh}
							size="icon-sm"
							variant="ghost"
						>
							<RefreshCw
								className={query.isFetching ? "animate-spin" : undefined}
							/>
						</Button>
					</CardAction>
				</CardHeader>
				<CardContent>{body}</CardContent>
			</Card>
		</div>
	);
}
