"use client";

import { Button } from "@alchemy/ui/components/button";
import { Input } from "@alchemy/ui/components/input";
import { cn } from "@alchemy/ui/lib/utils";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Cpu, Loader2, MapPin, Pencil, X } from "lucide-react";
import { usePathname } from "next/navigation";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/copy-button";
import { GameIcon } from "@/components/game-icon";
import { ServerStatusBadge } from "@/components/server-status-badge";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatMemory } from "@/lib/format";
import {
	displayDiskTotal,
	formatBytes,
	formatPercent,
} from "@/lib/panel/format";
import { ADDRESS_COPIED_EVENT } from "@/lib/panel/getting-started";
import { useServerSocket } from "@/lib/panel/use-server-socket";
import { cpuLabel, shortPlanName } from "@/lib/plans-view";
import { queryKeys } from "@/lib/query-keys";

import { MeterBar } from "./charts";
import { GetHelp } from "./get-help";
import { usePanel } from "./panel-context";
import { PowerControls } from "./power-controls";

function announceAddressCopied() {
	window.dispatchEvent(new Event(ADDRESS_COPIED_EVENT));
}

function InlineRename() {
	const { server, can } = usePanel();
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState(false);
	const [value, setValue] = useState(server.name);

	const rename = useMutation({
		mutationFn: (name: string) => api.updateServer(server.id, { name }),
		onError: (error) => toast.error(`Rename failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.setQueryData(queryKeys.server(server.id), next);
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			setEditing(false);
			toast.success("Server renamed");
		},
	});

	const trimmed = value.trim();
	const invalid = trimmed.length < 2 || trimmed.length > 48;

	const start = useCallback(() => {
		setValue(server.name);
		setEditing(true);
	}, [server.name]);
	const cancel = useCallback(() => setEditing(false), []);
	const submit = useCallback(
		(event?: React.FormEvent) => {
			event?.preventDefault();
			if (invalid || rename.isPending) {
				return;
			}
			if (trimmed === server.name) {
				setEditing(false);
				return;
			}
			rename.mutate(trimmed);
		},
		[invalid, rename, server.name, trimmed]
	);
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setValue(event.target.value),
		[]
	);
	const onKeyDown = useCallback((event: React.KeyboardEvent) => {
		if (event.key === "Escape") {
			setEditing(false);
		}
	}, []);

	if (!(editing && can("settings"))) {
		return (
			<div className="group flex min-w-0 items-center gap-1">
				<h1 className="truncate font-semibold text-xl tracking-[-0.04em] sm:text-2xl">
					{server.name}
				</h1>
				{can("settings") ? (
					<Button
						aria-label="Rename server"
						className="opacity-60 group-hover:opacity-100"
						onClick={start}
						size="icon-xs"
						variant="ghost"
					>
						<Pencil />
					</Button>
				) : null}
			</div>
		);
	}

	return (
		<form className="flex min-w-0 items-center gap-1" onSubmit={submit}>
			<Input
				aria-invalid={invalid}
				aria-label="Server name"
				autoFocus
				className="h-8 w-56 max-w-full font-semibold text-base"
				maxLength={48}
				onChange={onChange}
				onKeyDown={onKeyDown}
				value={value}
			/>
			<Button
				aria-label="Save name"
				disabled={invalid || rename.isPending}
				size="icon-sm"
				type="submit"
			>
				{rename.isPending ? <Loader2 className="animate-spin" /> : <Check />}
			</Button>
			<Button
				aria-label="Cancel rename"
				onClick={cancel}
				size="icon-sm"
				type="button"
				variant="ghost"
			>
				<X />
			</Button>
		</form>
	);
}

function MiniMeter({
	label,
	value,
	percent,
}: {
	label: string;
	value: string;
	percent: number | null;
}) {
	return (
		<div className="min-w-0 space-y-1.5 bg-background px-3 py-2.5 sm:space-y-2.5 sm:p-4">
			<span className="label-caps block">{label}</span>
			<span className="block truncate font-mono text-xs tabular-nums sm:text-[13px]">
				{value}
			</span>
			<MeterBar percent={percent ?? 0} />
		</div>
	);
}

const METER_GRID =
	"grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-4";

function LiveMeters({ className }: { className?: string }) {
	const { plan } = usePanel();
	const { stats } = useServerSocket();
	if (!stats) {
		return (
			<div className={cn(METER_GRID, className)}>
				<MiniMeter label="CPU" percent={null} value="—" />
				<MiniMeter label="Memory" percent={null} value="—" />
				<MiniMeter label="Disk" percent={null} value="—" />
				<MiniMeter label="Players" percent={null} value="—" />
			</div>
		);
	}
	const cpuMax = Math.max(1, plan.vcpu) * 100;
	const cpuPct = (stats.cpuPercent / cpuMax) * 100;
	const memPct =
		stats.memoryLimitBytes > 0
			? (stats.memoryBytes / stats.memoryLimitBytes) * 100
			: 0;
	const diskTotal = displayDiskTotal(stats.diskTotalBytes, plan.volumeGb);
	const diskPct = diskTotal > 0 ? (stats.diskUsedBytes / diskTotal) * 100 : 0;
	const { players } = stats;
	return (
		<div className={cn(METER_GRID, className)}>
			<MiniMeter
				label="CPU"
				percent={cpuPct}
				value={`${formatPercent(stats.cpuPercent)} / ${plan.vcpu} vCPU`}
			/>
			<MiniMeter
				label="Memory"
				percent={memPct}
				value={`${formatBytes(stats.memoryBytes)} / ${formatBytes(stats.memoryLimitBytes)}`}
			/>
			<MiniMeter
				label="Disk"
				percent={diskPct}
				value={`${formatBytes(stats.diskUsedBytes)} / ${formatBytes(diskTotal)}`}
			/>
			<MiniMeter
				label="Players"
				percent={
					players && players.max > 0
						? (players.online / players.max) * 100
						: null
				}
				value={players ? `${players.online} / ${players.max}` : "—"}
			/>
		</div>
	);
}

export function PanelHeader() {
	const { server, game, plan, location, basePath } = usePanel();
	const pathname = usePathname();
	// Overview has its own charts (v4 U8), so the meters only show on other
	// tabs, and only from sm up so phones start above the fold.
	const onOverview = pathname === basePath || pathname === `${basePath}/`;
	const socket = useServerSocket();
	// Only a lost connection is worth a chip; "connecting" on first load is not.
	const reconnecting = socket.status !== "open" && socket.reconnectAttempt > 0;
	const powerState = socket.powerState ?? server.powerState;
	return (
		<header className="space-y-4 pt-1 sm:space-y-6 sm:pt-2">
			<div className="flex flex-col gap-3 sm:gap-4 lg:flex-row lg:items-start lg:justify-between">
				<div className="flex min-w-0 items-start gap-3">
					<GameIcon className="size-10 sm:size-14" gameId={server.gameId} />
					<div className="min-w-0 space-y-2">
						<div className="flex flex-wrap items-center gap-2">
							<InlineRename />
							<ServerStatusBadge
								powerState={powerState}
								status={server.status}
							/>
							{/* The live region stays mounted (sr-only while empty) so the
							    "Reconnecting…" text is announced when it appears. */}
							<span
								aria-live="polite"
								className={
									reconnecting
										? "inline-flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground"
										: "sr-only"
								}
								data-connection-status=""
								role="status"
							>
								{reconnecting ? (
									<>
										<Loader2 aria-hidden className="size-3 animate-spin" />
										Reconnecting…
									</>
								) : null}
							</span>
						</div>
						{/* Below sm the meta collapses to one truncated line. */}
						<p className="truncate font-mono text-muted-foreground text-xs sm:hidden">
							{game.shortName} · {location.city} · {shortPlanName(plan)}
						</p>
						<div className="hidden flex-wrap items-center gap-x-4 gap-y-1 font-mono text-muted-foreground text-xs sm:flex">
							<span>{game.name}</span>
							<span className="inline-flex items-center gap-1">
								<MapPin className="size-3" />
								{location.city} <span className="uppercase">{location.id}</span>
							</span>
							<span className="inline-flex items-center gap-1">
								<Cpu className="size-3" />
								{plan.name} · {cpuLabel(plan)} · {formatMemory(plan.memoryMb)}
							</span>
						</div>
						{server.connectAddress ? (
							<div className="flex items-center gap-1">
								<code className="truncate rounded-md border px-2 py-0.5 font-mono text-xs">
									{server.connectAddress}
								</code>
								<CopyButton
									label="Copy address"
									onCopied={announceAddressCopied}
									value={server.connectAddress}
								/>
							</div>
						) : null}
					</div>
				</div>
				<div className="flex flex-wrap items-start gap-2 lg:justify-end">
					<PowerControls />
					<GetHelp />
				</div>
			</div>
			{server.status === "active" && !onOverview ? (
				<LiveMeters className="hidden sm:grid" />
			) : null}
		</header>
	);
}
