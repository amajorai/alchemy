import type { GameServerDto } from "@alchemy/shared/api";
import { Ionicons } from "@expo/vector-icons";
import { openBrowserAsync } from "expo-web-browser";
import { cn, useThemeColor, useToast } from "heroui-native";
import { useCallback } from "react";
import { Pressable, Text, View } from "react-native";

import { errorMessage } from "@/lib/api";
import {
	publicStatusPath,
	publicStatusUrl,
	showAgentUpdateHint,
	type TrialInfo,
	trialBanner,
} from "@/lib/server-extras";

import { ENV } from "../src/env";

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
