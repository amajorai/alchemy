"use client";

import type { GameId } from "@alchemy/shared/games";
import type { Player, PlayerAction } from "@alchemy/shared/players";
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
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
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
import { useQuery } from "@tanstack/react-query";
import {
	Loader2,
	MoreHorizontal,
	RefreshCw,
	UserPlus,
	Users,
} from "lucide-react";
import { useCallback, useId, useState } from "react";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	actionInput,
	avatarUrl,
	DESTRUCTIVE_ACTIONS,
	formatConnected,
	nameFormActions,
	PLAYER_ACTION_LABELS,
	rowActions,
} from "@/lib/panel/players";
import { panelKeys } from "@/lib/panel/queries";
import { useServerSocket } from "@/lib/panel/use-server-socket";

import { usePanel } from "../panel-context";
import { AgentGate, PermissionGate } from "../state-screens";
import { type PendingReason, PlayerReasonDialog } from "./player-action-dialog";
import { PlayerLists } from "./player-lists";
import { usePlayerAction } from "./use-player-action";

const REFETCH_MS = 30_000;

function PlayerAvatar({ gameId, player }: { gameId: GameId; player: Player }) {
	const url = avatarUrl(gameId, player);
	if (url) {
		return (
			// biome-ignore lint/performance/noImgElement: mc-heads.net isn't a configured next/image host; 24px avatars don't need optimization.
			<img
				alt={`${player.name}'s avatar`}
				className="size-6 shrink-0 rounded-sm [image-rendering:pixelated]"
				height={24}
				loading="lazy"
				src={url}
				width={24}
			/>
		);
	}
	return (
		<span
			aria-hidden
			className="flex size-6 shrink-0 items-center justify-center rounded-sm border font-medium text-[10px]"
		>
			{player.name.slice(0, 1).toUpperCase()}
		</span>
	);
}

function ActionItem({
	action,
	onPick,
}: {
	action: PlayerAction;
	onPick: (action: PlayerAction) => void;
}) {
	const onClick = useCallback(() => onPick(action), [action, onPick]);
	return (
		<DropdownMenuItem
			onClick={onClick}
			variant={DESTRUCTIVE_ACTIONS.has(action) ? "destructive" : "default"}
		>
			{PLAYER_ACTION_LABELS[action]}
		</DropdownMenuItem>
	);
}

function PlayerRow({
	player,
	isSource,
	actions,
	busy,
	onAction,
}: {
	player: Player;
	isSource: boolean;
	actions: PlayerAction[];
	busy: boolean;
	onAction: (player: Player, action: PlayerAction) => void;
}) {
	const { server } = usePanel();
	const onPick = useCallback(
		(action: PlayerAction) => onAction(player, action),
		[onAction, player]
	);
	return (
		<TableRow>
			<TableCell>
				<div className="flex min-w-0 items-center gap-2">
					<PlayerAvatar gameId={server.gameId} player={player} />
					<div className="min-w-0">
						<div className="truncate font-medium">{player.name}</div>
						{player.uuid || player.steamId ? (
							<div className="truncate font-mono text-[11px] text-muted-foreground">
								{player.steamId ?? player.uuid}
							</div>
						) : null}
					</div>
				</div>
			</TableCell>
			{isSource ? (
				<>
					<TableCell className="hidden text-right tabular-nums sm:table-cell">
						{player.score ?? "—"}
					</TableCell>
					<TableCell className="hidden text-right tabular-nums sm:table-cell">
						{formatConnected(player.durationSeconds)}
					</TableCell>
				</>
			) : null}
			<TableCell className="hidden text-right tabular-nums md:table-cell">
				{player.pingMs === null ? "—" : `${player.pingMs} ms`}
			</TableCell>
			<TableCell className="text-right">
				<DropdownMenu>
					<DropdownMenuTrigger
						disabled={busy}
						render={
							<Button
								aria-label={`Actions for ${player.name}`}
								size="icon-xs"
								variant="ghost"
							/>
						}
					>
						<MoreHorizontal />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-48">
						{actions.map((action) => (
							<ActionItem action={action} key={action} onPick={onPick} />
						))}
					</DropdownMenuContent>
				</DropdownMenu>
			</TableCell>
		</TableRow>
	);
}

