import type { GameServerDto, PowerAction } from "@alchemy/shared/api";
import { ImpactFeedbackStyle, impactAsync } from "expo-haptics";
import { useToast } from "heroui-native";
import { useCallback, useState } from "react";
import { Alert, Platform } from "react-native";

import { api, errorMessage } from "@/lib/api";

export type ServerAction = PowerAction | "hibernate" | "wake";

const ACTION_COPY: Record<
	ServerAction,
	{ confirm?: string; done: string; label: string }
> = {
	hibernate: {
		confirm:
			"The VM is shut down and destroyed. Your files, address and backups are kept and you can wake it any time.",
		done: "Hibernating — this takes a minute",
		label: "Hibernate",
	},
	kill: {
		confirm:
			"Killing stops the game immediately without saving. Unsaved world data may be lost.",
		done: "Kill signal sent",
		label: "Kill",
	},
	restart: { done: "Restarting", label: "Restart" },
	start: { done: "Starting", label: "Start" },
	stop: {
		confirm: "Players will be disconnected.",
		done: "Stopping",
		label: "Stop",
	},
	wake: { done: "Waking — the VM is being recreated", label: "Wake" },
};

export function actionLabel(action: ServerAction): string {
	return ACTION_COPY[action].label;
}

function confirmAction(title: string, message: string): Promise<boolean> {
	if (Platform.OS === "web") {
		// biome-ignore lint/suspicious/noAlert: react-native-web has no Alert buttons
		return Promise.resolve(globalThis.confirm(`${title}\n\n${message}`));
	}
	return new Promise((resolve) => {
		Alert.alert(title, message, [
			{ onPress: () => resolve(false), style: "cancel", text: "Cancel" },
			{ onPress: () => resolve(true), style: "destructive", text: title },
		]);
	});
}

/**
 * Power / hibernate / wake actions with confirmation for destructive ones,
 * a per-action busy flag, haptics and toasts.
 */
export function useServerActions(
	onUpdated?: (server: GameServerDto) => void,
	onSettled?: () => void
) {
	const { toast } = useToast();
	const [pending, setPending] = useState<ServerAction | null>(null);

	const run = useCallback(
		async (server: GameServerDto, action: ServerAction) => {
			if (pending) {
				return;
			}
			const copy = ACTION_COPY[action];
			if (copy.confirm) {
				const ok = await confirmAction(
					`${copy.label} ${server.name}?`,
					copy.confirm
				);
				if (!ok) {
					return;
				}
			}
			setPending(action);
			if (Platform.OS !== "web") {
				impactAsync(ImpactFeedbackStyle.Medium);
			}
			try {
				if (action === "hibernate") {
					onUpdated?.(await api.hibernate(server.id));
				} else if (action === "wake") {
					onUpdated?.(await api.wake(server.id));
				} else {
					await api.power(server.id, action);
				}
				toast.show({ label: copy.done, variant: "success" });
			} catch (error) {
				toast.show({
					description: errorMessage(error),
					label: `${copy.label} failed`,
					variant: "danger",
				});
			} finally {
				setPending(null);
				onSettled?.();
			}
		},
		[pending, toast, onUpdated, onSettled]
	);

	return { pending, run };
}
