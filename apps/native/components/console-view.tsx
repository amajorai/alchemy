import { Ionicons } from "@expo/vector-icons";
import { useThemeColor } from "heroui-native";
import {
	type ComponentRef,
	useCallback,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	FlatList,
	type ListRenderItem,
	type NativeScrollEvent,
	type NativeSyntheticEvent,
	Platform,
	Pressable,
	Text,
	TextInput,
	View,
} from "react-native";

import type { ConsoleLine, SocketConnection } from "@/hooks/use-server-socket";
import {
	CONSOLE_FILTER_MAX_CHARS,
	consoleFilterSummary,
	filterConsoleLines,
} from "@/lib/console-filter";

const MONO = Platform.select({ default: "monospace", ios: "Menlo" });
const NEAR_BOTTOM_PX = 48;
const MAX_HISTORY = 50;

const keyExtractor = (line: ConsoleLine) => String(line.id);

const renderLine: ListRenderItem<ConsoleLine> = ({ item }) => (
	<Text
		className="text-[12px] text-zinc-200 leading-[17px]"
		selectable
		style={{ fontFamily: MONO }}
	>
		{item.text.length > 0 ? item.text : " "}
	</Text>
);

function emptyConsoleText(
	connection: SocketConnection,
	filtering: boolean
): string {
	if (filtering) {
		return "No lines match the filter.";
	}
	return connection === "open"
		? "No output yet."
		: "Waiting for console connection…";
}

const CONNECTION_LABEL: Record<SocketConnection, string> = {
	closed: "Reconnecting…",
	connecting: "Connecting…",
	open: "Live",
};

/**
 * Terminal-style console: scrollback with stick-to-bottom behaviour, a
 * plain text filter over the lines (v7 P5) and a command input with up/down
 * history.
 */