function AddPlayerForm() {
	const { server } = usePanel();
	const actions = nameFormActions(server.gameId);
	const nameId = useId();
	const actionId = useId();
	const [name, setName] = useState("");
	const [action, setAction] = useState<PlayerAction>(
		actions[0] ?? "whitelist_add"
	);
	const mutation = usePlayerAction();
	const onName = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value),
		[]
	);
	const onAction = useCallback((value: PlayerAction | null) => {
		if (value) {
			setAction(value);
		}
	}, []);
	const trimmed = name.trim();
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (trimmed) {
				mutation.mutate(
					{ action, name: trimmed },
					{ onSuccess: () => setName("") }
				);
			}
		},
		[action, mutation, trimmed]
	);
	if (actions.length === 0) {
		return null;
	}
	return (
		<form
			className="flex flex-col gap-2 sm:flex-row sm:items-end"
			onSubmit={onSubmit}
		>
			<div className="grid flex-1 gap-1.5">
				<Label htmlFor={nameId}>Player name</Label>
				<Input
					autoComplete="off"
					id={nameId}
					maxLength={32}
					onChange={onName}
					placeholder="Notch"
					spellCheck={false}
					value={name}
				/>
			</div>
			<div className="grid gap-1.5">
				<Label htmlFor={actionId}>Action</Label>
				<Select onValueChange={onAction} value={action}>
					<SelectTrigger className="w-full sm:w-48" id={actionId}>
						<SelectValue>
							{(value: PlayerAction) => PLAYER_ACTION_LABELS[value]}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{actions.map((item) => (
							<SelectItem key={item} value={item}>
								{PLAYER_ACTION_LABELS[item]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<Button disabled={!trimmed || mutation.isPending} type="submit">
				{mutation.isPending ? (
					<Loader2 className="animate-spin" />
				) : (
					<UserPlus />
				)}
				Apply
			</Button>
		</form>
	);
}

function OnlinePlayers() {
	const { server } = usePanel();
	const { connected } = useServerSocket();
	const query = useQuery({
		queryFn: () => api.players.list(server.id),
		queryKey: panelKeys.players(server.id),
		// Live `players` frames keep the list current while the socket is up.
		refetchInterval: connected ? false : REFETCH_MS,
		refetchIntervalInBackground: false,
	});
	const mutation = usePlayerAction();
	const [reasonFor, setReasonFor] = useState<
		(PendingReason & { player: Player }) | null
	>(null);
	const isSource = server.gameId === "tf2" || server.gameId === "cs2";
	const actions = rowActions(server.gameId);

	const onAction = useCallback(
		(player: Player, action: PlayerAction) => {
			if (DESTRUCTIVE_ACTIONS.has(action)) {
				setReasonFor({ action, name: player.name, player });
				return;
			}
			mutation.mutate(actionInput(server.gameId, action, player));
		},
		[mutation, server.gameId]
	);
	const cancelReason = useCallback(() => setReasonFor(null), []);
	const confirmReason = useCallback(
		(reason: string) => {
			if (!reasonFor) {
				return;
			}
			mutation.mutate(
				actionInput(server.gameId, reasonFor.action, reasonFor.player, reason),
				{ onSettled: () => setReasonFor(null) }
			);
		},
		[mutation, reasonFor, server.gameId]
	);
	const refetch = useCallback(() => query.refetch(), [query]);

	const snapshot = query.data;
	let body: React.ReactNode;
	if (query.isPending) {
		body = (
			<div className="space-y-2">
				<Skeleton className="h-9" />
				<Skeleton className="h-9" />
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load players: {errorMessage(query.error)}
			</p>
		);
	} else if (!snapshot?.supported) {
		body = (
			<p className="text-muted-foreground text-sm">
				The player list is available while the game is running.
			</p>
		);
	} else if (snapshot.players.length === 0) {
		body = (
			<Empty className="border border-dashed py-10">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<Users />
					</EmptyMedia>
					<EmptyTitle>Nobody's online</EmptyTitle>
					<EmptyDescription>
						{snapshot.online > 0
							? `${snapshot.online} player${snapshot.online === 1 ? " is" : "s are"} online, but the game doesn't report names.`
							: "Players show up here as soon as they join."}
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	} else {
		body = (
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Player</TableHead>
						{isSource ? (
							<>
								<TableHead className="hidden text-right sm:table-cell">
									Score
								</TableHead>
								<TableHead className="hidden text-right sm:table-cell">
									Time
								</TableHead>
							</>
						) : null}
						<TableHead className="hidden text-right md:table-cell">
							Ping
						</TableHead>
						<TableHead className="w-12">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{snapshot.players.map((player) => (
						<PlayerRow
							actions={actions}
							busy={mutation.isPending}
							isSource={isSource}
							key={`${player.name}-${player.userId ?? player.uuid ?? ""}`}
							onAction={onAction}
							player={player}
						/>
					))}
				</TableBody>
			</Table>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Online</CardTitle>
				<CardDescription>
					{snapshot?.supported
						? `${snapshot.online} of ${snapshot.max} players online`
						: "Live player list"}
				</CardDescription>
				<CardAction>
					<Button
						aria-label="Refresh players"
						disabled={query.isFetching}
						onClick={refetch}
						size="icon-sm"
						variant="ghost"
					>
						<RefreshCw
							className={query.isFetching ? "animate-spin" : undefined}
						/>
					</Button>
				</CardAction>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				{body}
				<AddPlayerForm />
			</CardContent>
			<PlayerReasonDialog
				busy={mutation.isPending}
				onCancel={cancelReason}
				onConfirm={confirmReason}
				pending={reasonFor}
			/>
		</Card>
	);
}

/** Players tab (F3): online players, actions and the ops/whitelist/ban lists. */
export function PlayersTab() {
	return (
		<PermissionGate permission="players">
			<AgentGate>
				<div className="grid gap-4">
					<OnlinePlayers />
					<PlayerLists />
				</div>
			</AgentGate>
		</PermissionGate>
	);
}
