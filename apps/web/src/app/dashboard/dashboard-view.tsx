"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import { getGame } from "@alchemy/shared/games";
import { hasPermission, serverAccess } from "@alchemy/shared/permissions";
import { formatCents, getPlan, LOCATIONS } from "@alchemy/shared/plans";
import { Badge } from "@alchemy/ui/components/badge";
import { Button, buttonVariants } from "@alchemy/ui/components/button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useQuery } from "@tanstack/react-query";
import {
	AlertTriangle,
	CreditCard,
	LayoutGrid,
	List,
	Loader2,
	Plus,
	Search,
	SearchX,
	Server,
	ServerCrash,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/copy-button";
import { GameIcon } from "@/components/game-icon";
import { ServerPowerActions } from "@/components/server-power-actions";
import { ServerStatusBadge } from "@/components/server-status-badge";
import { api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { READY_IN, shortGameNamesSentence } from "@/lib/copy";
import {
	cardFooterText,
	type DashboardFilters,
	type DashboardSummary,
	dashboardQueryString,
	dashboardSummary,
	filterServers,
	parseDashboardFilters,
	STATUS_FILTER_LABELS,
	STATUS_FILTERS,
	type StatusFilter,
	syncFiltersFromUrl,
	wantsPlayerCount,
} from "@/lib/dashboard";
import { errorMessage } from "@/lib/errors";
import { formatMemory, formatRelativeTime } from "@/lib/format";
import { panelKeys } from "@/lib/panel/queries";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import {
	DASHBOARD_IDLE_POLL_MS,
	dashboardPollInterval,
} from "@/lib/server-status";
import { formatFreeHours } from "@/lib/trial";
import { useBillingEnabled, useWakerAvailable } from "@/lib/use-billing";
import { useCompleteCheckout } from "@/lib/use-checkout";

const VIEW_KEY = "alchemy.dashboard.view";

type View = "grid" | "list";

function selectVisibleServers(data: { servers: GameServerDto[] }) {
	return data.servers.filter((server) => server.status !== "deleted");
}

function ServerCollection({
	pending,
	error,
	data,
	visible,
	view,
	onRetry,
	onClearFilters,
}: {
	pending: boolean;
	error: Error | null;
	data: GameServerDto[] | undefined;
	/** `data` after search and status filters. */
	visible: GameServerDto[];
	view: View;
	onRetry: () => void;
	onClearFilters: () => void;
}) {
	if (pending) {
		return (
			<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
				{[0, 1, 2].map((i) => (
					<Skeleton className="h-48 rounded-xl" key={i} />
				))}
			</div>
		);
	}
	if (error || !data) {
		return (
			<Empty className="rounded-xl border">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<ServerCrash />
					</EmptyMedia>
					<EmptyTitle>Couldn't load your servers</EmptyTitle>
					<EmptyDescription>{errorMessage(error)}</EmptyDescription>
				</EmptyHeader>
				<EmptyContent>
					<Button onClick={onRetry} variant="outline">
						Try again
					</Button>
				</EmptyContent>
			</Empty>
		);
	}
	if (data.length === 0) {
		return (
			<Empty className="rounded-xl border border-dashed py-20">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<Server />
					</EmptyMedia>
					<EmptyTitle>No servers yet</EmptyTitle>
					<EmptyDescription>
						Deploy your first {shortGameNamesSentence()} server. It's ready in{" "}
						{READY_IN}.
					</EmptyDescription>
				</EmptyHeader>
				<EmptyContent>
					<Link
						className={buttonVariants({ className: "rounded-full px-4" })}
						href={routes.deploy()}
					>
						<Plus /> Deploy a server
					</Link>
				</EmptyContent>
			</Empty>
		);
	}
	if (visible.length === 0) {
		return (
			<Empty className="rounded-xl border border-dashed py-16">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<SearchX />
					</EmptyMedia>
					<EmptyTitle>No servers match</EmptyTitle>
					<EmptyDescription>
						Try another search or status filter.
					</EmptyDescription>
				</EmptyHeader>
				<EmptyContent>
					<Button onClick={onClearFilters} variant="outline">
						Clear filters
					</Button>
				</EmptyContent>
			</Empty>
		);
	}
	if (view === "list") {
		return (
			<div className="divide-y overflow-hidden rounded-xl border">
				{visible.map((server) => (
					<ServerRow key={server.id} server={server} />
				))}
			</div>
		);
	}
	return (
		<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
			{visible.map((server) => (
				<ServerCard key={server.id} server={server} />
			))}
		</div>
	);
}

export function DashboardView() {
	const { data: session } = authClient.useSession();
	const [view, setView] = useState<View>("grid");

	useEffect(() => {
		try {
			const stored = window.localStorage.getItem(VIEW_KEY);
			if (stored === "grid" || stored === "list") {
				setView(stored);
			}
		} catch {
			// storage unavailable
		}
	}, []);

	const changeView = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			const next = event.currentTarget.value as View;
			setView(next);
			try {
				window.localStorage.setItem(VIEW_KEY, next);
			} catch {
				// storage unavailable
			}
		},
		[]
	);

	const servers = useQuery({
		queryFn: api.listServers,
		queryKey: queryKeys.servers,
		// Adaptive (v3 U10): fast only while a server is changing, never in a hidden tab.
		refetchInterval: (query) =>
			dashboardPollInterval(query.state.data?.servers),
		refetchIntervalInBackground: false,
		select: selectVisibleServers,
	});
	const billingEnabled = useBillingEnabled();
	const { refetch } = servers;
	const retry = useCallback(() => refetch(), [refetch]);
	const searchParams = useSearchParams();
	const [filters, setFilters] = useState<DashboardFilters>(() =>
		parseDashboardFilters(searchParams)
	);
	// Mirror search + status in the URL without a navigation (shareable, reload safe).
	useEffect(() => {
		const next = `${window.location.pathname}${dashboardQueryString(filters)}`;
		if (`${window.location.pathname}${window.location.search}` !== next) {
			window.history.replaceState(window.history.state, "", next);
		}
	}, [filters]);
	// Adopt the URL's filters after a navigation that keeps this view mounted
	// (header link to bare /dashboard, back/forward). Ignore stale router
	// updates from our own replaceState that the address bar has moved past.
	const urlQuery = searchParams.toString();
	useEffect(() => {
		const current = new URLSearchParams(window.location.search).toString();
		if (current !== urlQuery) {
			return;
		}
		const fromUrl = parseDashboardFilters(new URLSearchParams(urlQuery));
		setFilters((prev) => syncFiltersFromUrl(prev, fromUrl));
	}, [urlQuery]);
	const onQuery = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setFilters((prev) => ({ ...prev, q: event.target.value })),
		[]
	);
	const onStatus = useCallback((status: StatusFilter) => {
		setFilters((prev) => ({ ...prev, status }));
	}, []);
	const clearFilters = useCallback(
		() => setFilters({ q: "", status: "all" }),
		[]
	);
	const visible = useMemo(
		() => (servers.data ? filterServers(servers.data, filters) : []),
		[filters, servers.data]
	);
	const hasServers = (servers.data?.length ?? 0) > 0;

	return (
		<div className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6 sm:py-12">
			<div className="flex flex-col justify-between gap-4 border-b pb-8 sm:flex-row sm:items-end">
				<div>
					<h1 className="font-semibold text-3xl tracking-[-0.04em]">Servers</h1>
					<p className="mt-1.5 text-muted-foreground text-sm">
						{session
							? `Welcome back, ${session.user.name.split(" ")[0]}.`
							: null}{" "}
						{servers.data
							? `${servers.data.length} server${servers.data.length === 1 ? "" : "s"}`
							: null}
					</p>
				</div>
				<div className="flex items-center gap-2">
					<fieldset
						className={
							hasServers ? "hidden rounded-md border p-0.5 sm:flex" : "hidden"
						}
					>
						<legend className="sr-only">Layout</legend>
						<Button
							aria-label="Grid view"
							aria-pressed={view === "grid"}
							className="rounded-sm"
							onClick={changeView}
							size="icon-sm"
							value="grid"
							variant={view === "grid" ? "secondary" : "ghost"}
						>
							<LayoutGrid />
						</Button>
						<Button
							aria-label="List view"
							aria-pressed={view === "list"}
							className="rounded-sm"
							onClick={changeView}
							size="icon-sm"
							value="list"
							variant={view === "list" ? "secondary" : "ghost"}
						>
							<List />
						</Button>
					</fieldset>
					{hasServers ? (
						<Link
							className={buttonVariants({ size: "lg" })}
							href={routes.deploy()}
						>
							<Plus /> New server
						</Link>
					) : null}
				</div>
			</div>

			{servers.data && hasServers ? (
				<div className="mt-8 space-y-4">
					<SummaryStrip
						summary={dashboardSummary(servers.data, billingEnabled)}
					/>
					<FilterBar filters={filters} onQuery={onQuery} onStatus={onStatus} />
				</div>
			) : null}

			<div className="mt-6">
				<ServerCollection
					data={servers.data}
					error={servers.error}
					onClearFilters={clearFilters}
					onRetry={retry}
					pending={servers.isPending}
					view={view}
					visible={visible}
				/>
			</div>

			{billingEnabled ? <BillingSection /> : null}
		</div>
	);
}

