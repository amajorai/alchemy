"use client";

import { hasStaticIp } from "@alchemy/shared/api";
import { Button } from "@alchemy/ui/components/button";
import { ExternalLink, Loader2, Sunrise, Users } from "lucide-react";
import { useCallback } from "react";

import { CopyButton } from "@/components/copy-button";
import { PublicPlayAlert } from "@/components/public-play-alert";
import { connectHint, connectView } from "@/lib/panel/connect";
import { ADDRESS_COPIED_EVENT } from "@/lib/panel/getting-started";
import { useServerSocket } from "@/lib/panel/use-server-socket";
import { addressMayChangeNote } from "@/lib/static-ip";
import { useWakerAvailable } from "@/lib/use-billing";

import { usePanel } from "../panel-context";

function announceCopied() {
	window.dispatchEvent(new Event(ADDRESS_COPIED_EVENT));
}

function AddressField({
	label,
	value,
	copyLabel,
}: {
	label: string;
	value: string;
	copyLabel: string;
}) {
	return (
		<div className="grid min-w-0 gap-1">
			<span className="text-[13px] text-muted-foreground">{label}</span>
			<div className="flex min-w-0 items-center gap-1">
				<code className="min-w-0 truncate font-mono text-sm">{value}</code>
				<CopyButton label={copyLabel} onCopied={announceCopied} value={value} />
			</div>
		</div>
	);
}

function PlayersRow() {
	const { server } = usePanel();
	const { stats } = useServerSocket();
	const wakerAvailable = useWakerAvailable(server.location);
	if (server.status === "hibernated") {
		return wakerAvailable && server.autoWake?.enabled && hasStaticIp(server) ? (
			<p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
				<Sunrise className="size-3.5" /> Asleep: wakes when a player joins
			</p>
		) : null;
	}
	const players = stats?.players ?? null;
	if (!players) {
		return null;
	}
	if (players.online === 0) {
		return (
			<p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
				<Loader2 aria-hidden className="size-3.5 animate-spin" />
				Waiting for your first player…
			</p>
		);
	}
	return (
		<p className="flex items-center gap-1.5 text-[13px]">
			<Users className="size-3.5 text-muted-foreground" />
			<span className="tabular-nums">
				{players.online} / {players.max}
			</span>{" "}
			<span className="text-muted-foreground">online</span>
		</p>
	);
}

/** "How to connect" (v4 U8): one large, copyable address per game. */
export function ConnectCard() {
	const { server, game } = usePanel();
	const view = connectView(server);
	const openSteam = useCallback(() => announceCopied(), []);
	let content: React.ReactNode;
	switch (view.kind) {
		case "pending":
			content = (
				<p className="text-muted-foreground text-sm">
					Your address appears here as soon as the server is online.
				</p>
			);
			break;
		case "fields":
			content = (
				<div className="flex flex-wrap gap-x-8 gap-y-3">
					<AddressField
						copyLabel="Copy address"
						label="Address"
						value={view.host}
					/>
					<AddressField copyLabel="Copy port" label="Port" value={view.port} />
				</div>
			);
			break;
		case "command":
			content = (
				<div className="flex flex-wrap items-end justify-between gap-3">
					<AddressField
						copyLabel="Copy connect command"
						label="Console command"
						value={view.command}
					/>
					<Button
						nativeButton={false}
						onClick={openSteam}
						render={<a href={view.joinUrl} />}
						size="sm"
						variant="outline"
					>
						<ExternalLink /> Join via Steam
					</Button>
				</div>
			);
			break;
		default:
			// The address itself is in the panel header; no second copy here.
			content = null;
	}
	return (
		<section aria-labelledby="connect-heading" className="grid gap-3">
			<h2 className="font-medium text-sm" id="connect-heading">
				Connect
			</h2>
			{content}
			{view.kind === "pending" ? null : (
				<p className="text-[13px] text-muted-foreground">
					{connectHint(server.gameId)}
				</p>
			)}
			{hasStaticIp(server) ? null : (
				<p className="text-[13px] text-muted-foreground">
					{addressMayChangeNote(server)}
				</p>
			)}
			<PublicPlayAlert game={game} values={server.variables} />
			<PlayersRow />
		</section>
	);
}
