import { type GameServerDto, hasStaticIp } from "@alchemy/shared/api";
import { getPlan } from "@alchemy/shared/plans";
import type { PowerState } from "@alchemy/shared/protocol";
import { Ionicons } from "@expo/vector-icons";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { openBrowserAsync } from "expo-web-browser";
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
import { BackupsSection } from "@/components/backups-section";
import { ConsoleView } from "@/components/console-view";
import { CopyAddress } from "@/components/copy-address";
import { DiskBanner } from "@/components/disk-banner";
import { JobsList } from "@/components/jobs-list";
import { PlanList } from "@/components/plan-list";
import { PlayersView } from "@/components/players-view";
import {
	AddressNotice,
	AgentUpdateHint,
	CrashNotice,
	EulaNotice,
	PublicStatusLink,
	TrialBanner,
} from "@/components/server-notices";
import { StatsGrid } from "@/components/stats-grid";
import {
	PowerChip,
	SharedChip,
	StatusChip,
	TrialChip,
} from "@/components/status-chip";
import {
	type ServerAction,
	useServerActions,
} from "@/hooks/use-server-actions";
import { useServerJobs } from "@/hooks/use-server-jobs";
import { useServerSocket } from "@/hooks/use-server-socket";
import { useWakerLocations } from "@/hooks/use-waker-locations";
import {
	api,
	autoWakeAvailable,
	can,
	canHibernate,
	canWake,
	errorMessage,
	isShared,
	wakesOnConnect,
} from "@/lib/api";
import { canManageBackups } from "@/lib/backups";
import { resolveDiskAlert } from "@/lib/disk";
import {
	formatRelative,
	gameName,
	isTransitional,
	locationLabel,
	planName,
} from "@/lib/format";
import type { JobRow } from "@/lib/jobs";
import { hibernatedAddressLine } from "@/lib/v5";

type Tab = "overview" | "console" | "players";

const TAB_LABELS: Record<Tab, string> = {
	console: "Console",
	overview: "Overview",
	players: "Players",
};

/** Tabs the user may open: Console needs console.read, Players needs players. */
function visibleTabs(server: GameServerDto): Tab[] {
	const tabs: Tab[] = ["overview"];
	if (can(server, "console.read")) {
		tabs.push("console");
	}
	if (can(server, "players")) {
		tabs.push("players");
	}
	return tabs;
}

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
	onSelect,
	value,
}: {
	active: boolean;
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
				{TAB_LABELS[value]}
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
	const wakerLocations = useWakerLocations();
	const wakes = wakesOnConnect(server, wakerLocations);
	const active = server.status === "active";
	const powerActions = active ? powerActionsFor(powerState) : [];
	if (!can(server, "power")) {
		return (
			<View className="gap-2">
				<Text className="font-semibold text-foreground">Power</Text>
				<Text className="text-muted text-sm">
					{wakes
						? "This server wakes automatically when a player joins. Ask the owner for the Power permission to control it here."
						: "Ask the owner for the Power permission to start, stop, hibernate or wake this server."}
				</Text>
			</View>
		);
	}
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
					{wakes ? "Wakes automatically when a player joins. " : ""}
					{hibernatedAddressLine(server)} Waking recreates the VM, which takes a
					minute or more.
				</Text>
			) : null}
		</View>
	);
}

function Overview({
	jobs,
	onRefresh,
	onRun,
	pending,
	powerState,
	refreshing,
	server,
	socket,
}: {
	jobs: JobRow[];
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
	const diskAlert = active ? resolveDiskAlert(socket.disk, socket.stats) : null;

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
					{isShared(server) ? <SharedChip /> : null}
					<TrialChip server={server} />
					{active && !server.agentConnected ? (
						<Text className="text-danger text-xs">Agent offline</Text>
					) : null}
				</View>
				{server.statusMessage ? (
					<Text className="text-muted text-sm">{server.statusMessage}</Text>
				) : null}
				<CrashNotice powerState={powerState} server={server} />
				{server.trial ? <TrialBanner trial={server.trial} /> : null}
				<EulaNotice server={server} />
				{can(server, "power") ? <AgentUpdateHint server={server} /> : null}
				{diskAlert ? <DiskBanner alert={diskAlert} /> : null}
				{socket.install && powerState === "installing" ? (
					<InstallProgress install={socket.install} />
				) : null}
				{server.pendingPlanId ? (
					<View className="rounded-md border border-warning/40 p-3">
						<Text className="text-sm text-warning">
							Changing plan to {planName(server.pendingPlanId)}… The server
							restarts on the new plan in a few minutes.
						</Text>
					</View>
				) : null}
				{server.status === "pending_payment" && can(server, "billing") ? (
					<CompletePayment onReturn={onRefresh} server={server} />
				) : null}
				<View className="gap-1">
					<Text className="text-muted text-xs uppercase">Connect address</Text>
					<CopyAddress address={server.connectAddress} />
					<AddressNotice server={server} />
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

			<JobsList jobs={jobs} />

			{canManageBackups(server) && server.status !== "deleted" ? (
				<BackupsSection
					powerState={powerState}
					server={server}
					version={socket.backupsVersion}
				/>
			) : null}

			<ServerDetails server={server} />

			{can(server, "billing") ? <PlansSection server={server} /> : null}
		</ScrollView>
	);
}

