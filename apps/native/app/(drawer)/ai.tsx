import { useChat } from "@ai-sdk/react";
import type { GameServerDto } from "@alchemy/shared/api";
import { Ionicons } from "@expo/vector-icons";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
	Button,
	Chip,
	FieldError,
	Input,
	Separator,
	Spinner,
	Surface,
	TextField,
	useThemeColor,
} from "heroui-native";
import {
	type ComponentRef,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	KeyboardAvoidingView,
	Platform,
	Pressable,
	ScrollView,
	Text,
	View,
} from "react-native";

import { Container } from "@/components/container";
import { useServers } from "@/hooks/use-servers";
import { getAuthHeaders, getServerUrl } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { gameShortName } from "@/lib/format";

interface StarterPrompt {
	label: string;
	prompt: string;
}

const GENERAL_PROMPTS: StarterPrompt[] = [
	{
		label: "Pick a plan",
		prompt:
			"Which plan should I choose for a 20 player Paper Minecraft server with a few plugins?",
	},
	{
		label: "Hibernation",
		prompt: "How does serverless hibernation work and what does it cost?",
	},
	{
		label: "GSLT tokens",
		prompt: "How do I get a Steam GSLT token for my CS2 or TF2 server?",
	},
];

const SERVER_PROMPTS: StarterPrompt[] = [
	{
		label: "Why did it crash?",
		prompt:
			"Check the recent console output and tell me why my server crashed.",
	},
	{
		label: "Performance",
		prompt: "Look at the current stats and suggest performance improvements.",
	},
	{
		label: "Review config",
		prompt: "Review my main config file and point out anything unusual.",
	},
];

const scrollContentStyle = { flexGrow: 1, paddingVertical: 16 };
const bubbleStyle = { maxWidth: "86%" as const };

function statusLabel(
	status: string,
	messageCount: number,
	isBusy: boolean
): string {
	if (isBusy) {
		return status === "submitted" ? "Sending" : "Streaming";
	}
	return messageCount > 0 ? `${messageCount} messages` : "Ready";
}

function MessageBubble({ message }: { message: UIMessage }) {
	const isUser = message.role === "user";
	return (
		<View className={`flex-row ${isUser ? "justify-end" : "justify-start"}`}>
			<Surface
				className={`rounded-2xl p-3 ${isUser ? "rounded-tr-md" : "rounded-tl-md"}`}
				style={bubbleStyle}
				variant={isUser ? "tertiary" : "secondary"}
			>
				<Text className="mb-1 font-semibold text-muted text-xs">
					{isUser ? "You" : "AI"}
				</Text>
				<View className="gap-1">
					{message.parts.map((part, index) => {
						const key = `${message.id}-${part.type}-${index}`;
						if (part.type === "text") {
							return (
								<Text
									className="text-foreground text-sm leading-relaxed"
									key={key}
									selectable
								>
									{part.text}
								</Text>
							);
						}
						if (part.type.startsWith("tool-")) {
							return (
								<Text className="text-muted text-xs italic" key={key}>
									Used {part.type.slice("tool-".length)}
								</Text>
							);
						}
						return null;
					})}
				</View>
			</Surface>
		</View>
	);
}

function StarterButton({
	disabled,
	item,
	onSend,
}: {
	disabled: boolean;
	item: StarterPrompt;
	onSend: (prompt: string) => void;
}) {
	const press = useCallback(() => onSend(item.prompt), [onSend, item.prompt]);
	return (
		<Pressable disabled={disabled} onPress={press}>
			<Surface
				className={`gap-1 rounded-xl p-3 ${disabled ? "opacity-50" : ""}`}
				variant="secondary"
			>
				<Text className="font-semibold text-foreground text-sm">
					{item.label}
				</Text>
				<Text className="text-muted text-sm leading-5">{item.prompt}</Text>
			</Surface>
		</Pressable>
	);
}

function TargetChip({
	label,
	onSelect,
	selected,
	value,
}: {
	label: string;
	onSelect: (id: string | null) => void;
	selected: boolean;
	value: string | null;
}) {
	const press = useCallback(() => onSelect(value), [onSelect, value]);
	return (
		<Chip
			color={selected ? "accent" : "default"}
			onPress={press}
			size="sm"
			variant={selected ? "primary" : "secondary"}
		>
			<Chip.Label>{label}</Chip.Label>
		</Chip>
	);
}

function TargetPicker({
	onSelect,
	selectedId,
	servers,
}: {
	onSelect: (id: string | null) => void;
	selectedId: string | null;
	servers: GameServerDto[];
}) {
	if (servers.length === 0) {
		return null;
	}
	return (
		<ScrollView
			className="mb-2 grow-0"
			contentContainerClassName="gap-2"
			horizontal
			showsHorizontalScrollIndicator={false}
		>
			<TargetChip
				label="General"
				onSelect={onSelect}
				selected={selectedId === null}
				value={null}
			/>
			{servers.map((server) => (
				<TargetChip
					key={server.id}
					label={`${gameShortName(server.gameId)} · ${server.name}`}
					onSelect={onSelect}
					selected={selectedId === server.id}
					value={server.id}
				/>
			))}
		</ScrollView>
	);
}

