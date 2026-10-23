import type { GameServerDto } from "@alchemy/shared/api";
import { Ionicons } from "@expo/vector-icons";
import { router } from "expo-router";
import { Button, Spinner, Surface, useThemeColor } from "heroui-native";
import { useCallback } from "react";
import {
	FlatList,
	type ListRenderItem,
	RefreshControl,
	Text,
	View,
} from "react-native";

import { Container } from "@/components/container";
import { RecommendedPlans } from "@/components/recommended-plans";
import { ServerCard } from "@/components/server-card";
import { SignIn } from "@/components/sign-in";
import { SignUp } from "@/components/sign-up";
import { useServers } from "@/hooks/use-servers";
import { authClient } from "@/lib/auth-client";

const listContentStyle = { flexGrow: 1, gap: 12, padding: 16 };
const keyExtractor = (server: GameServerDto) => server.id;

function ServerRow({ server }: { server: GameServerDto }) {
	const open = useCallback(() => {
		router.push({
			params: { id: server.id, name: server.name },
			pathname: "/servers/[id]",
		});
	}, [server.id, server.name]);
	return <ServerCard onPress={open} server={server} />;
}

const renderServer: ListRenderItem<GameServerDto> = ({ item }) => (
	<ServerRow server={item} />
);

function Centered({ children }: { children: React.ReactNode }) {
	return (
		<View className="flex-1 items-center justify-center gap-3 p-8">
			{children}
		</View>
	);
}

function SignedOut() {
	return (
		<Container className="p-6">
			<View className="mb-6 py-4">
				<Text className="mb-2 font-bold text-3xl text-foreground">
					Alchemy Game Cloud
				</Text>
				<Text className="text-base text-muted">
					Minecraft, TF2 and CS2 servers on dedicated Hetzner VMs. Sign in to
					manage your servers, watch the console and control power on the go.
				</Text>
			</View>
			<View className="gap-4">
				<SignIn />
				<SignUp />
			</View>
		</Container>
	);
}

function ServerList() {
	const { error, loading, refresh, refreshing, reload, servers } =
		useServers(true);
	const accent = useThemeColor("accent");
	const muted = useThemeColor("muted");

	if (loading) {
		return (
			<Centered>
				<Spinner />
				<Text className="text-muted text-sm">Loading servers…</Text>
			</Centered>
		);
	}

	if (error && servers.length === 0) {
		return (
			<Centered>
				<Ionicons color={muted} name="cloud-offline-outline" size={40} />
				<Text className="text-center font-medium text-foreground">
					Couldn't load your servers
				</Text>
				<Text className="text-center text-muted text-sm">{error}</Text>
				<Button onPress={reload} size="sm" variant="secondary">
					<Button.Label>Try again</Button.Label>
				</Button>
			</Centered>
		);
	}

	return (
		<FlatList
			contentContainerStyle={listContentStyle}
			data={servers}
			keyExtractor={keyExtractor}
			ListEmptyComponent={
				<Centered>
					<Ionicons color={muted} name="server-outline" size={40} />
					<Text className="text-center font-medium text-foreground">
						No servers yet
					</Text>
					<Text className="text-center text-muted text-sm">
						Deploy a Minecraft, TF2 or CS2 server from the web dashboard and it
						will show up here.
					</Text>
					<RecommendedPlans />
				</Centered>
			}
			ListHeaderComponent={
				error ? (
					<Surface className="rounded-lg p-3" variant="secondary">
						<Text className="text-danger text-sm">{error}</Text>
					</Surface>
				) : null
			}
			refreshControl={
				<RefreshControl
					colors={[accent]}
					onRefresh={refresh}
					refreshing={refreshing}
					tintColor={accent}
				/>
			}
			renderItem={renderServer}
		/>
	);
}

export default function ServersScreen() {
	const { data: session, isPending } = authClient.useSession();

	if (isPending && !session) {
		return (
			<Container isScrollable={false}>
				<Centered>
					<Spinner />
				</Centered>
			</Container>
		);
	}

	if (!session?.user) {
		return <SignedOut />;
	}

	return (
		<Container isScrollable={false}>
			<ServerList />
		</Container>
	);
}