function SummaryStrip({ summary }: { summary: DashboardSummary }) {
	return (
		<dl className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border bg-border">
			<div className="bg-background px-4 py-3">
				<dt className="label-caps">Running</dt>
				<dd className="mt-1 font-mono text-lg tabular-nums">
					{summary.running}
				</dd>
			</div>
			<div className="bg-background px-4 py-3">
				<dt className="label-caps">Hibernated</dt>
				<dd className="mt-1 font-mono text-lg tabular-nums">
					{summary.hibernated}
				</dd>
			</div>
			<div className="bg-background px-4 py-3">
				<dt className="label-caps">Est. per month</dt>
				<dd className="mt-1 font-mono text-lg tabular-nums">
					{summary.estimatedMonthlyCents === null
						? "Free"
						: formatCents(summary.estimatedMonthlyCents)}
				</dd>
			</div>
		</dl>
	);
}

function StatusChip({
	value,
	active,
	onSelect,
}: {
	value: StatusFilter;
	active: boolean;
	onSelect: (value: StatusFilter) => void;
}) {
	const onClick = useCallback(() => onSelect(value), [onSelect, value]);
	return (
		<Button
			aria-pressed={active}
			className="rounded-full"
			onClick={onClick}
			size="sm"
			variant={active ? "secondary" : "ghost"}
		>
			{STATUS_FILTER_LABELS[value]}
		</Button>
	);
}

