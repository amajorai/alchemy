import type { GameServerDto } from "@alchemy/shared/api";
import { getPlan } from "@alchemy/shared/plans";
import type { PowerState } from "@alchemy/shared/protocol";
import { Ionicons } from "@expo/vector-icons";
import { Stack, useLocalSearchParams } from "expo-router";
import {
	Button,
	Card,
	cn,
	Spinner,
	Surface,
	useThemeColor,
	useToast,
} from "heroui-native";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	Pressable,
	RefreshControl,
	ScrollView,
	Text,
	View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ActionButton } from "@/components/action-button";
import { ConsoleView } from "@/components/console-view";
import { CopyAddress } from "@/components/copy-address";
import { StatsGrid } from "@/components/stats-grid";
import { PowerChip, StatusChip } from "@/components/status-chip";
import {
	type ServerAction,
	useServerActions,
} from "@/hooks/use-server-actions";
import { useServerSocket } from "@/hooks/use-server-socket";
import { api, canHibernate, canWake, errorMessage } from "@/lib/api";
import {
	formatRelative,
	gameName,
	isTransitional,
	locationLabel,
	planName,
} from "@/lib/format";

type Tab = "overview" | "console";

const POLL_MS = 8000;
const scrollContentStyle = { gap: 16, padding: 16 };
const flexOne = { flex: 1 };

function powerActionsFor(state: PowerState | null): ServerAction[] {
	switch (state) {
		case "running":
			return ["stop", "restart", "kill"];
		case "starting":
			return ["stop", "kill"];
		case "stopping":
			return ["kill"];
		case "installing":
			return [];
		default:
			return ["start"];
	}
}

function TabButton({
	active,
	label,
	onSelect,
	value,
}: {
	active: boolean;
	label: string;
	onSelect: (tab: Tab) => void;
	value: Tab;
}) {
	const press = useCallback(() => onSelect(value), [onSelect, value]);
	return (
		<Pressable
			accessibilityRole="tab"
			accessibilityState={{ selected: active }}
			className={cn(
				"flex-1 items-center rounded-md py-2",
				active ? "bg-background" : "bg-transparent"
			)}
			onPress={press}
		>
			<Text
				className={cn(
					"font-medium text-sm",
					active ? "text-foreground" : "text-muted"
				)}
			>
				{label}
			</Text>
		</Pressable>
	);
}

function DetailRow({ label, value }: { label: string; value: string }) {
	return (
		<View className="flex-row justify-between gap-4 py-1.5">
			<Text className="text-muted text-sm">{label}</Text>
			<Text className="shrink text-right text-foreground text-sm">{value}</Text>
		</View>
	);
}

function InstallProgress({
	install,
}: {
	install: { message: string; progress: number };
}) {
	const fraction =
		install.progress > 1 ? install.progress / 100 : install.progress;
	const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
	return (
		<View className="gap-1">
			<Text className="text-muted text-xs">
				{install.message} ({pct}%)
			</Text>
			<View className="h-1.5 overflow-hidden rounded-full bg-border">
				<View className="h-full bg-accent" style={{ width: `${pct}%` }} />
			</View>
		</View>
	);
}

function PowerSection({
	onRun,
	pending,
	powerState,
	server,
}: {
	onRun: (action: ServerAction) => void;
	pending: ServerAction | null;
	powerState: PowerState | null;
	server: GameServerDto;
}) {
	const active = server.status === "active";
	const powerActions = active ? powerActionsFor(powerState) : [];
	return (
		<View className="gap-2">
			<Text className="font-semibold text-foreground">Power</Text>
			{powerActions.length > 0 ? (
				<View className="flex-row flex-wrap gap-2">
					{powerActions.map((action) => (
						<ActionButton
							action={action}
							disabled={!server.agentConnected}
							key={action}
							onRun={onRun}
							pending={pending}
						/>
					))}
				</View>
			) : (
				<Text className="text-muted text-sm">
					{active
						? "Waiting for the game to finish installing."
						: "Power controls are available while the VM is online."}
				</Text>
			)}
			{canWake(server) ? (
				<ActionButton action="wake" onRun={onRun} pending={pending} />
			) : null}
			{canHibernate(server) ? (
				<ActionButton action="hibernate" onRun={onRun} pending={pending} />
			) : null}
			{server.status === "hibernated" ? (
				<Text className="text-muted text-xs">
					Hibernated servers keep their files and address. Waking recreates the
					VM in about a minute.
				</Text>
			) : null}
		</View>
	);
}