function Chat({ server }: { server: GameServerDto | null }) {
	const [input, setInput] = useState("");
	const serverId = server?.id ?? null;
	const transport = useMemo(
		() =>
			new DefaultChatTransport({
				api: serverId
					? `${getServerUrl()}/api/servers/${encodeURIComponent(serverId)}/ai`
					: `${getServerUrl()}/ai`,
				credentials: "include",
				headers: getAuthHeaders,
			}),
		[serverId]
	);
	const { messages, error, sendMessage, status, setMessages } = useChat({
		id: serverId ? `server-${serverId}` : "general",
		transport,
	});
	const scrollViewRef = useRef<ComponentRef<typeof ScrollView>>(null);
	const foregroundColor = useThemeColor("foreground");
	const mutedColor = useThemeColor("muted");
	const isBusy = status === "submitted" || status === "streaming";
	const hasMessages = messages.length > 0;
	const canSend = input.trim().length > 0 && !isBusy;

	useEffect(() => {
		if (messages.length > 0 || isBusy) {
			scrollViewRef.current?.scrollToEnd({ animated: true });
		}
	}, [messages, isBusy]);

	const sendPrompt = useCallback(
		(prompt: string) => {
			const value = prompt.trim();
			if (!value || isBusy) {
				return;
			}
			sendMessage({ text: value });
			setInput("");
		},
		[isBusy, sendMessage]
	);
	const sendInput = useCallback(() => sendPrompt(input), [sendPrompt, input]);
	const onNewChat = useCallback(() => {
		if (isBusy) {
			return;
		}
		setInput("");
		setMessages([]);
	}, [isBusy, setMessages]);

	const prompts = server ? SERVER_PROMPTS : GENERAL_PROMPTS;

	return (
		<View className="flex-1">
			<View className="flex-row items-center justify-between py-3">
				<View className="flex-row items-center gap-2">
					<View
						className={`h-2 w-2 rounded-full ${isBusy ? "bg-primary" : "bg-border"}`}
					/>
					<Text className="font-semibold text-foreground text-sm tabular-nums">
						{statusLabel(status, messages.length, isBusy)}
					</Text>
				</View>
				<Button
					isDisabled={isBusy || !hasMessages}
					onPress={onNewChat}
					size="sm"
					variant="secondary"
				>
					<Ionicons color={foregroundColor} name="add" size={16} />
					<Text className="font-medium text-foreground text-sm">New</Text>
				</Button>
			</View>

			<Separator className="mb-1" />

			<ScrollView
				className="flex-1"
				contentContainerStyle={scrollContentStyle}
				keyboardShouldPersistTaps="handled"
				ref={scrollViewRef}
				showsVerticalScrollIndicator={false}
			>
				{hasMessages ? (
					<View className="gap-3">
						{messages.map((message) => (
							<MessageBubble key={message.id} message={message} />
						))}
						{isBusy ? (
							<View className="flex-row items-center gap-2">
								<Spinner size="sm" />
								<Text className="text-muted text-sm">Thinking…</Text>
							</View>
						) : null}
					</View>
				) : (
					<View className="flex-1 justify-center gap-3">
						<View className="items-center gap-3">
							<Surface
								className="h-14 w-14 items-center justify-center rounded-full"
								variant="secondary"
							>
								<Ionicons
									color={mutedColor}
									name="chatbubble-ellipses-outline"
									size={28}
								/>
							</Surface>
							<Text className="text-center font-semibold text-foreground text-xl">
								{server ? `Ask about ${server.name}` : "Ask the assistant"}
							</Text>
							<Text className="text-center text-muted text-sm leading-5">
								{server
									? "The server assistant can read the console, files and stats and run actions for you."
									: "General questions about hosting, games and billing."}
							</Text>
						</View>
						<View className="gap-2">
							{prompts.map((item) => (
								<StarterButton
									disabled={isBusy}
									item={item}
									key={item.label}
									onSend={sendPrompt}
								/>
							))}
						</View>
					</View>
				)}
			</ScrollView>

			{error ? (
				<Surface className="mb-3 rounded-xl p-3" variant="secondary">
					<FieldError isInvalid>
						<Text className="font-medium text-danger text-sm" selectable>
							{error.message}
						</Text>
					</FieldError>
				</Surface>
			) : null}

			<Separator className="mb-3" />

			<View className="flex-row items-end gap-2 pb-4">
				<View className="flex-1">
					<TextField>
						<Input
							editable={!isBusy}
							onChangeText={setInput}
							onSubmitEditing={sendInput}
							placeholder="Message AI..."
							returnKeyType="send"
							value={input}
						/>
					</TextField>
				</View>
				<Button
					isDisabled={!canSend}
					isIconOnly
					onPress={sendInput}
					size="sm"
					variant={canSend ? "primary" : "secondary"}
				>
					<Ionicons
						color={canSend ? foregroundColor : mutedColor}
						name="arrow-up"
						size={18}
					/>
				</Button>
			</View>
		</View>
	);
}

export default function AIScreen() {
	const { data: session } = authClient.useSession();
	const signedIn = Boolean(session?.user);
	const { servers } = useServers(signedIn);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const selected = servers.find((s) => s.id === selectedId) ?? null;

	return (
		<Container isScrollable={false}>
			<KeyboardAvoidingView
				behavior={Platform.OS === "ios" ? "padding" : "height"}
				className="flex-1"
			>
				<View className="flex-1 px-4 pt-3">
					<TargetPicker
						onSelect={setSelectedId}
						selectedId={selected?.id ?? null}
						servers={servers}
					/>
					<Chat key={selected?.id ?? "general"} server={selected} />
				</View>
			</KeyboardAvoidingView>
		</Container>
	);
}
