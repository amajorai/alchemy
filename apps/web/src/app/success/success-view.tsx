"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import { getGame } from "@alchemy/shared/games";
import { LOCATIONS } from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Check, Circle, Clock, Loader2 } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { GameIcon } from "@/components/game-icon";
import { ServerStatusBadge } from "@/components/server-status-badge";
import { StaticIpCheckoutButton } from "@/components/static-ip-checkout-button";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { inlineJobLog } from "@/lib/panel/jobs";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { PROVISION_STEPS, provisionStepIndex } from "@/lib/server-status";
import {
	STATIC_IP_PENDING_NOTE,
	STATIC_IP_TITLE,
	staticIpCheckoutPending,
} from "@/lib/static-ip";

const POLL_MS = 3000;
/** After this long in pending_payment, explain that the webhook may be delayed. */
const SLOW_PAYMENT_MS = 60_000;
const DONE_STATUSES = new Set([
	"active",
	"hibernated",
	"error",
	"suspended",
	"deleted",
	"deleting",
	"unreachable",
]);

export function SuccessView() {
	const searchParams = useSearchParams();
	const serverId = searchParams.get("serverId");

	if (!serverId) {
		return (
			<div className="mx-auto flex w-full max-w-xl flex-col items-center px-4 py-24 text-center">
				<h1 className="font-semibold text-3xl tracking-[-0.03em]">
					Payment successful
				</h1>
				<p className="mt-2 text-muted-foreground text-sm">
					Your server appears on the dashboard once provisioning starts.
				</p>
				<Link className={cn(buttonVariants(), "mt-6")} href={routes.dashboard}>
					Go to dashboard
				</Link>
			</div>
		);
	}
	return <ProvisioningProgress serverId={serverId} />;
}

function progressCopy(
	server: GameServerDto,
	slowPayment: boolean
): { title: string; body: string } {
	if (server.status === "active" || server.status === "hibernated") {
		return {
			body: "Share the address below with your players.",
			title: "Your server is ready",
		};
	}
	if (server.status === "error") {
		return {
			body:
				server.statusMessage ??
				"Something went wrong. Open the server to retry the deployment, or use Get help there to reach support.",
			title: "Provisioning failed",
		};
	}
	if (server.status === "pending_payment") {
		return {
			body: slowPayment
				? "Payment confirmation is taking longer than usual. You can leave this page — we'll keep going in the background."
				: "Waiting for Polar to confirm your payment. This usually takes a few seconds.",
			title: "Confirming your payment…",
		};
	}
	return {
		body: "This usually takes one to three minutes. You can safely leave this page.",
		title: "Provisioning your server…",
	};
}

function StepIcon({
	done,
	active,
	waiting,
}: {
	done: boolean;
	active: boolean;
	waiting: boolean;
}) {
	if (done) {
		return <Check className="size-3.5" />;
	}
	if (active) {
		return <Loader2 className="size-3.5 animate-spin" />;
	}
	if (waiting) {
		return <Clock className="size-3.5 text-muted-foreground" />;
	}
	return <Circle className="size-3.5 text-muted-foreground/50" />;
}

function useNow(intervalMs: number) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
		return () => window.clearInterval(timer);
	}, [intervalMs]);
	return now;
}

function ProvisioningLog({
	serverId,
	enabled,
}: {
	serverId: string;
	enabled: boolean;
}) {
	const jobs = useQuery({
		enabled,
		queryFn: () => api.jobs(serverId),
		queryKey: [...queryKeys.server(serverId), "jobs"],
		refetchInterval: enabled ? POLL_MS : false,
	});
	const latestJob = jobs.data?.jobs
		.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
		.at(0);
	const logRef = useRef<HTMLDivElement>(null);
	// Pre-v3 APIs return the full log; v3 returns the owner's `logTail`.
	const logTail =
		(latestJob ? inlineJobLog(latestJob) : null)
			?.split("\n")
			.slice(-60)
			.join("\n") ?? "";

	useEffect(() => {
		if (logTail && logRef.current) {
			logRef.current.scrollTop = logRef.current.scrollHeight;
		}
	}, [logTail]);

	if (!logTail) {
		return null;
	}
	return (
		<div
			aria-label="Provisioning log"
			className="mt-6 max-h-64 overflow-auto rounded-md border bg-[#0a0a0a] p-4"
			ref={logRef}
			role="log"
		>
			<pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-neutral-300 leading-relaxed">
				{logTail}
			</pre>
		</div>
	);
}

