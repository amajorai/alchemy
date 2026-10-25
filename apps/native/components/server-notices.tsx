import type { GameServerDto } from "@alchemy/shared/api";
import type { PowerState } from "@alchemy/shared/protocol";
import { Ionicons } from "@expo/vector-icons";
import { openBrowserAsync } from "expo-web-browser";
import { Button, cn, useThemeColor, useToast } from "heroui-native";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";

import { errorMessage } from "@/lib/api";
import { crashSummaryView } from "@/lib/crashes";
import {
	publicStatusPath,
	publicStatusUrl,
	showAgentUpdateHint,
	type TrialInfo,
	trialBanner,
} from "@/lib/server-extras";
import { addressNotice, eulaNotice, serverPanelUrl } from "@/lib/v5";

import { ENV } from "../src/env";

const CLOCK_TICK_MS = 60_000;

/** `Date.now()`, refreshed once a minute so relative ages stay current. */
function useMinuteClock(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
		return () => clearInterval(timer);
	}, []);
	return now;
}

/** Free-trial banner (v4 F10): hours left, low hours, used up or pending deletion. */
export function TrialBanner({ trial }: { trial: TrialInfo }) {
	const view = trialBanner(trial);
	const danger = view.tone === "danger";
	const warning = view.tone === "warning";
	const color = useThemeColor(
		(danger && "danger") || (warning && "warning") || "muted"
	);
	return (
		<View
			accessibilityRole={danger || warning ? "alert" : "summary"}
			className={cn(
				"flex-row gap-3 rounded-md border p-3",
				(danger && "border-danger/40") ||
					(warning && "border-warning/40") ||
					"border-border"
			)}
		>
			<Ionicons color={color} name="gift-outline" size={18} />
			<View className="flex-1 gap-0.5">
				<Text
					className={cn(
						"font-medium text-sm",
						(danger && "text-danger") ||
							(warning && "text-warning") ||
							"text-foreground"
					)}
				>
					{view.title}
				</Text>
				<Text className="text-muted text-xs">{view.description}</Text>
			</View>
		</View>
	);
}

/**
 * Read-only crash summary (v7 P1): "Crashed 2 min ago: Out of memory"
 * while the game is crashed or for a few hours after the last crash. The
 * API sends `lastCrash` only to callers with `console.read`.
 */
export function CrashNotice({
	powerState,
	server,
}: {
	powerState: PowerState | null;
	server: Pick<GameServerDto, "id" | "lastCrash">;
}) {
	const { toast } = useToast();
	const danger = useThemeColor("danger");
	const now = useMinuteClock();
	const panelUrl = serverPanelUrl(server, ENV.EXPO_PUBLIC_WEB_URL);
	const openPanel = useCallback(async () => {
		if (!panelUrl) {
			return;
		}
		try {
			await openBrowserAsync(panelUrl);
		} catch (error) {
			toast.show({
				description: errorMessage(error),
				label: "Couldn't open the web panel",
				variant: "danger",
			});
		}
	}, [panelUrl, toast]);
	const view = crashSummaryView(server, powerState, now);
	if (!view) {
		return null;
	}
	return (
		<View
			accessibilityLabel={view.accessibilityLabel}
			accessibilityRole="alert"
			className="gap-2 rounded-md border border-danger/40 p-3"
		>
			<View className="flex-row gap-3">
				<Ionicons color={danger} name="warning-outline" size={18} />
				<View className="flex-1 gap-0.5">
					<Text className="font-medium text-danger text-sm">{view.title}</Text>
					<Text className="text-muted text-xs">{view.detail}</Text>
				</View>
			</View>
			{panelUrl ? (
				<View className="flex-row flex-wrap gap-2">
					<Button onPress={openPanel} size="sm" variant="secondary">
						<Button.Label>Open in web panel</Button.Label>
					</Button>
				</View>
			) : null}
		</View>
	);
}

/** "Update available" hint when the server's agent build is outdated (v4 F4). */
export function AgentUpdateHint({
	server,
}: {
	server: Pick<GameServerDto, "agentOutdated" | "status">;
}) {
	const muted = useThemeColor("muted");
	if (!showAgentUpdateHint(server)) {
		return null;
	}
	return (
		<View className="flex-row gap-3 rounded-md border border-border p-3">
			<Ionicons color={muted} name="refresh-circle-outline" size={18} />
			<View className="flex-1 gap-0.5">
				<Text className="font-medium text-foreground text-sm">
					Server software update available
				</Text>
				<Text className="text-muted text-xs">
					Some newer features need it. Redeploy from Settings in the web panel,
					or it updates on the next wake.
				</Text>
			</View>
		</View>
	);
}