export function ConsoleView({
	canSend,
	connection,
	disabledPlaceholder = "Server is not running",
	lines,
	onClear,
	onSubmit,
}: {
	canSend: boolean;
	connection: SocketConnection;
	/** Input placeholder while sending is disabled (why it is disabled). */
	disabledPlaceholder?: string;
	lines: ConsoleLine[];
	onClear: () => void;
	onSubmit: (command: string) => Promise<boolean> | boolean;
}) {
	const listRef = useRef<ComponentRef<typeof FlatList<ConsoleLine>>>(null);
	const stickToBottom = useRef<boolean>(true);
	const [command, setCommand] = useState("");
	const [history, setHistory] = useState<string[]>([]);
	const [historyIndex, setHistoryIndex] = useState<number | null>(null);
	const [sending, setSending] = useState(false);
	const [filterOpen, setFilterOpen] = useState(false);
	const [filter, setFilter] = useState("");
	const mutedColor = useThemeColor("muted");
	const shownLines = useMemo(
		() => (filterOpen ? filterConsoleLines(lines, filter) : lines),
		[filter, filterOpen, lines]
	);
	const filterSummary = filterOpen
		? consoleFilterSummary(shownLines.length, lines.length, filter)
		: null;
	const toggleFilter = useCallback(() => {
		setFilterOpen((open) => {
			if (open) {
				setFilter("");
			}
			return !open;
		});
	}, []);

	const onScroll = useCallback(
		(event: NativeSyntheticEvent<NativeScrollEvent>) => {
			const { contentOffset, contentSize, layoutMeasurement } =
				event.nativeEvent;
			stickToBottom.current =
				contentOffset.y + layoutMeasurement.height >=
				contentSize.height - NEAR_BOTTOM_PX;
		},
		[]
	);

	const onContentSizeChange = useCallback(() => {
		if (stickToBottom.current) {
			listRef.current?.scrollToEnd({ animated: false });
		}
	}, []);

	const submit = useCallback(async () => {
		const value = command.trim();
		if (!value || sending || !canSend) {
			return;
		}
		setSending(true);
		try {
			const ok = await onSubmit(value);
			if (ok) {
				setHistory((prev) =>
					[...prev.filter((h) => h !== value), value].slice(-MAX_HISTORY)
				);
				setHistoryIndex(null);
				setCommand("");
				stickToBottom.current = true;
			}
		} finally {
			setSending(false);
		}
	}, [command, sending, canSend, onSubmit]);

	const browseHistory = useCallback(
		(direction: -1 | 1) => {
			if (history.length === 0) {
				return;
			}
			const current = historyIndex ?? history.length;
			const next = Math.max(0, Math.min(history.length, current + direction));
			setHistoryIndex(next === history.length ? null : next);
			setCommand(next === history.length ? "" : (history[next] ?? ""));
		},
		[history, historyIndex]
	);
	const previous = useCallback(() => browseHistory(-1), [browseHistory]);
	const next = useCallback(() => browseHistory(1), [browseHistory]);
	const jumpToEnd = useCallback(() => {
		stickToBottom.current = true;
		listRef.current?.scrollToEnd({ animated: true });
	}, []);

	let dotColor = "bg-danger";
	if (connection === "open") {
		dotColor = "bg-success";
	} else if (connection === "connecting") {
		dotColor = "bg-warning";
	}

	return (
		<View className="flex-1 overflow-hidden rounded-lg border border-border bg-zinc-950">
			<View className="flex-row items-center justify-between border-zinc-800 border-b px-3 py-2">
				<View className="flex-row items-center gap-2">
					<View className={`h-2 w-2 rounded-full ${dotColor}`} />
					<Text className="text-xs text-zinc-400">
						{CONNECTION_LABEL[connection]}
					</Text>
				</View>
				<View className="flex-row items-center gap-4">
					<Pressable
						accessibilityLabel={
							filterOpen ? "Close console filter" : "Filter console lines"
						}
						accessibilityState={{ expanded: filterOpen }}
						hitSlop={8}
						onPress={toggleFilter}
					>
						<Ionicons
							color={filterOpen ? "#e4e4e7" : "#a1a1aa"}
							name={filterOpen ? "close" : "search"}
							size={16}
						/>
					</Pressable>
					<Pressable
						accessibilityLabel="Scroll to latest output"
						hitSlop={8}
						onPress={jumpToEnd}
					>
						<Ionicons color="#a1a1aa" name="arrow-down" size={16} />
					</Pressable>
					<Pressable
						accessibilityLabel="Clear console"
						hitSlop={8}
						onPress={onClear}
					>
						<Ionicons color="#a1a1aa" name="trash-outline" size={16} />
					</Pressable>
				</View>
			</View>
			{filterOpen ? (
				<View className="flex-row items-center gap-2 border-zinc-800 border-b px-3 py-1.5">
					<TextInput
						accessibilityLabel="Filter console lines"
						autoCapitalize="none"
						autoCorrect={false}
						autoFocus
						className="flex-1 py-1 text-sm text-zinc-100"
						maxLength={CONSOLE_FILTER_MAX_CHARS}
						onChangeText={setFilter}
						placeholder="Show lines containing…"
						placeholderTextColor={mutedColor}
						returnKeyType="search"
						spellCheck={false}
						style={{ fontFamily: MONO }}
						value={filter}
					/>
					{filterSummary ? (
						<Text
							accessibilityLiveRegion="polite"
							className="text-xs text-zinc-500"
						>
							{filterSummary}
						</Text>
					) : null}
				</View>
			) : null}
			<FlatList
				className="flex-1 px-3"
				contentContainerStyle={{ paddingVertical: 8 }}
				data={shownLines}
				initialNumToRender={60}
				keyboardShouldPersistTaps="handled"
				keyExtractor={keyExtractor}
				ListEmptyComponent={
					<Text className="text-xs text-zinc-500" style={{ fontFamily: MONO }}>
						{emptyConsoleText(connection, filterSummary !== null)}
					</Text>
				}
				onContentSizeChange={onContentSizeChange}
				onScroll={onScroll}
				ref={listRef}
				renderItem={renderLine}
				scrollEventThrottle={64}
				windowSize={11}
			/>
			<View className="flex-row items-center gap-2 border-zinc-800 border-t px-2 py-2">
				<Text className="text-sm text-zinc-500" style={{ fontFamily: MONO }}>
					{">"}
				</Text>
				<TextInput
					autoCapitalize="none"
					autoCorrect={false}
					className="flex-1 py-1.5 text-sm text-zinc-100"
					editable={canSend}
					onChangeText={setCommand}
					onSubmitEditing={submit}
					placeholder={canSend ? "Type a command…" : disabledPlaceholder}
					placeholderTextColor={mutedColor}
					returnKeyType="send"
					spellCheck={false}
					style={{ fontFamily: MONO }}
					submitBehavior="submit"
					value={command}
				/>
				<Pressable
					accessibilityLabel="Previous command"
					disabled={history.length === 0}
					hitSlop={6}
					onPress={previous}
				>
					<Ionicons color="#a1a1aa" name="chevron-up" size={18} />
				</Pressable>
				<Pressable
					accessibilityLabel="Next command"
					disabled={history.length === 0}
					hitSlop={6}
					onPress={next}
				>
					<Ionicons color="#a1a1aa" name="chevron-down" size={18} />
				</Pressable>
				<Pressable
					accessibilityLabel="Send command"
					className="rounded-md bg-zinc-800 px-3 py-1.5 active:opacity-70"
					disabled={!canSend || sending || command.trim() === ""}
					onPress={submit}
				>
					<Ionicons
						color={canSend ? "#e4e4e7" : "#52525b"}
						name="send"
						size={14}
					/>
				</Pressable>
			</View>
		</View>
	);
}
