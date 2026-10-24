"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@alchemy/ui/components/breadcrumb";
import { Button } from "@alchemy/ui/components/button";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw, SearchX, ServerCrash } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from "react";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	ServerSocketContext,
	useServerSocketConnection,
} from "@/lib/panel/use-server-socket";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { TRANSITIONAL_STATUSES } from "@/lib/server-status";
import { EulaBanner } from "./eula-banner";
import { GuardedLink, PanelNavigationProvider } from "./navigation-guard";
import { buildPanelValue, PanelContext } from "./panel-context";
import { PanelHeader } from "./panel-header";
import { PanelNav } from "./panel-nav";
import { ConnectionBanner, DiskBanner } from "./state-screens";
import { TrialBanner } from "./trial-banner";

function pollInterval(
	server: GameServerDto | undefined,
	socketConnected: boolean
): number | false {
	if (!server || server.status === "deleted") {
		return false;
	}
	const busy =
		TRANSITIONAL_STATUSES.has(server.status) ||
		server.status === "pending_payment" ||
		server.status === "unreachable";
	if (socketConnected) {
		// Server frames keep us up to date; poll slowly as a safety net during transitions.
		return busy ? 10_000 : false;
	}
	return busy ? 4000 : 30_000;
}

function fatalStatus(error: unknown): number | null {
	if (
		error instanceof ApiRequestError &&
		[401, 403, 404].includes(error.status)
	) {
		return error.status;
	}
	return null;
}

export function PanelSkeleton() {
	return (
		<div className="space-y-4">
			<div className="space-y-6 pt-2">
				<div className="flex items-center gap-3">
					<Skeleton className="size-14 rounded-lg" />
					<div className="space-y-2">
						<Skeleton className="h-5 w-48" />
						<Skeleton className="h-3 w-72" />
					</div>
				</div>
				<div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
					<Skeleton className="h-20 rounded-xl" />
					<Skeleton className="h-20 rounded-xl" />
					<Skeleton className="h-20 rounded-xl" />
					<Skeleton className="h-20 rounded-xl" />
				</div>
			</div>
			<Skeleton className="h-10 w-full" />
			<Skeleton className="h-80 w-full rounded-xl" />
		</div>
	);
}

function FullPageMessage({
	icon,
	title,
	description,
	action,
}: {
	icon: ReactNode;
	title: string;
	description: string;
	action?: ReactNode;
}) {
	return (
		<div className="flex flex-col items-center gap-3 rounded-xl border px-6 py-16 text-center">
			<div className="flex size-12 items-center justify-center rounded-lg border text-muted-foreground">
				{icon}
			</div>
			<h1 className="font-semibold text-lg tracking-[-0.02em]">{title}</h1>
			<p className="max-w-md text-muted-foreground text-sm">{description}</p>
			{action}
		</div>
	);
}

/** Client shell for /servers/[id]: loads the server, owns the live socket, renders header + tabs. */
export function ServerPanelShell({
	id,
	children,
}: {
	id: string;
	children: ReactNode;
}) {
	const router = useRouter();
	const pathname = usePathname();
	const socketConnectedRef = useRef(false);

	const query = useQuery({
		queryFn: () => api.getServer(id),
		queryKey: queryKeys.server(id),
		refetchInterval: (q) =>
			pollInterval(
				q.state.data as GameServerDto | undefined,
				socketConnectedRef.current
			),
	});
	const server = query.data;
	const fatal = fatalStatus(query.error);
	const socket = useServerSocketConnection(
		id,
		Boolean(server) && fatal === null && server?.status !== "deleted"
	);

	useEffect(() => {
		socketConnectedRef.current = socket.connected;
	}, [socket.connected]);

	useEffect(() => {
		if (fatal === 401) {
			router.replace(routes.login(pathname));
		}
	}, [fatal, pathname, router]);

	const panel = useMemo(
		() => (server ? buildPanelValue(server) : null),
		[server]
	);
	const retry = useCallback(() => query.refetch(), [query]);

	let content: ReactNode;
	if (fatal === 404 || fatal === 403) {
		content = (
			<FullPageMessage
				action={
					<Button
						nativeButton={false}
						render={<Link href={routes.dashboard} />}
						variant="outline"
					>
						Back to dashboard
					</Button>
				}
				description="This server doesn't exist or you don't have access to it."
				icon={<SearchX className="size-5" />}
				title="Server not found"
			/>
		);
	} else if (panel) {
		content = (
			<PanelContext.Provider value={panel}>
				<div className="space-y-4 sm:space-y-6">
					<PanelHeader />
					<ConnectionBanner />
					<TrialBanner />
					<EulaBanner />
					<DiskBanner />
					<PanelNav />
					<div className="min-w-0">{children}</div>
				</div>
			</PanelContext.Provider>
		);
	} else if (query.isError && fatal === null) {
		content = (
			<FullPageMessage
				action={
					<Button onClick={retry} variant="outline">
						<RefreshCw />
						Try again
					</Button>
				}
				description={errorMessage(query.error, "Could not load this server.")}
				icon={<ServerCrash className="size-5" />}
				title="Couldn't load server"
			/>
		);
	} else {
		content = <PanelSkeleton />;
	}

	return (
		<ServerSocketContext.Provider value={socket}>
			<PanelNavigationProvider>
				<div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-6 sm:px-6">
					<Breadcrumb className="font-mono text-xs">
						<BreadcrumbList>
							<BreadcrumbItem>
								<BreadcrumbLink
									render={<GuardedLink href={routes.dashboard} />}
								>
									Dashboard
								</BreadcrumbLink>
							</BreadcrumbItem>
							<BreadcrumbSeparator />
							<BreadcrumbItem>
								<BreadcrumbPage className="max-w-[60vw] truncate">
									{server?.name ?? "Server"}
								</BreadcrumbPage>
							</BreadcrumbItem>
						</BreadcrumbList>
					</Breadcrumb>
					{content}
				</div>
			</PanelNavigationProvider>
		</ServerSocketContext.Provider>
	);
}