/** Link to the server's public status page (v4 F12), shown once it is published. */
export function PublicStatusLink({
	server,
}: {
	server: Pick<GameServerDto, "publicStatus" | "subdomain">;
}) {
	const { toast } = useToast();
	const accent = useThemeColor("accent");
	const path = publicStatusPath(server);
	const url = publicStatusUrl(server, ENV.EXPO_PUBLIC_WEB_URL);
	const open = useCallback(async () => {
		if (!url) {
			return;
		}
		try {
			await openBrowserAsync(url);
		} catch (error) {
			toast.show({
				description: errorMessage(error),
				label: "Couldn't open the status page",
				variant: "danger",
			});
		}
	}, [toast, url]);
	if (!path) {
		return null;
	}
	if (!url) {
		return (
			<View className="flex-row justify-between gap-4 py-1.5">
				<Text className="text-muted text-sm">Public page</Text>
				<Text className="shrink text-right text-foreground text-sm">
					{path}
				</Text>
			</View>
		);
	}
	return (
		<Pressable
			accessibilityHint="Opens the public status page in the browser"
			accessibilityLabel="Public status page"
			accessibilityRole="link"
			className="flex-row items-center justify-between gap-4 py-1.5 active:opacity-70"
			onPress={open}
		>
			<Text className="text-muted text-sm">Public page</Text>
			<View className="shrink flex-row items-center gap-1">
				<Text
					className="shrink text-right text-accent text-sm"
					numberOfLines={1}
				>
					{path}
				</Text>
				<Ionicons color={accent} name="open-outline" size={14} />
			</View>
		</Pressable>
	);
}

/** "The address may change when the server wakes" without a static IP (v5 B2). */
export function AddressNotice({
	server,
}: {
	server: Pick<GameServerDto, "staticIp" | "trial">;
}) {
	const muted = useThemeColor("muted");
	const notice = addressNotice(server);
	if (!notice) {
		return null;
	}
	return (
		<View className="flex-row items-start gap-2">
			<Ionicons color={muted} name="information-circle-outline" size={14} />
			<Text className="flex-1 text-muted text-xs">{notice}</Text>
		</View>
	);
}

/**
 * Minecraft EULA prompt (v5 B7): the server cannot start until its owner
 * accepts the EULA, which happens in the web panel.
 */
export function EulaNotice({
	server,
}: {
	server: Pick<GameServerDto, "eula" | "id">;
}) {
	const { toast } = useToast();
	const warning = useThemeColor("warning");
	const view = eulaNotice(server);
	const panelUrl = serverPanelUrl(server, ENV.EXPO_PUBLIC_WEB_URL);
	const open = useCallback(
		async (url: string, failure: string) => {
			try {
				await openBrowserAsync(url);
			} catch (error) {
				toast.show({
					description: errorMessage(error),
					label: failure,
					variant: "danger",
				});
			}
		},
		[toast]
	);
	const openPanel = useCallback(() => {
		if (panelUrl) {
			open(panelUrl, "Couldn't open the web panel");
		}
	}, [open, panelUrl]);
	const eulaUrl = view?.eulaUrl;
	const openEula = useCallback(() => {
		if (eulaUrl) {
			open(eulaUrl, "Couldn't open the EULA");
		}
	}, [eulaUrl, open]);
	if (!view) {
		return null;
	}
	return (
		<View
			accessibilityRole="alert"
			className="gap-2 rounded-md border border-warning/40 p-3"
		>
			<View className="flex-row gap-3">
				<Ionicons color={warning} name="document-text-outline" size={18} />
				<View className="flex-1 gap-0.5">
					<Text className="font-medium text-sm text-warning">{view.title}</Text>
					<Text className="text-muted text-xs">{view.message}</Text>
				</View>
			</View>
			<View className="flex-row flex-wrap gap-2">
				{panelUrl ? (
					<Button onPress={openPanel} size="sm" variant="primary">
						<Button.Label>Accept in web panel</Button.Label>
					</Button>
				) : null}
				<Button onPress={openEula} size="sm" variant="secondary">
					<Button.Label>Read the EULA</Button.Label>
				</Button>
			</View>
		</View>
	);
}