function FilterBar({
	filters,
	onQuery,
	onStatus,
}: {
	filters: DashboardFilters;
	onQuery: (event: React.ChangeEvent<HTMLInputElement>) => void;
	onStatus: (status: StatusFilter) => void;
}) {
	return (
		<div className="flex flex-col gap-2 sm:flex-row sm:items-center">
			<div className="relative sm:w-72">
				<Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
				<Input
					aria-label="Search servers"
					className="pl-8"
					maxLength={64}
					onChange={onQuery}
					placeholder="Search servers"
					type="search"
					value={filters.q}
				/>
			</div>
			<fieldset className="flex flex-wrap gap-1">
				<legend className="sr-only">Status</legend>
				{STATUS_FILTERS.map((value) => (
					<StatusChip
						active={filters.status === value}
						key={value}
						onSelect={onStatus}
						value={value}
					/>
				))}
			</fieldset>
		</div>
	);
}

/** Player count (U10): one cheap stats read per running card, refreshed slowly. */
function CardFooterStatus({ server }: { server: GameServerDto }) {
	const wakerAvailable = useWakerAvailable(server.location);
	const wanted = wantsPlayerCount(server);
	const stats = useQuery({
		enabled: wanted,
		queryFn: () => api.stats(server.id),
		queryKey: panelKeys.statsSummary(server.id),
		refetchInterval: DASHBOARD_IDLE_POLL_MS,
		refetchIntervalInBackground: false,
		retry: false,
		staleTime: 30_000,
	});
	const text = cardFooterText(
		server,
		wanted ? (stats.data?.stats?.players ?? null) : null,
		wakerAvailable
	);
	return (
		<span className="text-[11px] text-muted-foreground">
			{text ??
				(server.lastSeenAt
					? `Seen ${formatRelativeTime(server.lastSeenAt)}`
					: `Created ${formatRelativeTime(server.createdAt)}`)}
		</span>
	);
}

