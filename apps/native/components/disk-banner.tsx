import { Ionicons } from "@expo/vector-icons";
import { cn, useThemeColor } from "heroui-native";
import { Text, View } from "react-native";

import { type DiskAlert, diskAlertCopy } from "@/lib/disk";

/** Low-disk warning (v3 H9) driven by the `disk` WS frame, or stats for older agents. */
export function DiskBanner({ alert }: { alert: DiskAlert }) {
	const copy = diskAlertCopy(alert);
	const danger = copy.tone === "danger";
	const color = useThemeColor(danger ? "danger" : "warning");
	return (
		<View
			accessibilityLiveRegion="polite"
			accessibilityRole="alert"
			className={cn(
				"flex-row gap-3 rounded-md border p-3",
				danger ? "border-danger/40" : "border-warning/40"
			)}
		>
			<Ionicons color={color} name="warning-outline" size={18} />
			<View className="flex-1 gap-0.5">
				<Text
					className={cn(
						"font-medium text-sm",
						danger ? "text-danger" : "text-warning"
					)}
				>
					{copy.title}
				</Text>
				<Text className="text-muted text-xs">{copy.message}</Text>
			</View>
		</View>
	);
}