function Overview({
	onRefresh,
	onRun,
	pending,
	powerState,
	refreshing,
	server,
	socket,
}: {
	onRefresh: () => void;
	onRun: (action: ServerAction) => void;
	pending: ServerAction | null;
	powerState: PowerState | null;
	refreshing: boolean;
	server: GameServerDto;
	socket: ReturnType<typeof useServerSocket>;
}) {
	const accent = useThemeColor("accent");
	const plan = getPlan(server.planId);
	const active = server.status === "active";

	return (
		<ScrollView
			contentContainerStyle={scrollContentStyle}
			refreshControl={
				<RefreshControl
					colors={[accent]}
					onRefresh={onRefresh}
					refreshing={refreshing}
					tintColor={accent}
				/>
			}
		>
			<Card className="gap-3 p-4" variant="secondary">
				<View>
					<Text className="font-bold text-foreground text-xl">
						{server.name}
					</Text>
					<Text className="text-muted text-sm">{gameName(server.gameId)}</Text>
				</View>
				<View className="flex-row flex-wrap items-center gap-2">
					<StatusChip status={server.status} />
					{active && powerState ? <PowerChip state={powerState} /> : null}
					{active && !server.agentConnected ? (
						<Text className="text-danger text-xs">Agent offline</Text>
					) : null}
				</View>
				{server.statusMessage ? (
					<Text className="text-muted text-sm">{server.statusMessage}</Text>
				) : null}
				{socket.install && powerState === "installing" ? (
					<InstallProgress install={socket.install} />
				) : null}
				<View className="gap-1">
					<Text className="text-muted text-xs uppercase">Connect address</Text>
					<CopyAddress address={server.connectAddress} />
				</View>
			</Card>

			<PowerSection
				onRun={onRun}
				pending={pending}
				powerState={powerState}
				server={server}
			/>

			<View className="gap-2">
				<Text className="font-semibold text-foreground">Live stats</Text>
				<StatsGrid
					stats={active ? socket.stats : null}
					vcpu={plan?.vcpu ?? null}
				/>
			</View>

			<ServerDetails server={server} />
		</ScrollView>
	);
}

function ServerDetails({ server }: { server: GameServerDto }) {
	const plan = getPlan(server.planId);
	return (
		<Surface className="rounded-lg p-4" variant="secondary">
			<DetailRow label="Plan" value={planName(server.planId)} />
			{plan ? (
				<DetailRow
					label="Resources"
					value={`${plan.vcpu} vCPU · ${plan.memoryMb / 1024} GB RAM · ${plan.volumeGb} GB storage`}
				/>
			) : null}
			<DetailRow label="Location" value={locationLabel(server.location)} />
			<DetailRow
				label="Auto-hibernate"
				value={
					server.autoHibernate.enabled
						? `after ${server.autoHibernate.idleMinutes} min idle`
						: "off"
				}
			/>
			<DetailRow label="Billing" value={server.billing.mode} />
			<DetailRow label="Last seen" value={formatRelative(server.lastSeenAt)} />
			{server.ipv4 ? <DetailRow label="IPv4" value={server.ipv4} /> : null}
		</Surface>
	);
}

