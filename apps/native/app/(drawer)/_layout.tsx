import { Ionicons } from "@expo/vector-icons";
import { Drawer } from "expo-router/drawer";
import { useThemeColor } from "heroui-native";
import type { ComponentProps } from "react";
import { type ColorValue, Text } from "react-native";

import { ThemeToggle } from "@/components/theme-toggle";

type IconName = ComponentProps<typeof Ionicons>["name"];

interface DrawerItemProps {
	color: ColorValue;
	focused: boolean;
	size: number;
}

function makeLabel(title: string, fallback: string) {
	return ({ color, focused }: Omit<DrawerItemProps, "size">) => (
		<Text style={{ color: focused ? color : fallback }}>{title}</Text>
	);
}

function makeIcon(name: IconName, fallback: string) {
	return ({ color, focused, size }: DrawerItemProps) => (
		<Ionicons color={focused ? color : fallback} name={name} size={size} />
	);
}

const renderThemeToggle = () => <ThemeToggle />;

function DrawerLayout() {
	const foreground = useThemeColor("foreground");
	const background = useThemeColor("background");

	return (
		<Drawer
			screenOptions={{
				drawerStyle: { backgroundColor: background },
				headerRight: renderThemeToggle,
				headerStyle: { backgroundColor: background },
				headerTintColor: foreground,
				headerTitleStyle: { color: foreground, fontWeight: "600" },
			}}
		>
			<Drawer.Screen
				name="index"
				options={{
					drawerIcon: makeIcon("server-outline", foreground),
					drawerLabel: makeLabel("Servers", foreground),
					headerTitle: "Servers",
				}}
			/>
			<Drawer.Screen
				name="account"
				options={{
					drawerIcon: makeIcon("person-circle-outline", foreground),
					drawerLabel: makeLabel("Account", foreground),
					headerTitle: "Account",
				}}
			/>
			<Drawer.Screen
				name="ai"
				options={{
					drawerIcon: makeIcon("chatbubble-ellipses-outline", foreground),
					drawerLabel: makeLabel("AI", foreground),
					headerTitle: "AI",
				}}
			/>
		</Drawer>
	);
}

export default DrawerLayout;
