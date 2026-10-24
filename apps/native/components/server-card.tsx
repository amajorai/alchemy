import type { GameServerDto } from "@alchemy/shared/api";
import { Ionicons } from "@expo/vector-icons";
import { Card, useThemeColor } from "heroui-native";
import { Pressable, Text, View } from "react-native";

import { CopyAddress } from "@/components/copy-address";
import {
	PowerChip,
	SharedChip,
	StatusChip,
	TrialChip,
} from "@/components/status-chip";
import { useWakerLocations } from "@/hooks/use-waker-locations";
import { isShared, wakesOnConnect } from "@/lib/api";
import {
	gameShortName,
	locationLabel,
	planName,
	statusMeta,
} from "@/lib/format";
import { trialChip } from "@/lib/server-extras";

function serverCardLabel(server: GameServerDto, shared: boolean): string {
	const parts = [server.name, statusMeta(server.status).label];
	if (shared) {
		parts.push("shared with you");
	}
	const trial = trialChip(server);
	if (trial) {
		parts.push(trial.accessibilityLabel);
	}
	return parts.join(", ");
}

export function ServerCard({
	onPress,
	server,
}: {
	onPress: () => void;
	server: GameServerDto;
}) {
	const mutedColor = useThemeColor("muted");
	const wakerLocations = useWakerLocations();
	const showPower = server.status === "active" && server.powerState !== null;
	const shared = isShared(server);
	const pendingPlan = server.pendingPlanId ?? null;

	return (
		<Pressable
			accessibilityLabel={serverCardLabel(server, shared)}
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
					{shared ? <SharedChip /> : null}
					<TrialChip server={server} />
					{server.status === "active" && !server.agentConnected ? (
						<Text className="text-danger text-xs">Agent offline</Text>
					) : null}
				</View>
				{wakesOnConnect(server, wakerLocations) ? (
					<Text className="text-muted text-xs">Wakes on join</Text>
				) : null}
				{pendingPlan ? (
					<Text className="text-warning text-xs">
						Changing plan to {planName(pendingPlan)}…
					</Text>
				) : null}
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
