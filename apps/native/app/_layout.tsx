import "@/polyfills";
import "@/global.css";
import { Stack } from "expo-router";
import { HeroUINativeProvider, useThemeColor } from "heroui-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";

import { AppThemeProvider } from "@/contexts/app-theme-context";

export const unstable_settings = {
	anchor: "(drawer)",
};

const rootStyle = { flex: 1 };

function StackLayout() {
	const foreground = useThemeColor("foreground");
	const background = useThemeColor("background");

	return (
		<Stack
			screenOptions={{
				contentStyle: { backgroundColor: background },
				headerStyle: { backgroundColor: background },
				headerTintColor: foreground,
				headerTitleStyle: { color: foreground, fontWeight: "600" },
			}}
		>
			<Stack.Screen name="(drawer)" options={{ headerShown: false }} />
			<Stack.Screen
				name="servers/[id]"
				options={{ headerBackTitle: "Servers", title: "Server" }}
			/>
		</Stack>
	);
}

export default function Layout() {
	return (
		<GestureHandlerRootView style={rootStyle}>
			<KeyboardProvider>
				<AppThemeProvider>
					<HeroUINativeProvider>
						<StackLayout />
					</HeroUINativeProvider>
				</AppThemeProvider>
			</KeyboardProvider>
		</GestureHandlerRootView>
	);
}
