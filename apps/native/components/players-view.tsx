import type { GameServerDto } from "@alchemy/shared/api";
import type { GameId } from "@alchemy/shared/games";
import {
	PLAYER_ACTIONS,
	type Player,
	type PlayerActionInput,
	type PlayersSnapshot,
} from "@alchemy/shared/players";
import { Ionicons } from "@expo/vector-icons";
import {
	Button,
	Spinner,
	Surface,
	useThemeColor,
	useToast,
} from "heroui-native";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	Alert,
	FlatList,
	type ListRenderItem,
	Platform,
	RefreshControl,
	Text,
	View,
} from "react-native";

import { api, errorMessage } from "@/lib/api";
import { formatUptime } from "@/lib/format";

/** Background refetch while the tab is open (the socket also pushes changes). */
const REFETCH_MS = 30_000;
const listContentStyle = { flexGrow: 1, gap: 8, padding: 16 };

const SOURCE_LABEL: Record<PlayersSnapshot["source"], string> = {
	a2s: "Steam query",
	console: "console",
	none: "unavailable",
	rcon: "RCON",
};

function playerKey(player: Player): string {
	return `${player.userId ?? ""}:${player.steamId ?? ""}:${player.uuid ?? ""}:${player.name}`;
}

/** Kick target for a player: Source prefers userid/SteamID, Minecraft uses the name. */
export function kickInput(gameId: GameId, player: Player): PlayerActionInput {
	const isSource = gameId === "tf2" || gameId === "cs2";
	if (isSource && player.userId !== null) {
		return { action: "kick", userId: player.userId };
	}
	if (isSource && player.steamId) {
		return { action: "kick", steamId: player.steamId };
	}
	return { action: "kick", name: player.name };
}

function playerDetail(player: Player): string {
	const parts: string[] = [];
	if (player.score !== null) {
		parts.push(`score ${player.score}`);
	}
	if (player.durationSeconds !== null) {
		parts.push(formatUptime(player.durationSeconds));
	}
	if (player.pingMs !== null) {
		parts.push(`${player.pingMs} ms`);
	}
	if (player.steamId) {
		parts.push(player.steamId);
	}
	return parts.join(" · ");
}

function confirmKick(name: string): Promise<boolean> {
	const title = `Kick ${name}?`;
	const message = "They can rejoin unless they are banned.";
	if (Platform.OS === "web") {
		// biome-ignore lint/suspicious/noAlert: react-native-web has no Alert buttons
		return Promise.resolve(globalThis.confirm(`${title}\n\n${message}`));
	}
	return new Promise((resolve) => {
		Alert.alert(title, message, [
			{ onPress: () => resolve(false), style: "cancel", text: "Cancel" },
			{ onPress: () => resolve(true), style: "destructive", text: "Kick" },
		]);
	});
}

/** Newest of the REST snapshot and the one pushed over the socket. */
function newest(
	a: PlayersSnapshot | null,
	b: PlayersSnapshot | null
): PlayersSnapshot | null {
	if (!(a && b)) {
		return a ?? b;
	}
	return b.fetchedAt > a.fetchedAt ? b : a;
}

function PlayerRow({
	canKick,
	kicking,
	onKick,
	player,
}: {
	canKick: boolean;
	kicking: boolean;
	onKick: (player: Player) => void;
	player: Player;
}) {
	const kick = useCallback(() => onKick(player), [onKick, player]);
	const detail = playerDetail(player);
	return (
		<Surface
			className="flex-row items-center gap-3 rounded-lg p-3"
			variant="secondary"
		>
			<View className="h-8 w-8 items-center justify-center rounded-full bg-border">
				<Text className="font-semibold text-foreground text-sm">
					{player.name.slice(0, 1).toUpperCase() || "?"}
				</Text>
			</View>
			<View className="flex-1">
				<Text className="font-medium text-foreground" numberOfLines={1}>
					{player.name || "(connecting)"}
				</Text>
				{detail ? (
					<Text className="text-muted text-xs" numberOfLines={1}>
						{detail}
					</Text>
				) : null}
			</View>
			{canKick ? (
				<Button
					accessibilityLabel={`Kick ${player.name}`}
					isDisabled={kicking || player.name === ""}
					onPress={kick}
					size="sm"
					variant="danger-soft"
				>
					{kicking ? (
						<Spinner color="default" size="sm" />
					) : (
						<Button.Label>Kick</Button.Label>
					)}
				</Button>
			) : null}
		</Surface>
	);
}