export default function ServerDetailScreen() {
	const params = useLocalSearchParams<{ id: string; name?: string }>();
	const id = typeof params.id === "string" ? params.id : "";
	const insets = useSafeAreaInsets();
	const { toast } = useToast();
	const muted = useThemeColor("muted");

	const [server, setServer] = useState<GameServerDto | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [tab, setTab] = useState<Tab>("overview");
	const controllerRef = useRef<AbortController | null>(null);

	const load = useCallback(
		async (mode: "initial" | "refresh" | "silent") => {
			if (!id) {
				return;
			}
			controllerRef.current?.abort();
			const controller = new AbortController();
			controllerRef.current = controller;
			if (mode === "refresh") {
				setRefreshing(true);
			}
			try {
				const next = await api.getServer(id, controller.signal);
				if (!controller.signal.aborted) {
					setServer(next);
					setLoadError(null);
				}
			} catch (error) {
				if (!controller.signal.aborted) {
					setLoadError(errorMessage(error));
				}
			} finally {
				if (mode === "refresh") {
					setRefreshing(false);
				}
			}
		},
		[id]
	);

	useEffect(() => {
		load("initial");
		return () => controllerRef.current?.abort();
	}, [load]);

	const socketEnabled = server !== null && server.status !== "deleted";
	const socket = useServerSocket(id, socketEnabled);

	// The socket pushes fresh DTOs; prefer them over the last REST snapshot.
	useEffect(() => {
		if (socket.server) {
			setServer(socket.server);
		}
	}, [socket.server]);

	// Poll while a provisioning transition is running and the socket is down.
	const transitional = server ? isTransitional(server.status) : false;
	useEffect(() => {
		if (!transitional || socket.connection === "open") {
			return;
		}
		const timer = setInterval(() => load("silent"), POLL_MS);
		return () => clearInterval(timer);
	}, [transitional, socket.connection, load]);

	useEffect(() => {
		if (socket.lastError) {
			toast.show({ label: socket.lastError, variant: "danger" });
		}
	}, [socket.lastError, toast]);

	const reloadSilently = useCallback(() => load("silent"), [load]);
	const { pending, run } = useServerActions(setServer, reloadSilently);
	const onRun = useCallback(
		(action: ServerAction) => {
			if (server) {
				run(server, action);
			}
		},
		[run, server]
	);
	const onRefresh = useCallback(() => load("refresh"), [load]);
	const retry = useCallback(() => load("initial"), [load]);

	const powerState = socket.powerState ?? server?.powerState ?? null;
	const canSend =
		server?.status === "active" &&
		server.agentConnected &&
		(powerState === "running" || powerState === "starting");

	const { appendLocal, sendCommand } = socket;
	const submitCommand = useCallback(
		async (command: string) => {
			appendLocal(`> ${command}`);
			if (sendCommand(command)) {
				return true;
			}
			try {
				await api.sendCommand(id, command);
				return true;
			} catch (error) {
				toast.show({
					description: errorMessage(error),
					label: "Command failed",
					variant: "danger",
				});
				return false;
			}
		},
		[appendLocal, sendCommand, id, toast]
	);

	const title = server?.name ?? params.name ?? "Server";

	if (!server) {
		return (
			<View className="flex-1 items-center justify-center gap-3 bg-background p-8">
				<Stack.Screen options={{ title }} />
				{loadError ? (
					<>
						<Ionicons color={muted} name="alert-circle-outline" size={40} />
						<Text className="text-center font-medium text-foreground">
							Couldn't load this server
						</Text>
						<Text className="text-center text-muted text-sm">{loadError}</Text>
						<Button onPress={retry} size="sm" variant="secondary">
							<Button.Label>Try again</Button.Label>
						</Button>
					</>
				) : (
					<Spinner />
				)}
			</View>
		);
	}

	return (
		<View
			className="flex-1 bg-background"
			style={{ paddingBottom: insets.bottom }}
		>
			<Stack.Screen options={{ title }} />
			<View className="mx-4 mt-3 flex-row rounded-lg bg-surface-secondary p-1">
				<TabButton
					active={tab === "overview"}
					label="Overview"
					onSelect={setTab}
					value="overview"
				/>
				<TabButton
					active={tab === "console"}
					label="Console"
					onSelect={setTab}
					value="console"
				/>
			</View>
			{tab === "overview" ? (
				<Overview
					onRefresh={onRefresh}
					onRun={onRun}
					pending={pending}
					powerState={powerState}
					refreshing={refreshing}
					server={server}
					socket={socket}
				/>
			) : (
				<KeyboardAvoidingView
					behavior="padding"
					keyboardVerticalOffset={100}
					style={flexOne}
				>
					<View className="flex-1 gap-3 p-4">
						{server.status === "active" ? null : (
							<Text className="text-muted text-sm">
								The console is live while the server is online. Current status:{" "}
								{server.status.replaceAll("_", " ")}.
							</Text>
						)}
						<ConsoleView
							canSend={canSend}
							connection={socket.connection}
							lines={socket.consoleLines}
							onClear={socket.clearConsole}
							onSubmit={submitCommand}
						/>
						{canSend ? null : (
							<View className="flex-row flex-wrap gap-2">
								{(server.status === "active"
									? powerActionsFor(powerState)
									: []
								).map((action) => (
									<ActionButton
										action={action}
										disabled={!server.agentConnected}
										key={action}
										onRun={onRun}
										pending={pending}
									/>
								))}
							</View>
						)}
					</View>
				</KeyboardAvoidingView>
			)}
		</View>
	);
}