function serverMeta(server: GameServerDto) {
	const plan = getPlan(server.planId);
	const location = LOCATIONS[server.location];
	return {
		game: getGame(server.gameId),
		location,
		plan,
		planLabel: plan
			? `${plan.name.split(" ")[0]} · ${formatMemory(plan.memoryMb)}`
			: server.planId,
	};
}

function ConnectAddress({ server }: { server: GameServerDto }) {
	if (!server.connectAddress) {
		return (
			<span className="font-mono text-muted-foreground text-xs">
				{server.status === "pending_payment"
					? "Awaiting payment"
					: "Address pending…"}
			</span>
		);
	}
	return (
		<span className="flex min-w-0 items-center gap-1">
			<code className="truncate font-mono text-xs">
				{server.connectAddress}
			</code>
			<CopyButton label="Copy address" value={server.connectAddress} />
		</span>
	);
}

function ServerCard({ server }: { server: GameServerDto }) {
	const { game, location, planLabel } = serverMeta(server);
	return (
		<article className="group relative flex flex-col rounded-xl border bg-background transition-colors hover:border-foreground/25 hover:bg-foreground/[0.02]">
			<div className="flex items-start justify-between gap-3 p-5">
				<div className="flex min-w-0 items-center gap-3">
					<GameIcon className="size-10" gameId={server.gameId} />
					<div className="min-w-0">
						<h2 className="truncate font-medium text-sm">
							<Link
								className="after:absolute after:inset-0"
								href={routes.server(server.id)}
							>
								{server.name}
							</Link>
						</h2>
						<p className="truncate text-muted-foreground text-xs">
							{game?.name ?? server.gameId}
						</p>
						<CardBadges server={server} />
					</div>
				</div>
				<ServerStatusBadge
					live={false}
					powerState={server.powerState}
					status={server.status}
				/>
			</div>
			<div className="relative z-10 space-y-2 px-5 pb-4 text-sm">
				<ConnectAddress server={server} />
				<p className="truncate font-mono text-[11px] text-muted-foreground">
					{planLabel} · {location ? location.city : server.location}{" "}
					<span className="uppercase">{server.location}</span>
				</p>
				{server.statusMessage &&
				(server.status === "error" ||
					server.status === "unreachable" ||
					server.status === "suspended") ? (
					<p className="flex items-start gap-1.5 text-destructive text-xs">
						<AlertTriangle className="mt-0.5 size-3 shrink-0" />
						{server.statusMessage}
					</p>
				) : null}
			</div>
			<div className="relative z-10 mt-auto flex min-h-12 items-center justify-between gap-2 border-t px-5 py-2.5">
				<CardFooterStatus server={server} />
				<ServerActionsOrLink server={server} />
			</div>
		</article>
	);
}

/**
 * Badges under the game name, on their own wrapping row so they never
 * truncate the game name (v5 fix for the trial card).
 */
function CardBadges({ server }: { server: GameServerDto }) {
	const shared = serverAccess(server).role === "member";
	if (!(shared || server.trial)) {
		return null;
	}
	return (
		<div className="mt-1 flex flex-wrap gap-1">
			<SharedBadge server={server} />
			<TrialBadge server={server} />
		</div>
	);
}

/** Free trial hours left (v4 F10). */
function TrialBadge({ server }: { server: GameServerDto }) {
	if (!server.trial) {
		return null;
	}
	return (
		<Badge
			title={`Free trial: ${formatFreeHours(server.trial.freeHoursRemaining)} of running time left`}
			variant="outline"
		>
			Free · {formatFreeHours(server.trial.freeHoursRemaining)} left
		</Badge>
	);
}

/** "Shared" marker for servers the user is a member of, not the owner (F5). */
function SharedBadge({ server }: { server: GameServerDto }) {
	if (serverAccess(server).role !== "member") {
		return null;
	}
	return (
		<Badge
			className="shrink-0"
			title="Shared with you by the owner"
			variant="secondary"
		>
			Shared
		</Badge>
	);
}

