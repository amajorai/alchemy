import type { GameServerDto } from "@alchemy/shared/api";
import { Ionicons } from "@expo/vector-icons";
import { Card, useThemeColor } from "heroui-native";
import { Pressable, Text, View } from "react-native";

import { CopyAddress } from "@/components/copy-address";
import { PowerChip, StatusChip } from "@/components/status-chip";
import {
	gameShortName,
	locationLabel,
	planName,
	statusMeta,
} from "@/lib/format";

export function ServerCard({
	onPress,
	server,
}: {
	onPress: () => void;
	server: GameServerDto;
}) {
	const mutedColor = useThemeColor("muted");
	const showPower = server.status === "active" && server.powerState !== null;

	return (
		<Pressable
			accessibilityLabel={`${server.name}, ${statusMeta(server.status).label}`}
			accessibilityRole="button"
			className="active:opacity-80"
			onPress={onPress}
		>
			<Card className="gap-3 p-4" variant="secondary">
				<View className="flex-row items-start justify-between gap-3">
					<View className="flex-1">
						<Text
							className="font-semibold text-base text-foreground"
							numberOfLines={1}
						>
							{server.name}
						</Text>
						<Text className="mt-0.5 text-muted text-xs" numberOfLines={1}>
							{gameShortName(server.gameId)} · {planName(server.planId)} ·{" "}
							{locationLabel(server.location)}
						</Text>
					</View>
					<Ionicons color={mutedColor} name="chevron-forward" size={18} />
				</View>
				<View className="flex-row flex-wrap items-center gap-2">
					<StatusChip status={server.status} />
					{showPower && server.powerState ? (
						<PowerChip state={server.powerState} />
					) : null}
					{server.status === "active" && !server.agentConnected ? (
						<Text className="text-danger text-xs">Agent offline</Text>
					) : null}
				</View>
				{server.statusMessage && server.status !== "active" ? (
					<Text className="text-muted text-xs" numberOfLines={2}>
						{server.statusMessage}
					</Text>
				) : null}
				<CopyAddress address={server.connectAddress} />
			</Card>
		</Pressable>
	);
}