/**
 * Online players (F3): `GET /players` on open, every 30 s and on pull to
 * refresh, merged with the `players` frames pushed over the socket. Each
 * player can be kicked (through the API, which runs the game's console
 * command).
 */
export function PlayersView({
	pushed,
	server,
}: {
	pushed: PlayersSnapshot | null;
	server: GameServerDto;
}) {
	const { toast } = useToast();
	const accent = useThemeColor("accent");
	const muted = useThemeColor("muted");
	const [fetched, setFetched] = useState<PlayersSnapshot | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [kicking, setKicking] = useState<string | null>(null);
	const controllerRef = useRef<AbortController | null>(null);
	const serverId = server.id;
	const canKick = PLAYER_ACTIONS[server.gameId].includes("kick");

	const load = useCallback(
		async (mode: "initial" | "refresh" | "silent") => {
			controllerRef.current?.abort();
			const controller = new AbortController();
			controllerRef.current = controller;
			if (mode === "refresh") {
				setRefreshing(true);
			}
			try {
				const snapshot = await api.getPlayers(serverId, controller.signal);
				if (!controller.signal.aborted) {
					setFetched(snapshot);
					setError(null);
				}
			} catch (err) {
				if (!controller.signal.aborted) {
					setError(errorMessage(err));
				}
			} finally {
				if (!controller.signal.aborted) {
					setLoading(false);
					setRefreshing(false);
				}
			}
		},
		[serverId]
	);

	useEffect(() => {
		load("initial");
		const timer = setInterval(() => load("silent"), REFETCH_MS);
		return () => {
			clearInterval(timer);
			controllerRef.current?.abort();
		};
	}, [load]);

	const onKick = useCallback(
		async (player: Player) => {
			if (kicking || !(await confirmKick(player.name))) {
				return;
			}
			const key = playerKey(player);
			setKicking(key);
			try {
				await api.playerAction(serverId, kickInput(server.gameId, player));
				toast.show({ label: `Kicked ${player.name}`, variant: "success" });
				load("silent");
			} catch (err) {
				toast.show({
					description: errorMessage(err),
					label: "Kick failed",
					variant: "danger",
				});
			} finally {
				setKicking(null);
			}
		},
		[kicking, load, server.gameId, serverId, toast]
	);

	const onRefresh = useCallback(() => load("refresh"), [load]);
	const snapshot = newest(fetched, pushed);

	const renderPlayer: ListRenderItem<Player> = useCallback(
		({ item }) => (
			<PlayerRow
				canKick={canKick}
				kicking={kicking === playerKey(item)}
				onKick={onKick}
				player={item}
			/>
		),
		[canKick, kicking, onKick]
	);

	if (loading && !snapshot) {
		return (
			<View className="flex-1 items-center justify-center gap-3 p-8">
				<Spinner />
			</View>
		);
	}

	let emptyTitle = "Nobody is online";
	let emptyBody = "Players show up here as soon as they join.";
	if (error && !snapshot) {
		emptyTitle = "Couldn't load players";
		emptyBody = error;
	} else if (snapshot && !snapshot.supported) {
		emptyTitle = "Player list unavailable";
		emptyBody =
			server.status === "active"
				? "The game isn't running, or it doesn't report its players yet."
				: "The player list is available while the server is online.";
	}

	return (
		<FlatList
			contentContainerStyle={listContentStyle}
			data={snapshot?.supported ? snapshot.players : []}
			keyExtractor={playerKey}
			ListEmptyComponent={
				<View className="flex-1 items-center justify-center gap-2 p-8">
					<Ionicons color={muted} name="people-outline" size={40} />
					<Text className="text-center font-medium text-foreground">
						{emptyTitle}
					</Text>
					<Text className="text-center text-muted text-sm">{emptyBody}</Text>
				</View>
			}
			ListHeaderComponent={
				snapshot?.supported ? (
					<View className="flex-row items-baseline justify-between pb-1">
						<Text className="font-semibold text-foreground">
							{snapshot.online} / {snapshot.max} online
						</Text>
						<Text className="text-muted text-xs">
							via {SOURCE_LABEL[snapshot.source]}
						</Text>
					</View>
				) : null
			}
			refreshControl={
				<RefreshControl
					colors={[accent]}
					onRefresh={onRefresh}
					refreshing={refreshing}
					tintColor={accent}
				/>
			}
			renderItem={renderPlayer}
		/>
	);
}