function CompletePaymentButton({ server }: { server: GameServerDto }) {
	const checkout = useCompleteCheckout(server.id);
	const onClick = useCallback(
		(event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			checkout.mutate();
		},
		[checkout]
	);
	return (
		<Button disabled={checkout.isPending} onClick={onClick} size="sm">
			{checkout.isPending ? (
				<Loader2 className="animate-spin" />
			) : (
				<CreditCard />
			)}
			Complete payment
		</Button>
	);
}

function ServerActionsOrLink({ server }: { server: GameServerDto }) {
	if (server.status === "pending_payment") {
		if (!hasPermission(serverAccess(server), "billing")) {
			return null;
		}
		return (
			<div className="flex items-center gap-1.5">
				<Link
					className={buttonVariants({ size: "sm", variant: "ghost" })}
					href={routes.success(server.id)}
				>
					Check status
				</Link>
				<CompletePaymentButton server={server} />
			</div>
		);
	}
	return <ServerPowerActions server={server} />;
}

function ServerRow({ server }: { server: GameServerDto }) {
	const { game, location, planLabel } = serverMeta(server);
	return (
		<div className="relative flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-foreground/[0.03] md:flex-row md:items-center">
			<div className="flex min-w-0 flex-1 items-center gap-3">
				<GameIcon className="size-8" gameId={server.gameId} />
				<div className="min-w-0">
					<span className="flex min-w-0 items-center gap-1.5">
						<Link
							className="truncate font-medium text-sm after:absolute after:inset-0"
							href={routes.server(server.id)}
						>
							{server.name}
						</Link>
						<SharedBadge server={server} />
					</span>
					<p className="truncate font-mono text-[11px] text-muted-foreground">
						{game?.shortName} · {planLabel} · {location?.city}
					</p>
				</div>
			</div>
			<div className="relative z-10 w-full md:w-64">
				<ConnectAddress server={server} />
			</div>
			<div className="relative z-10 flex items-center justify-between gap-3 md:w-72 md:justify-end">
				<ServerStatusBadge
					live={false}
					powerState={server.powerState}
					status={server.status}
				/>
				<ServerActionsOrLink server={server} />
			</div>
		</div>
	);
}

async function fetchCustomerState() {
	const { data, error } = await authClient.customer.state();
	if (error) {
		throw new Error(error.message ?? "Billing unavailable");
	}
	return data;
}

function billingDescription(
	state: "pending" | "error" | "success",
	subscriptionCount: number
): string {
	if (state === "pending") {
		return "Loading billing details…";
	}
	if (state === "error") {
		return "Billing details are unavailable right now.";
	}
	if (subscriptionCount > 0) {
		return `${subscriptionCount} active subscription${subscriptionCount === 1 ? "" : "s"}. Manage payment methods, invoices and cancellations in the Polar portal.`;
	}
	return "No active subscriptions. Payments are processed securely by Polar.";
}

function BillingSection() {
	const customer = useQuery({
		queryFn: fetchCustomerState,
		queryKey: ["billing", "customer-state"],
		retry: false,
		staleTime: 60_000,
	});
	const [opening, setOpening] = useState(false);
	const subscriptions = customer.data?.activeSubscriptions ?? [];

	const openPortal = useCallback(async () => {
		setOpening(true);
		try {
			const { error } = await authClient.customer.portal();
			if (error) {
				toast.error(error.message ?? "Could not open the billing portal");
			}
		} catch (error) {
			toast.error(errorMessage(error, "Could not open the billing portal"));
		} finally {
			setOpening(false);
		}
	}, []);

	return (
		<section aria-labelledby="billing-heading" className="mt-16">
			<h2 className="label-caps" id="billing-heading">
				Billing
			</h2>
			<div className="mt-4 flex flex-col justify-between gap-4 rounded-xl border p-5 sm:flex-row sm:items-center">
				<div className="flex items-start gap-3">
					<div className="flex size-9 shrink-0 items-center justify-center rounded-lg border">
						<CreditCard className="size-4 text-muted-foreground" />
					</div>
					<div>
						<p className="font-medium text-sm">Subscriptions & invoices</p>
						<p className="text-muted-foreground text-xs">
							{billingDescription(customer.status, subscriptions.length)}
						</p>
					</div>
				</div>
				<Button disabled={opening} onClick={openPortal} variant="outline">
					Open billing portal
				</Button>
			</div>
		</section>
	);
}
