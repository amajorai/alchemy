"use client";

import type { SessionClient } from "@alchemy/shared/account-security";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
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
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, LogOut, Monitor, Puzzle, Smartphone } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";

import {
	otherSessionCount,
	type SessionRow,
	sessionRows,
} from "@/lib/account-security";
import { ApiRequestError, api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";

const CLIENT_ICONS: Record<SessionClient, typeof Monitor> = {
	extension: Puzzle,
	native: Smartphone,
	unknown: Globe,
	web: Monitor,
};

function SessionItem({
	row,
	onRevoke,
	pending,
}: {
	row: SessionRow;
	onRevoke: (row: SessionRow) => void;
	pending: boolean;
}) {
	const Icon = CLIENT_ICONS[row.clientKind];
	const revoke = useCallback(() => onRevoke(row), [onRevoke, row]);
	return (
		<li className="flex items-center gap-3 py-3">
			<div className="flex size-8 shrink-0 items-center justify-center rounded-lg border text-muted-foreground">
				<Icon aria-hidden className="size-4" />
			</div>
			<div className="min-w-0 flex-1">
				<p className="flex flex-wrap items-center gap-2 text-sm">
					<span className="truncate">{row.device}</span>
					{row.current ? <Badge variant="secondary">This device</Badge> : null}
				</p>
				<p className="text-muted-foreground text-xs">
					<span className="font-mono">{row.ip}</span>
					{" · "}
					{row.current ? (
						"Active now"
					) : (
						<>
							Last active{" "}
							<time
								dateTime={row.lastActiveAt}
								title={formatDateTime(row.lastActiveAt)}
							>
								{formatAgo(row.lastActiveAt)}
							</time>
						</>
					)}
				</p>
			</div>
			<Button
				aria-label={
					row.current
						? "Sign out of this device"
						: `Revoke session on ${row.device}`
				}
				disabled={pending}
				onClick={revoke}
				size="sm"
				variant="ghost"
			>
				{row.current ? "Sign out" : "Revoke"}
			</Button>
		</li>
	);
}

/**
 * Account → Security → Sessions (v6 L8): every signed-in device with its
 * IP and last activity; revoke one, or sign out everywhere else.
 */
export function SessionsCard() {
	const queryClient = useQueryClient();
	const router = useRouter();
	const [confirmOthers, setConfirmOthers] = useState(false);
	const query = useQuery({
		queryFn: api.account.sessions,
		queryKey: queryKeys.accountSessions,
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status === 404) && count < 2,
	});
	const rows = useMemo(
		() => sessionRows(query.data?.sessions ?? []),
		[query.data]
	);
	const others = otherSessionCount(query.data?.sessions ?? []);

	const revoke = useMutation({
		mutationFn: async (row: SessionRow) => {
			await api.account.revokeSession(row.id);
			return row;
		},
		onError: (error) =>
			toast.error(`Could not revoke the session: ${errorMessage(error)}`),
		onSuccess: async (row) => {
			if (row.current) {
				// The API already ended this session; clear local state too.
				await authClient.signOut().catch(() => undefined);
				router.replace(routes.login());
				return;
			}
			toast.success(`Signed out ${row.device}`);
			await queryClient.invalidateQueries({
				queryKey: queryKeys.accountSessions,
			});
		},
	});
	const revokeOthers = useMutation({
		mutationFn: api.account.revokeOtherSessions,
		onError: (error) =>
			toast.error(`Could not sign out other sessions: ${errorMessage(error)}`),
		onSuccess: async (result) => {
			toast.success(
				result.revoked === 1
					? "Signed out 1 other session"
					: `Signed out ${result.revoked} other sessions`
			);
			await queryClient.invalidateQueries({
				queryKey: queryKeys.accountSessions,
			});
		},
	});

	const onRevoke = useCallback(
		(row: SessionRow) => revoke.mutate(row),
		[revoke]
	);
	const openConfirm = useCallback(() => setConfirmOthers(true), []);
	const onConfirmOthers = useCallback(() => {
		revokeOthers.mutate();
		setConfirmOthers(false);
	}, [revokeOthers]);

	const unavailable =
		query.error instanceof ApiRequestError && query.error.status === 404;

	let body: React.ReactNode;
	if (unavailable) {
		body = (
			<p className="text-muted-foreground text-sm">
				The sessions list needs a newer control plane. Ask your operator to
				update the API.
			</p>
		);
	} else if (query.isPending) {
		body = (
			<div className="grid gap-2">
				<Skeleton className="h-12" />
				<Skeleton className="h-12" />
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load your sessions: {errorMessage(query.error)}
			</p>
		);
	} else {
		body = (
			<ul aria-label="Signed-in sessions" className="divide-y">
				{rows.map((row) => (
					<SessionItem
						key={row.id}
						onRevoke={onRevoke}
						pending={revoke.isPending}
						row={row}
					/>
				))}
			</ul>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Sessions</CardTitle>
				<CardDescription>
					Devices signed in to your account. Revoke any you don't recognize,
					then change your password.
				</CardDescription>
				{others > 0 ? (
					<CardAction>
						<Button
							disabled={revokeOthers.isPending}
							onClick={openConfirm}
							size="sm"
							variant="outline"
						>
							<LogOut /> Sign out other sessions
						</Button>
					</CardAction>
				) : null}
			</CardHeader>
			<CardContent>{body}</CardContent>
			<AlertDialog onOpenChange={setConfirmOthers} open={confirmOthers}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Sign out other sessions?</AlertDialogTitle>
						<AlertDialogDescription>
							{others === 1
								? "1 other device will be signed out."
								: `${others} other devices will be signed out.`}{" "}
							This device stays signed in. API keys are not affected.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={onConfirmOthers}>
							Sign out others
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
