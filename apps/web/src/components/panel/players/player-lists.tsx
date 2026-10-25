"use client";

import type { PlayerListsResponse } from "@alchemy/shared/api";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@alchemy/ui/components/tabs";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Undo2 } from "lucide-react";
import { useCallback } from "react";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	inverseListAction,
	listEntryInput,
	PLAYER_ACTION_LABELS,
} from "@/lib/panel/players";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";
import { usePlayerAction } from "./use-player-action";

type PlayerList = PlayerListsResponse["lists"][number];
type ListEntry = PlayerList["entries"][number];

function EntryRow({ listKey, entry }: { listKey: string; entry: ListEntry }) {
	const { server } = usePanel();
	const mutation = usePlayerAction();
	const input = listEntryInput(server.gameId, listKey, entry);
	const action = inverseListAction(server.gameId, listKey);
	const onClick = useCallback(() => {
		if (input) {
			mutation.mutate(input);
		}
	}, [input, mutation]);
	return (
		<li className="flex items-center gap-3 py-2">
			<div className="min-w-0 flex-1">
				<p className="truncate font-medium text-sm">{entry.name}</p>
				{entry.uuid || entry.detail ? (
					<p className="truncate text-muted-foreground text-xs">
						{[entry.detail, entry.uuid].filter(Boolean).join(" · ")}
					</p>
				) : null}
			</div>
			{input && action ? (
				<Button
					disabled={mutation.isPending}
					onClick={onClick}
					size="xs"
					variant="outline"
				>
					{mutation.isPending ? (
						<Loader2 className="animate-spin" />
					) : (
						<Undo2 />
					)}
					{PLAYER_ACTION_LABELS[action]}
				</Button>
			) : null}
		</li>
	);
}

function ListPanel({ list }: { list: PlayerList }) {
	if (list.entries.length === 0) {
		return (
			<p className="py-6 text-center text-muted-foreground text-sm">
				<code className="font-mono">{list.path}</code> is empty.
			</p>
		);
	}
	return (
		<ul className="divide-y">
			{list.entries.map((entry) => (
				<EntryRow
					entry={entry}
					key={`${entry.name}-${entry.uuid ?? ""}`}
					listKey={list.key}
				/>
			))}
		</ul>
	);
}

/** Read-only list files (ops, whitelist, bans) with the inverse action per entry. */
export function PlayerLists() {
	const { server } = usePanel();
	const query = useQuery({
		queryFn: () => api.players.lists(server.id),
		queryKey: panelKeys.playerLists(server.id),
		refetchInterval: 60_000,
	});
	const lists = query.data?.lists ?? [];

	let body: React.ReactNode;
	if (query.isPending) {
		body = <Skeleton className="h-32" />;
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't read the list files: {errorMessage(query.error)}
			</p>
		);
	} else if (lists.length === 0) {
		body = (
			<p className="text-muted-foreground text-sm">
				This game has no player list files.
			</p>
		);
	} else {
		body = (
			<Tabs defaultValue={lists[0]?.key}>
				<TabsList className="max-w-full overflow-x-auto">
					{lists.map((list) => (
						<TabsTrigger key={list.key} value={list.key}>
							{list.label}
							<span className="text-muted-foreground text-xs tabular-nums">
								{list.entries.length}
							</span>
						</TabsTrigger>
					))}
				</TabsList>
				{lists.map((list) => (
					<TabsContent key={list.key} value={list.key}>
						<ListPanel list={list} />
					</TabsContent>
				))}
			</Tabs>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Lists</CardTitle>
				<CardDescription>
					Operators, whitelist and bans as stored in the server's files.
				</CardDescription>
			</CardHeader>
			<CardContent className="py-4">{body}</CardContent>
		</Card>
	);
}