/** Reopens the Polar checkout of a server awaiting payment (F7c). */
function CompletePayment({
	onReturn,
	server,
}: {
	onReturn: () => void;
	server: GameServerDto;
}) {
	const { toast } = useToast();
	const [opening, setOpening] = useState(false);
	const open = useCallback(async () => {
		setOpening(true);
		try {
			const { checkoutUrl } = await api.checkout(server.id);
			await openBrowserAsync(checkoutUrl);
			onReturn();
		} catch (error) {
			toast.show({
				description: errorMessage(error),
				label: "Couldn't open checkout",
				variant: "danger",
			});
		} finally {
			setOpening(false);
		}
	}, [onReturn, server.id, toast]);
	return (
		<Button isDisabled={opening} onPress={open} size="sm" variant="primary">
			{opening ? (
				<Spinner color="default" size="sm" />
			) : (
				<Button.Label>Complete payment</Button.Label>
			)}
		</Button>
	);
}

/** Static IP row (v5 B2): absent `staticIp` = a pre-v5 server with a Floating IP. */
function staticIpLabel(server: GameServerDto): string {
	if (hasStaticIp(server)) {
		return "on";
	}
	return server.trial ? "not available on free servers" : "off";
}

/** Auto-wake row: only promise a wake where the location runs a waker (F1). */
function autoWakeLabel(
	server: GameServerDto,
	wakerLocations: readonly string[] | undefined
): string {
	if (!server.autoWake?.enabled) {
		return "off";
	}
	if (!hasStaticIp(server)) {
		return "needs the Static IP add-on";
	}
	if (autoWakeAvailable(server, wakerLocations)) {
		return "when a player joins";
	}
	return wakerLocations === undefined
		? "checking…"
		: "unavailable in this region";
}

function ServerDetails({ server }: { server: GameServerDto }) {
	const plan = getPlan(server.planId);
	const wakerLocations = useWakerLocations();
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
			<DetailRow label="Static IP" value={staticIpLabel(server)} />
			<DetailRow
				label="Auto-hibernate"
				value={
					server.autoHibernate.enabled
						? `after ${server.autoHibernate.idleMinutes} min idle`
						: "off"
				}
			/>
			<DetailRow
				label="Auto-wake"
				value={autoWakeLabel(server, wakerLocations)}
			/>
			{can(server, "billing") ? (
				<DetailRow
					label="Billing"
					value={server.trial ? "free trial" : server.billing.mode}
				/>
			) : null}
			<DetailRow
				label="Your access"
				value={isShared(server) ? "Shared with you" : "Owner"}
			/>
			<DetailRow label="Last seen" value={formatRelative(server.lastSeenAt)} />
			{server.ipv4 ? <DetailRow label="IPv4" value={server.ipv4} /> : null}
			<PublicStatusLink server={server} />
		</Surface>
	);
}

/** Plans for this game in price order, current and recommended marked (v3 U1). */
function PlansSection({ server }: { server: GameServerDto }) {
	return (
		<View className="gap-2">
			<Text className="font-semibold text-foreground">Plans</Text>
			<PlanList
				currentPlanId={server.planId}
				gameId={server.gameId}
				mode={server.billing.mode}
			/>
			<Text className="text-muted text-xs">
				Change the plan from Settings in the web panel. The server restarts on
				the new plan in a few minutes. Retired plans keep running for existing
				servers but can't be chosen again.
			</Text>
		</View>
	);
}