function ProvisioningProgress({ serverId }: { serverId: string }) {
	const startedAt = useRef(Date.now());
	const now = useNow(1000);

	const server = useQuery({
		queryFn: () => api.getServer(serverId),
		queryKey: queryKeys.server(serverId),
		refetchInterval: (query) =>
			query.state.data && DONE_STATUSES.has(query.state.data.status)
				? false
				: POLL_MS,
	});

	if (server.isPending) {
		return (
			<div className="flex justify-center py-24" role="status">
				<Loader2
					aria-hidden
					className="size-4 animate-spin text-muted-foreground"
				/>
				<span className="sr-only">Loading server</span>
			</div>
		);
	}

	if (server.isError) {
		return (
			<div className="mx-auto max-w-xl px-4 py-24 text-center">
				<h1 className="font-semibold text-2xl tracking-[-0.02em]">
					We couldn't find that server
				</h1>
				<p className="mt-2 text-muted-foreground text-sm">
					{errorMessage(server.error)}
				</p>
				<Link
					className={cn(buttonVariants({ variant: "outline" }), "mt-6")}
					href={routes.dashboard}
				>
					Go to dashboard
				</Link>
			</div>
		);
	}

	const { data } = server;
	const game = getGame(data.gameId);
	const location = LOCATIONS[data.location];
	const stepIndex = provisionStepIndex(data.status);
	const failed = data.status === "error";
	const ready = data.status === "active" || data.status === "hibernated";
	const provisioning =
		data.status !== "pending_payment" && !DONE_STATUSES.has(data.status);
	const slowPayment =
		data.status === "pending_payment" &&
		now - startedAt.current > SLOW_PAYMENT_MS;
	const copy = progressCopy(data, slowPayment);

	return (
		<div className="mx-auto w-full max-w-2xl px-4 py-14 sm:px-6">
			<div className="flex items-start justify-between gap-4">
				<div className="min-w-0">
					<h1 className="truncate font-semibold text-3xl tracking-[-0.03em]">
						{data.name}
					</h1>
					<p className="mt-1 flex items-center gap-1.5 text-[13px] text-muted-foreground">
						<GameIcon className="size-4" gameId={data.gameId} />
						{game?.name} · {location.city}
					</p>
				</div>
				<ServerStatusBadge
					className="mt-2 shrink-0"
					powerState={data.powerState}
					status={data.status}
				/>
			</div>

			<div aria-live="polite" className="mt-10">
				<h2 className="font-medium">{copy.title}</h2>
				<p
					className={cn(
						"mt-1 text-sm",
						failed ? "text-destructive" : "text-muted-foreground"
					)}
				>
					{copy.body}
				</p>
				<ol className="mt-6 space-y-3">
					{PROVISION_STEPS.map((step, i) => {
						const done = stepIndex > i || ready;
						const active = !(failed || done) && stepIndex === i;
						return (
							<li className="flex items-center gap-3 text-sm" key={step.status}>
								<span className="flex size-4 items-center justify-center">
									<StepIcon
										active={active}
										done={done}
										waiting={data.status === "pending_payment" && i === 0}
									/>
								</span>
								<span
									className={cn(!(done || active) && "text-muted-foreground")}
								>
									{step.label}
								</span>
							</li>
						);
					})}
				</ol>
				<ProvisioningLog enabled={provisioning} serverId={serverId} />
				{ready && data.connectAddress ? (
					<div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t pt-5">
						<span className="text-[13px] text-muted-foreground">
							Connect address
						</span>
						<span className="flex min-w-0 items-center gap-1">
							<code className="truncate font-mono text-sm">
								{data.connectAddress}
							</code>
							<CopyButton label="Copy address" value={data.connectAddress} />
						</span>
					</div>
				) : null}
				{staticIpCheckoutPending(data) && data.status !== "pending_payment" ? (
					<div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t pt-5">
						<div className="min-w-0 max-w-md">
							<p className="font-medium text-sm">
								Next step: {STATIC_IP_TITLE}
							</p>
							<p className="mt-1 text-[13px] text-muted-foreground">
								{STATIC_IP_PENDING_NOTE}
							</p>
						</div>
						<StaticIpCheckoutButton serverId={data.id} />
					</div>
				) : null}
			</div>

			<div className="mt-10 flex flex-wrap gap-2">
				<Link
					className={buttonVariants({
						variant: ready ? "default" : "outline",
					})}
					href={routes.server(data.id)}
				>
					Open server panel
				</Link>
				<Link
					className={buttonVariants({ variant: "ghost" })}
					href={routes.dashboard}
				>
					Back to dashboard
				</Link>
			</div>
		</div>
	);
}
