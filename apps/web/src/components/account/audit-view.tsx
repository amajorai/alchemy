"use client";

import type {
	AccountAuditEntryDto,
	AccountAuditResponse,
} from "@alchemy/shared/account-security";
import { Button, buttonVariants } from "@alchemy/ui/components/button";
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@alchemy/ui/components/table";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Download, History, Loader2 } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";

import { activityIcon } from "@/components/activity/activity-meta";
import {
	AUDIT_PAGE_SIZE,
	auditActorLabel,
	auditDeviceLabel,
	auditScopeLabel,
} from "@/lib/account-security";
import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import { queryKeys } from "@/lib/query-keys";

const ALL_SERVERS = "all";

function AuditRow({ entry }: { entry: AccountAuditEntryDto }) {
	const Icon = activityIcon(entry);
	const device = auditDeviceLabel(entry);
	return (
		<TableRow>
			<TableCell className="whitespace-nowrap align-top">
				{/* The exact time is visible text, not a hover-only title, so
				    keyboard, touch and screen-reader users can read it too. */}
				<time className="flex flex-col" dateTime={entry.createdAt}>
					<span>{formatAgo(entry.createdAt)}</span>
					<span className="text-muted-foreground text-xs">
						{formatDateTime(entry.createdAt)}
					</span>
				</time>
			</TableCell>
			<TableCell className="min-w-56 whitespace-normal align-top">
				<div className="flex gap-2">
					<Icon
						aria-hidden
						className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
					/>
					<div className="min-w-0">
						<p className="break-words">{entry.message}</p>
						<code className="font-mono text-muted-foreground text-xs">
							{entry.type}
						</code>
					</div>
				</div>
			</TableCell>
			<TableCell className="align-top">{auditScopeLabel(entry)}</TableCell>
			<TableCell className="align-top">
				<span title={entry.actor?.email ?? undefined}>
					{auditActorLabel(entry)}
				</span>
			</TableCell>
			<TableCell className="align-top font-mono text-xs">
				{entry.ip ?? <span className="text-muted-foreground">—</span>}
			</TableCell>
			<TableCell className="align-top text-xs">
				{device ? (
					<span title={entry.userAgent ?? undefined}>
						{device}
						{entry.userAgent ? (
							<span className="sr-only">, {entry.userAgent}</span>
						) : null}
					</span>
				) : (
					<span className="text-muted-foreground">—</span>
				)}
			</TableCell>
		</TableRow>
	);
}

/**
 * Account → Audit log (v6 L8): the caller's own actions, everything on
 * servers they own and account security events, newest first, with a
 * server filter, paging and a CSV download.
 */
export function AuditView() {
	const filterId = useId();
	const [serverId, setServerId] = useState<string | null>(null);
	const servers = useQuery({
		queryFn: api.listServers,
		queryKey: queryKeys.servers,
		select: (data) => data.servers,
	});
	const query = useInfiniteQuery({
		getNextPageParam: (page: AccountAuditResponse) =>
			page.nextCursor ?? undefined,
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			api.account.audit({
				before: pageParam,
				limit: AUDIT_PAGE_SIZE,
				serverId: serverId ?? undefined,
			}),
		queryKey: queryKeys.accountAudit(serverId),
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status === 404) && count < 2,
	});
	const entries = useMemo(
		() => query.data?.pages.flatMap((page) => page.entries) ?? [],
		[query.data]
	);
	const onServer = useCallback((value: string | null) => {
		setServerId(!value || value === ALL_SERVERS ? null : value);
	}, []);
	const onMore = useCallback(() => query.fetchNextPage(), [query]);

	const serverLabel = serverId
		? (servers.data?.find((server) => server.id === serverId)?.name ?? "Server")
		: "All activity";
	const csvUrl = api.account.auditCsvUrl({ serverId: serverId ?? undefined });
	const unavailable =
		query.error instanceof ApiRequestError && query.error.status === 404;

	let body: React.ReactNode;
	if (unavailable) {
		body = (
			<p className="text-muted-foreground text-sm">
				The audit log needs a newer control plane. Ask your operator to update
				the API.
			</p>
		);
	} else if (query.isPending) {
		body = (
			<div className="grid gap-2">
				{["a", "b", "c", "d"].map((key) => (
					<Skeleton className="h-10" key={key} />
				))}
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load the audit log: {errorMessage(query.error)}
			</p>
		);
	} else if (entries.length === 0) {
		body = (
			<Empty>
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<History />
					</EmptyMedia>
					<EmptyTitle>No activity yet</EmptyTitle>
					<EmptyDescription>
						Sign-ins, security changes and actions on your servers show up here.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	} else {
		body = (
			<div className="grid gap-4">
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>When</TableHead>
							<TableHead>Event</TableHead>
							<TableHead>Where</TableHead>
							<TableHead>Who</TableHead>
							<TableHead>IP address</TableHead>
							<TableHead>Device</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{entries.map((entry) => (
							<AuditRow entry={entry} key={entry.id} />
						))}
					</TableBody>
				</Table>
				{query.hasNextPage ? (
					<div className="flex justify-center">
						<Button
							disabled={query.isFetchingNextPage}
							onClick={onMore}
							variant="outline"
						>
							{query.isFetchingNextPage ? (
								<Loader2 className="animate-spin" />
							) : null}
							Load older entries
						</Button>
					</div>
				) : null}
			</div>
		);
	}

	return (
		<Card>
			{/* Below sm the filter and CSV link wrap under the description
			    instead of squeezing it into a narrow first column. */}
			<CardHeader className="max-sm:grid-cols-1!">
				<CardTitle>Audit log</CardTitle>
				<CardDescription>
					Your actions, everything that happened on servers you own and security
					events on your account. IP addresses are kept for 90 days.
				</CardDescription>
				<CardAction className="flex flex-wrap items-center gap-2 max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:mt-2 max-sm:justify-self-start">
					<label className="sr-only" htmlFor={filterId}>
						Filter by server
					</label>
					<Select onValueChange={onServer} value={serverId ?? ALL_SERVERS}>
						<SelectTrigger className="w-44" id={filterId} size="sm">
							<SelectValue>{serverLabel}</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={ALL_SERVERS}>All activity</SelectItem>
							{(servers.data ?? []).map((server) => (
								<SelectItem key={server.id} value={server.id}>
									{server.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{unavailable ? null : (
						<a
							className={buttonVariants({ size: "sm", variant: "outline" })}
							download
							href={csvUrl}
						>
							<Download /> Download CSV
						</a>
					)}
				</CardAction>
			</CardHeader>
			<CardContent>{body}</CardContent>
		</Card>
	);
}