function LoadingScreen({
	error,
	onRetry,
	title,
}: {
	error: string | null;
	onRetry: () => void;
	title: string;
}) {
	const muted = useThemeColor("muted");
	return (
		<View className="flex-1 items-center justify-center gap-3 bg-background p-8">
			<Stack.Screen options={{ title }} />
			{error ? (
				<>
					<Ionicons color={muted} name="alert-circle-outline" size={40} />
					<Text className="text-center font-medium text-foreground">
						Couldn't load this server
					</Text>
					<Text className="text-center text-muted text-sm">{error}</Text>
					<Button onPress={onRetry} size="sm" variant="secondary">
						<Button.Label>Try again</Button.Label>
					</Button>
				</>
			) : (
				<Spinner />
			)}
		</View>
	);
}

/** Live console; the input needs `console.write`, the power fallbacks `power`. */
function ConsoleTab({
	onRun,
	pending,
	powerState,
	server,
	socket,
}: {
	onRun: (action: ServerAction) => void;
	pending: ServerAction | null;
	powerState: PowerState | null;
	server: GameServerDto;
	socket: ReturnType<typeof useServerSocket>;
}) {
	const { toast } = useToast();
	const mayWrite = can(server, "console.write");
	const active = server.status === "active";
	const canSend =
		mayWrite &&
		active &&
		server.agentConnected &&
		(powerState === "running" || powerState === "starting");
	const fallbackActions =
		active && can(server, "power") ? powerActionsFor(powerState) : [];

	const { appendLocal, sendCommand } = socket;
	const serverId = server.id;
	const submitCommand = useCallback(
		async (command: string) => {
			appendLocal(`> ${command}`);
			if (sendCommand(command)) {
				return true;
			}
			try {
				await api.sendCommand(serverId, command);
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
		[appendLocal, sendCommand, serverId, toast]
	);

	return (
		<KeyboardAvoidingView
			behavior="padding"
			keyboardVerticalOffset={100}
			style={flexOne}
		>
			<View className="flex-1 gap-3 p-4">
				{active ? null : (
					<Text className="text-muted text-sm">
						The console is live while the server is online. Current status:{" "}
						{server.status.replaceAll("_", " ")}.
					</Text>
				)}
				<ConsoleView
					canSend={canSend}
					connection={socket.connection}
					disabledPlaceholder={
						mayWrite
							? "Server is not running"
							: "You can view the console but not run commands"
					}
					lines={socket.consoleLines}
					onClear={socket.clearConsole}
					onSubmit={submitCommand}
				/>
				{canSend || fallbackActions.length === 0 ? null : (
					<View className="flex-row flex-wrap gap-2">
						{fallbackActions.map((action) => (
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
	);
}

export default function ServerDetailScreen() {
	const params = useLocalSearchParams<{ id: string; name?: string }>();
	const id = typeof params.id === "string" ? params.id : "";
	const insets = useSafeAreaInsets();
	const { toast } = useToast();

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
	const jobs = useServerJobs(
		socketEnabled ? id : "",
		server?.status ?? null,
		socket.jobsVersion
	);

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

	// The owner removed our membership: leave the screen (F5).
	useEffect(() => {
		if (!socket.accessRevoked) {
			return;
		}
		toast.show({ label: "Your access was removed", variant: "danger" });
		if (router.canGoBack()) {
			router.back();
		} else {
			router.replace("/");
		}
	}, [socket.accessRevoked, toast]);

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
	const title = server?.name ?? params.name ?? "Server";

	if (!server) {
		return <LoadingScreen error={loadError} onRetry={retry} title={title} />;
	}

	const tabs = visibleTabs(server);
	// A tab can disappear when the owner changes our permissions.
	const currentTab = tabs.includes(tab) ? tab : "overview";

	return (
		<View
			className="flex-1 bg-background"
			style={{ paddingBottom: insets.bottom }}
		>
			<Stack.Screen options={{ title }} />
			{tabs.length > 1 ? (
				<View className="mx-4 mt-3 flex-row rounded-lg bg-surface-secondary p-1">
					{tabs.map((value) => (
						<TabButton
							active={currentTab === value}
							key={value}
							onSelect={setTab}
							value={value}
						/>
					))}
				</View>
			) : null}
			{currentTab === "players" ? (
				<PlayersView pushed={socket.players} server={server} />
			) : null}
			{currentTab === "overview" ? (
				<Overview
					jobs={jobs.rows}
					onRefresh={onRefresh}
					onRun={onRun}
					pending={pending}
					powerState={powerState}
					refreshing={refreshing}
					server={server}
					socket={socket}
				/>
			) : null}
			{currentTab === "console" ? (
				<ConsoleTab
					onRun={onRun}
					pending={pending}
					powerState={powerState}
					server={server}
					socket={socket}
				/>
			) : null}
		</View>
	);
}
