"use client";

import { type GameServerDto, hasStaticIp } from "@alchemy/shared/api";
import {
	PERMISSION_LABELS,
	type Permission,
} from "@alchemy/shared/permissions";
import { formatCents, PLANS } from "@alchemy/shared/plans";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import {
	Activity,
	AlertTriangle,
	CloudOff,
	CreditCard,
	HardDrive,
	LifeBuoy,
	Loader2,
	Lock,
	Moon,
	RefreshCw,
	ServerCrash,
	Sunrise,
	Trash2,
	WifiOff,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { type ReactNode, useCallback } from "react";
import { StatusLink } from "@/components/status/status-link";
import { READY_IN } from "@/lib/copy";
import { formatRelativeTime } from "@/lib/format";
import { diskBannerView } from "@/lib/panel/live-state";
import { useServerSocket } from "@/lib/panel/use-server-socket";
import { routes } from "@/lib/routes";
import { PROVISION_STEPS, provisionStepIndex } from "@/lib/server-status";
import { trialHoursUsedUp } from "@/lib/trial";
import { useBillingEnabled, useWakerAvailable } from "@/lib/use-billing";
import { useCompleteCheckout } from "@/lib/use-checkout";

import { agentAvailable, usePanel } from "./panel-context";
import { usePanelActions } from "./use-panel-actions";

/** v5 H8: from a failure screen to the support page (channels + troubleshooting). */
function HelpLink() {
	return (
		<Button
			nativeButton={false}
			render={<Link href={routes.support} />}
			variant="ghost"
		>
			<LifeBuoy /> Get help
		</Button>
	);
}

/** v6 M16: is it us? The platform status page from failure and offline screens. */
function PlatformStatusLink() {
	return (
		<Button nativeButton={false} render={<StatusLink />} variant="ghost">
			<Activity /> Platform status
		</Button>
	);
}

function ScreenFrame({
	icon,
	title,
	children,
	actions,
	tone = "default",
}: {
	icon: ReactNode;
	title: string;
	children: ReactNode;
	actions?: ReactNode;
	tone?: "default" | "danger" | "info";
}) {
	return (
		<section className="flex flex-col items-center gap-4 rounded-xl border px-6 py-12 text-center">
			<div
				className={cn(
					"flex size-14 items-center justify-center rounded-full border",
					tone === "danger" && "border-red-500/40 text-red-500",
					tone === "info" && "text-foreground",
					tone === "default" && "text-muted-foreground"
				)}
			>
				{icon}
			</div>
			<div className="max-w-lg space-y-2">
				<h2 className="font-semibold text-lg tracking-[-0.02em]">{title}</h2>
				<div className="text-muted-foreground text-sm leading-relaxed">
					{children}
				</div>
			</div>
			{actions ? (
				<div className="flex flex-wrap items-center justify-center gap-2">
					{actions}
				</div>
			) : null}
		</section>
	);
}

export function HibernatedScreen() {
	const { server, plan, can } = usePanel();
	const billingEnabled = useBillingEnabled();
	const wakerAvailable = useWakerAvailable(server.location);
	const exhausted = trialHoursUsedUp(server);
	const autoWake =
		wakerAvailable && (server.autoWake?.enabled ?? false) && !exhausted;
	const { wake } = usePanelActions(server);
	const onWake = useCallback(() => wake.mutate(), [wake]);
	const waking = server.status === "waking";
	const hibernating = server.status === "hibernating";
	let title = "Your server is hibernated";
	if (waking) {
		title = "Waking up…";
	} else if (hibernating) {
		title = "Hibernating…";
	}
	let actions: ReactNode = null;
	if (waking || hibernating) {
		actions = (
			<Button disabled size="lg" variant="outline">
				<Loader2 className="animate-spin" />
				{waking ? "Starting up" : "Saving and shutting down"}
			</Button>
		);
	} else if (can("power")) {
		actions = (
			<Button
				className="h-11 px-6 text-sm"
				disabled={wake.isPending || exhausted}
				onClick={onWake}
				size="lg"
				title={exhausted ? "Free hours used up: upgrade to wake" : undefined}
			>
				{wake.isPending ? <Loader2 className="animate-spin" /> : <Sunrise />}
				Wake server
			</Button>
		);
	}
	return (
		<ScreenFrame
			actions={actions}
			icon={<Moon className="size-6" />}
			title={title}
			tone="info"
		>
			<p>
				Idle servers scale to zero: the machine is shut down while your world
				and configs stay on a persistent disk.
				{billingEnabled
					? ` While hibernated you only pay for storage (${formatCents(plan.priceHibernatedHourlyCents * 730)}/mo equivalent).`
					: null}
			</p>
			<p className="mt-2">
				Waking starts it again from that disk in {READY_IN}.{" "}
				{hasStaticIp(server)
					? "Players connect to the same address as before."
					: "Without a static IP the address may change: check the Connect card after it wakes."}
			</p>
			{exhausted ? (
				<p className="mt-3 text-foreground text-xs">
					Your free hours are used up, so the server can't wake. Upgrade the
					plan under Settings to start it again.
				</p>
			) : null}
			{autoWake && !waking ? (
				<p className="mt-3 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-foreground text-xs">
					<Sunrise className="size-3.5" />
					Wakes automatically when a player joins
				</p>
			) : null}
		</ScreenFrame>
	);
}

export function PendingPaymentScreen() {
	const { server, can } = usePanel();
	const checkout = useCompleteCheckout(server.id);
	const onCheckout = useCallback(() => checkout.mutate(), [checkout]);
	const canPay = can("billing");
	return (
		<ScreenFrame
			actions={
				<>
					<Button
						nativeButton={false}
						render={<Link href={routes.dashboard} />}
						variant="outline"
					>
						Back to dashboard
					</Button>
					{canPay ? (
						<Button disabled={checkout.isPending} onClick={onCheckout}>
							{checkout.isPending ? (
								<Loader2 className="animate-spin" />
							) : (
								<CreditCard />
							)}
							Complete payment
						</Button>
					) : null}
				</>
			}
			icon={<CreditCard className="size-6" />}
			title="Waiting for payment"
		>
			<p>
				We haven't received a payment confirmation for this server yet. If you
				just completed checkout, this page updates automatically within a few
				seconds.
				{canPay
					? " If you closed the checkout, reopen it with Complete payment."
					: " The owner needs to complete the checkout."}
			</p>
		</ScreenFrame>
	);
}

/** Full-page notice for a tab the user has no permission for (F5). */
export function NoPermissionScreen({
	permission,
}: {
	permission: Permission | "owner";
}) {
	const { basePath } = usePanel();
	const label =
		permission === "owner" ? "Owner" : PERMISSION_LABELS[permission].label;
	return (
		<ScreenFrame
			actions={
				<Button
					nativeButton={false}
					render={<Link href={basePath as Route} />}
					variant="outline"
				>
					Back to overview
				</Button>
			}
			icon={<Lock className="size-6" />}
			title="You don't have access to this"
		>
			<p>
				{permission === "owner"
					? "Only the server owner can use this page."
					: `This needs the "${label}" permission. Ask the server owner to grant it.`}
			</p>
		</ScreenFrame>
	);
}

/** Render children only with `permission` (UI only; the API enforces it too). */
export function PermissionGate({
	permission,
	children,
}: {
	permission: Permission;
	children: ReactNode;
}) {
	const { can } = usePanel();
	if (!can(permission)) {
		return <NoPermissionScreen permission={permission} />;
	}
	return children;
}

export function ProvisioningScreen() {
	const { server } = usePanel();
	const { install } = useServerSocket();
	const current = provisionStepIndex(server.status);
	return (
		<ScreenFrame
			icon={<Loader2 className="size-6 animate-spin" />}
			title="Setting up your server"
		>
			<ol className="mx-auto mt-2 max-w-sm space-y-2 text-left">
				{PROVISION_STEPS.map((step, index) => {
					const done = index < current;
					const active = index === current;
					return (
						<li className="flex items-center gap-2" key={step.status}>
							<span
								className={cn(
									"flex size-5 shrink-0 items-center justify-center border text-[10px]",
									done && "border-emerald-500 bg-emerald-500 text-white",
									active && "border-amber-500 text-amber-500"
								)}
							>
								{active ? (
									<Loader2 className="size-3 animate-spin" />
								) : (
									index + 1
								)}
							</span>
							<span className={cn(active && "font-medium text-foreground")}>
								{step.label}
							</span>
						</li>
					);
				})}
			</ol>
			{install ? (
				<p className="mt-3 text-xs">
					{install.message} · {Math.round(install.progress * 100)}%
				</p>
			) : null}
			{server.statusMessage ? (
				<p className="mt-3 text-xs">{server.statusMessage}</p>
			) : null}
		</ScreenFrame>
	);
}

export function SuspendedScreen() {
	return (
		<ScreenFrame
			actions={
				<Button nativeButton={false} render={<Link href={routes.pricing} />}>
					View plans
				</Button>
			}
			icon={<CreditCard className="size-6" />}
			title="Server suspended"
			tone="danger"
		>
			<p>
				The subscription for this server has lapsed, so it was hibernated and
				locked. Your data is still safe on its volume — renew billing from
				Settings → Manage billing to unlock it.
			</p>
		</ScreenFrame>
	);
}

/**
 * Redeploy is only accepted while the server should be running. `desiredState`
 * isn't part of GameServerDto yet; when absent, show the action and let the
 * server reject it (409 invalid_state, surfaced as a toast).
 */
function wantsRunning(server: GameServerDto): boolean {
	const { desiredState } = server as { desiredState?: string };
	return desiredState === undefined || desiredState === "running";
}

/** Re-runs provisioning via POST /servers/:id/redeploy (works without an agent). */
function RetryDeployButton({
	variant = "default",
}: {
	variant?: "default" | "outline";
}) {
	const { server } = usePanel();
	const { redeploy } = usePanelActions(server);
	const onRedeploy = useCallback(() => redeploy.mutate(), [redeploy]);
	return (
		<Button
			disabled={redeploy.isPending}
			onClick={onRedeploy}
			variant={variant}
		>
			{redeploy.isPending ? (
				<Loader2 className="animate-spin" />
			) : (
				<RefreshCw />
			)}
			Retry deployment
		</Button>
	);
}

export function ErrorScreen() {
	const { server, basePath } = usePanel();
	const canRedeploy = wantsRunning(server);
	return (
		<ScreenFrame
			actions={
				<>
					{canRedeploy ? <RetryDeployButton /> : null}
					<Button
						nativeButton={false}
						render={<Link href={`${basePath}/settings` as Route} />}
						variant="outline"
					>
						Open settings
					</Button>
					<HelpLink />
					<PlatformStatusLink />
				</>
			}
			icon={<ServerCrash className="size-6" />}
			title="Something went wrong"
			tone="danger"
		>
			<p>
				{server.statusMessage ??
					"The last infrastructure job failed. Check the Overview tab for job logs, then retry the deployment."}
			</p>
		</ScreenFrame>
	);
}

export function DeletedScreen() {
	const { server } = usePanel();
	const billingEnabled = useBillingEnabled();
	return (
		<ScreenFrame
			actions={
				<Button
					nativeButton={false}
					render={<Link href={routes.dashboard} />}
					variant="outline"
				>
					Back to dashboard
				</Button>
			}
			icon={
				server.status === "deleting" ? (
					<Loader2 className="size-6 animate-spin" />
				) : (
					<Trash2 className="size-6" />
				)
			}
			title={
				server.status === "deleting" ? "Deleting server…" : "Server deleted"
			}
			tone="danger"
		>
			<p>
				{server.status === "deleting"
					? `The server, its disk and its address are being removed.${billingEnabled ? " Billing has been cancelled." : ""}`
					: "This server and its data no longer exist."}
			</p>
		</ScreenFrame>
	);
}

export function UnreachableScreen() {
	const { server } = usePanel();
	const socket = useServerSocket();
	const canRedeploy = server.status === "unreachable" && wantsRunning(server);
	return (
		<ScreenFrame
			actions={
				<>
					<Button onClick={socket.reconnect} variant="outline">
						<RefreshCw />
						Retry
					</Button>
					{canRedeploy ? <RetryDeployButton /> : null}
					<HelpLink />
					<PlatformStatusLink />
				</>
			}
			icon={<WifiOff className="size-6" />}
			title={
				server.status === "unreachable"
					? "Server agent unreachable"
					: "Connecting to your server…"
			}
			tone={server.status === "unreachable" ? "danger" : "default"}
		>
			<p>
				The management agent on the VM hasn't checked in{" "}
				{server.lastSeenAt
					? `since ${formatRelativeTime(server.lastSeenAt)}`
					: "yet"}
				. This usually resolves itself after a reboot or network blip. If it
				persists for more than a few minutes, redeploy the server.
			</p>
		</ScreenFrame>
	);
}

/** Pick the full-page state screen for a server that can't be managed right now (or null). */
export function stateScreenFor(server: GameServerDto): ReactNode | null {
	switch (server.status) {
		case "pending_payment":
			return <PendingPaymentScreen />;
		case "queued":
		case "provisioning":
			return <ProvisioningScreen />;
		case "hibernated":
		case "hibernating":
		case "waking":
			return <HibernatedScreen />;
		case "suspended":
			return <SuspendedScreen />;
		case "deleting":
		case "deleted":
			return <DeletedScreen />;
		case "error":
			return server.agentConnected ? null : <ErrorScreen />;
		default:
			return null;
	}
}

/**
 * Wraps tabs that need a live agent (console, files, backups). Renders the
 * matching state screen when the VM is hibernated, provisioning, etc.
 */
export function AgentGate({ children }: { children: ReactNode }) {
	const { server } = usePanel();
	const screen = stateScreenFor(server);
	if (screen) {
		return screen;
	}
	if (!agentAvailable(server)) {
		if (server.status === "installing") {
			return <ProvisioningScreen />;
		}
		return <UnreachableScreen />;
	}
	return children;
}

/** Thin banner shown above every tab when the live connection is degraded. */
export function ConnectionBanner() {
	const { server } = usePanel();
	const socket = useServerSocket();
	const pendingPlan = server.pendingPlanId
		? PLANS[server.pendingPlanId]
		: undefined;
	if (pendingPlan && server.status !== "error") {
		return (
			<Alert role="status">
				<Loader2 className="animate-spin" />
				<AlertTitle>Changing plan…</AlertTitle>
				<AlertDescription>
					Moving to {pendingPlan.name}. The server hibernates and comes back on
					the new plan in a few minutes.
				</AlertDescription>
			</Alert>
		);
	}
	if (server.status === "unreachable") {
		return (
			<Alert variant="destructive">
				<AlertTriangle />
				<AlertTitle>Agent unreachable</AlertTitle>
				<AlertDescription>
					The VM has missed its heartbeats
					{server.lastSeenAt
						? ` (last seen ${formatRelativeTime(server.lastSeenAt)})`
						: ""}
					. Live console, files and stats are unavailable until it reconnects.
				</AlertDescription>
			</Alert>
		);
	}
	if (socket.status !== "open" && socket.reconnectAttempt > 1) {
		return (
			<Alert>
				<CloudOff />
				<AlertTitle>Live connection lost</AlertTitle>
				<AlertDescription className="flex flex-wrap items-center gap-2">
					Reconnecting to the panel (attempt {socket.reconnectAttempt})… Data
					shown may be stale.
					<Button onClick={socket.reconnect} size="xs" variant="outline">
						Retry now
					</Button>
				</AlertDescription>
			</Alert>
		);
	}
	return null;
}

/**
 * Low-disk banner (v3 H9) driven by the `disk` WS frame: warning at 85%,
 * urgent at 95%, and at 98% uploads, extraction and backups are refused.
 */
export function DiskBanner() {
	const { basePath, can } = usePanel();
	const { disk } = useServerSocket();
	const view = diskBannerView(disk);
	if (!view) {
		return null;
	}
	const links: { href: string; label: string }[] = [];
	if (can("backups")) {
		links.push({ href: `${basePath}/backups`, label: "Manage backups" });
	}
	if (can("files.read")) {
		links.push({ href: `${basePath}/files`, label: "Open files" });
	}
	if (can("billing")) {
		links.push({ href: `${basePath}/settings`, label: "Change plan" });
	}
	return (
		<Alert
			role={view.tone === "danger" ? "alert" : "status"}
			variant={view.tone === "danger" ? "destructive" : "default"}
		>
			<HardDrive />
			<AlertTitle>{view.title}</AlertTitle>
			<AlertDescription>
				<p>{view.description}</p>
				{links.length > 0 ? (
					<p className="flex flex-wrap gap-x-3 gap-y-1">
						{links.map((link) => (
							<Link href={link.href as Route} key={link.href}>
								{link.label}
							</Link>
						))}
					</p>
				) : null}
			</AlertDescription>
		</Alert>
	);
}
