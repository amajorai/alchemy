import { Ionicons } from "@expo/vector-icons";
import { setStringAsync } from "expo-clipboard";
import { NotificationFeedbackType, notificationAsync } from "expo-haptics";
import { cn, useThemeColor, useToast } from "heroui-native";
import { useCallback } from "react";
import { Platform, Pressable, Text } from "react-native";

const MONO = Platform.select({ default: "monospace", ios: "Menlo" });

/** Tappable connect address that copies itself to the clipboard. */
export function CopyAddress({
	address,
	className,
}: {
	address: string | null;
	className?: string;
}) {
	const { toast } = useToast();
	const mutedColor = useThemeColor("muted");

	const copy = useCallback(async () => {
		if (!address) {
			return;
		}
		try {
			await setStringAsync(address);
			if (Platform.OS !== "web") {
				notificationAsync(NotificationFeedbackType.Success);
			}
			toast.show({ label: "Address copied", variant: "success" });
		} catch {
			toast.show({ label: "Could not copy address", variant: "danger" });
		}
	}, [address, toast]);

	if (!address) {
		return (
			<Text className={cn("text-muted text-sm", className)}>
				Address available once the server is online
			</Text>
		);
	}

	return (
		<Pressable
			accessibilityHint="Copies the address to the clipboard"
			accessibilityLabel={`Connect address ${address}`}
			className={cn(
				"flex-row items-center gap-2 self-start rounded-md border border-border px-2.5 py-1.5 active:opacity-70",
				className
			)}
			hitSlop={6}
			onPress={copy}
		>
			<Text
				className="text-foreground text-sm"
				numberOfLines={1}
				style={{ fontFamily: MONO }}
			>
				{address}
			</Text>
			<Ionicons color={mutedColor} name="copy-outline" size={14} />
		</Pressable>
	);
}
