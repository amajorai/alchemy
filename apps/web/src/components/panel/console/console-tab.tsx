"use client";

import type { GameId } from "@alchemy/shared/games";
import { Button } from "@alchemy/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import { Input } from "@alchemy/ui/components/input";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@alchemy/ui/components/tooltip";
import { cn } from "@alchemy/ui/lib/utils";
import {
	Check,
	ChevronRight,
	Copy,
	Download,
	Eraser,
	FileText,
	History,
	Loader2,
	MoreHorizontal,
	Search,
	Send,
} from "lucide-react";
import type { Route } from "next";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	appendPlainLog,
	CONSOLE_HISTORY_LINES,
	type ConsoleHistoryState,
	connectionAnnouncement,
	consoleLogFileName,
	consoleLogText,
	consolePlaceholder,
	historyButtonLabel,
	isConsoleFindShortcut,
	isValidConsoleSearch,
	loadScreenReaderMode,
	type PlainLogLine,
	reapplyConsoleSearch,
	saveScreenReaderMode,
} from "@/lib/panel/console";
import {
	type ConsoleFilter,
	type QuickCommand,
	quickCommands,
} from "@/lib/panel/game-helpers";
import { filesHref } from "@/lib/panel/paths";
import {
	type ConsoleListener,
	useServerSocket,
} from "@/lib/panel/use-server-socket";

import { CrashBanner } from "../crash-banner";
import { usePanel } from "../panel-context";
import { AgentGate } from "../state-screens";
import {
	ConsoleFilterSelect,
	ConsoleSearchBar,
	type ConsoleSearchState,
	FilteredLog,
} from "./console-tools";
import type {
	ConsoleSearchController,
	ConsoleSearchResults,
} from "./xterm-view";

const XtermView = dynamic(() => import("./xterm-view"), {
	loading: () => <Skeleton className="h-full w-full rounded-none" />,
	ssr: false,
});

const HISTORY_LIMIT = 100;
/** How long the screen-reader log stays silent after a reset rebuilds it. */
const QUIET_RESET_MS = 250;
/** How long a quick-command chip shows its check mark after sending. */
const CHIP_SENT_MS = 1500;
const ARG_PLACEHOLDER = "{arg}";
/** Minecraft Java's current log, opened from the console toolbar. */
const LATEST_LOG_PATH = "logs/latest.log";
const EMPTY_SEARCH: ConsoleSearchState = {
	caseSensitive: false,
	regex: false,
	term: "",
};

const NARROW_QUERY = "(max-width: 639px)";

/** True below the `sm` breakpoint (phones). */
function useNarrowViewport(): boolean {
	const [narrow, setNarrow] = useState(false);
	useEffect(() => {
		const media = window.matchMedia(NARROW_QUERY);
		const update = () => setNarrow(media.matches);
		update();
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);
	return narrow;
}

function historyKey(serverId: string) {
	return `alchemy:console-history:${serverId}`;
}

function loadHistory(serverId: string): string[] {
	try {
		const raw = window.localStorage.getItem(historyKey(serverId));
		const parsed: unknown = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed)
			? parsed
					.filter((v): v is string => typeof v === "string")
					.slice(-HISTORY_LIMIT)
			: [];
	} catch {
		return [];
	}
}

function saveHistory(serverId: string, history: string[]) {
	try {
		window.localStorage.setItem(
			historyKey(serverId),
			JSON.stringify(history.slice(-HISTORY_LIMIT))
		);
	} catch {
		// Storage unavailable (private mode); history stays in memory.
	}
}

function QuickChip({
	command,
	disabled,
	onPick,
}: {
	command: QuickCommand;
	disabled: boolean;
	onPick: (command: QuickCommand) => Promise<boolean> | undefined;
}) {
	const [sent, setSent] = useState(false);
	useEffect(() => {
		if (!sent) {
			return;
		}
		const timer = window.setTimeout(() => setSent(false), CHIP_SENT_MS);
		return () => window.clearTimeout(timer);
	}, [sent]);
	const onClick = useCallback(() => {
		onPick(command)?.then((ok) => setSent(ok));
	}, [command, onPick]);
	const button = (
		<Button
			className="font-mono"
			disabled={disabled}
			onClick={onClick}
			size="xs"
			variant="outline"
		>
			{sent ? <Check aria-hidden /> : null}
			{command.label}
			{sent ? <span className="sr-only">(sent)</span> : null}
			{command.argPlaceholder ? (
				<span className="text-muted-foreground">…</span>
			) : null}
		</Button>
	);
	return (
		<Tooltip>
			<TooltipTrigger render={button} />
			<TooltipContent>
				{command.command.replace(
					ARG_PLACEHOLDER,
					`<${command.argPlaceholder ?? "arg"}>`
				)}
			</TooltipContent>
		</Tooltip>
	);
}

/** Plain-text console for screen readers (U5): one list item per line, polite live region. */
function ScreenReaderLog({
	subscribe,
}: {
	subscribe: (listener: ConsoleListener) => () => void;
}) {
	const [lines, setLines] = useState<PlainLogLine[]>([]);
	// A reset (history load, reconnect, Clear) rebuilds every line; announcing
	// them would queue hundreds of lines, so the log is quiet until they render.
	const [quiet, setQuiet] = useState(false);
	const nextIdRef = useRef(0);
	const endRef = useRef<HTMLLIElement>(null);
	useEffect(() => {
		if (!quiet) {
			return;
		}
		const timer = window.setTimeout(() => setQuiet(false), QUIET_RESET_MS);
		return () => window.clearTimeout(timer);
	}, [quiet]);
	useEffect(
		() =>
			subscribe((event) => {
				if (event.type === "reset") {
					setQuiet(true);
				}
				setLines((prev) => {
					const base = event.type === "reset" ? [] : prev;
					const result = appendPlainLog(base, event.lines, nextIdRef.current);
					nextIdRef.current = result.nextId;
					return result.lines;
				});
			}),
		[subscribe]
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: follow the newest line.
	useEffect(() => {
		endRef.current?.scrollIntoView({ block: "nearest" });
	}, [lines]);
	return (
		<ol
			aria-label="Server console output"
			aria-live={quiet ? "off" : "polite"}
			aria-relevant="additions"
			className="h-[55vh] min-h-72 w-full overflow-y-auto bg-black p-3 font-mono text-[13px] text-neutral-200 leading-relaxed"
			role="log"
		>
			{lines.length === 0 ? (
				<li className="text-neutral-500">No console output yet.</li>
			) : null}
			{lines.map((line, index) => (
				<li
					className="whitespace-pre-wrap break-words"
					key={line.id}
					ref={index === lines.length - 1 ? endRef : undefined}
				>
					{line.text}
				</li>
			))}
		</ol>
	);
}

/** "Load more history" (once): merges `GET …/console?lines=5000` into the buffer. */
function useMoreHistory(
	serverId: string,
	loadConsoleHistory: (lines: string[]) => void
) {
	const [state, setState] = useState<ConsoleHistoryState>("idle");
	const load = useCallback(async () => {
		setState("loading");
		try {
			const { lines } = await api.consoleHistory(
				serverId,
				CONSOLE_HISTORY_LINES
			);
			loadConsoleHistory(lines);
			setState("loaded");
			toast.success(`Loaded ${lines.length} lines of history`);
		} catch (error) {
			setState("idle");
			toast.error(`Could not load history: ${errorMessage(error)}`);
		}
	}, [loadConsoleHistory, serverId]);
	const reset = useCallback(() => setState("idle"), []);
	return { load, reset, state };
}

/** State of the Ctrl/Cmd+F search bar, driving the xterm search addon. */
function useConsoleSearch() {
	const [open, setOpen] = useState(false);
	const [state, setState] = useState<ConsoleSearchState>(EMPTY_SEARCH);
	const [results, setResults] = useState<ConsoleSearchResults | null>(null);
	const [focusRequest, setFocusRequest] = useState(0);
	const controllerRef = useRef<ConsoleSearchController | null>(null);
	const unsubscribeRef = useRef<(() => void) | null>(null);
	/** The toolbar's Search button; focus returns here when the bar closes. */
	const triggerRef = useRef<HTMLButtonElement>(null);
	const openRef = useRef(open);
	const stateRef = useRef(state);
	useEffect(() => {
		openRef.current = open;
		stateRef.current = state;
	}, [open, state]);

	const onReady = useCallback((controller: ConsoleSearchController | null) => {
		unsubscribeRef.current?.();
		unsubscribeRef.current = controller
			? controller.onResults((next) => setResults(next))
			: null;
		controllerRef.current = controller;
		// Results belong to the previous terminal; a remounted xterm (filter
		// back to "All") re-runs the open search so highlights and count match.
		setResults(null);
		reapplyConsoleSearch(controller, openRef.current, stateRef.current);
	}, []);
	const run = useCallback(
		(
			direction: "next" | "previous" | "incremental",
			query: ConsoleSearchState
		) => {
			const controller = controllerRef.current;
			if (!controller) {
				return;
			}
			if (!(query.term && isValidConsoleSearch(query.term, query))) {
				controller.clear();
				setResults(null);
				return;
			}
			if (direction === "previous") {
				controller.findPrevious(query);
			} else {
				controller.findNext(query, direction === "incremental");
			}
		},
		[]
	);
	const onChange = useCallback(
		(next: ConsoleSearchState) => {
			setState(next);
			run("incremental", next);
		},
		[run]
	);
	const findNext = useCallback(() => run("next", state), [run, state]);
	const findPrevious = useCallback(() => run("previous", state), [run, state]);
	const close = useCallback(() => {
		setOpen(false);
		controllerRef.current?.clear();
		setResults(null);
		// The bar held focus and unmounts; keep keyboard users in place.
		triggerRef.current?.focus();
	}, []);
	const show = useCallback(() => {
		setOpen(true);
		setFocusRequest((count) => count + 1);
	}, []);

	// Ctrl/Cmd+F opens the console search instead of the browser's find.
	// Capture phase: xterm handles keydown on its focused textarea and stops
	// it there, so a bubbling listener never sees the shortcut.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (isConsoleFindShortcut(event, navigator.platform)) {
				event.preventDefault();
				show();
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("keydown", onKeyDown, true);
			unsubscribeRef.current?.();
		};
	}, [show]);

	return {
		close,
		findNext,
		findPrevious,
		focusRequest,
		onChange,
		onReady,
		open,
		results,
		show,
		state,
		triggerRef,
	};
}

/** xterm, the screen-reader log, or the filtered plain view (v7 P5). */
function ConsoleOutput({
	plainView,
	screenReader,
	filter,
	gameId,
	plainSearch,
	subscribe,
	getLines,
	onCount,
	onSearchReady,
}: {
	plainView: boolean;
	screenReader: boolean;
	filter: ConsoleFilter;
	gameId: GameId;
	plainSearch: ConsoleSearchState | null;
	subscribe: (listener: ConsoleListener) => () => void;
	getLines: () => string[];
	onCount: (count: number) => void;
	onSearchReady: (controller: ConsoleSearchController | null) => void;
}) {
	if (plainView) {
		return (
			<FilteredLog
				filter={filter}
				gameId={gameId}
				getLines={getLines}
				onCount={onCount}
				search={plainSearch}
				subscribe={subscribe}
			/>
		);
	}
	if (screenReader) {
		return <ScreenReaderLog subscribe={subscribe} />;
	}
	return (
		<div aria-label="Server console output" role="log">
			<XtermView
				className="h-[55vh] min-h-72 w-full overflow-hidden bg-black p-2 sm:p-3"
				onSearchReady={onSearchReady}
				subscribe={subscribe}
			/>
		</div>
	);
}

function ConsolePanel() {
	const { server, game, can, basePath } = usePanel();
	const socket = useServerSocket();
	const {
		subscribeConsole,
		getConsoleLines,
		clearConsole,
		sendCommand,
		echoCommand,
	} = socket;
	const [screenReader, setScreenReader] = useState(false);
	const screenReaderId = useId();
	useEffect(() => {
		setScreenReader(loadScreenReaderMode());
	}, []);
	const onScreenReader = useCallback((checked: boolean) => {
		setScreenReader(checked);
		saveScreenReaderMode(checked);
	}, []);
	const consoleSearch = useConsoleSearch();
	const [filter, setFilter] = useState<ConsoleFilter>("all");
	const [plainCount, setPlainCount] = useState(0);
	const moreHistory = useMoreHistory(server.id, socket.loadConsoleHistory);
	const searchTerm = consoleSearch.open ? consoleSearch.state.term : "";
	// Phones get the plain DOM log: it wraps at word boundaries, where the
	// terminal canvas breaks lines at its column width mid-word.
	const narrow = useNarrowViewport();
	const plainView =
		filter !== "all" || narrow || (screenReader && searchTerm !== "");
	const plainSearch =
		searchTerm && isValidConsoleSearch(searchTerm, consoleSearch.state)
			? consoleSearch.state
			: null;

	const powerState = socket.powerState ?? server.powerState;
	const canWrite = can("console.write");
	const running = powerState === "running" || powerState === "starting";
	const canSend = canWrite && running;

	const [input, setInput] = useState("");
	const [sending, setSending] = useState(false);
	const historyRef = useRef<string[]>([]);
	const cursorRef = useRef<number | null>(null);
	const draftRef = useRef("");
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		historyRef.current = loadHistory(server.id);
	}, [server.id]);

	const submit = useCallback(
		async (event?: React.FormEvent) => {
			event?.preventDefault();
			const command = input.trim();
			if (!command || sending) {
				return;
			}
			setSending(true);
			try {
				await sendCommand(command);
				echoCommand(command);
				const history = historyRef.current.filter((c) => c !== command);
				history.push(command);
				historyRef.current = history.slice(-HISTORY_LIMIT);
				saveHistory(server.id, historyRef.current);
				cursorRef.current = null;
				setInput("");
			} catch (error) {
				toast.error(`Command failed: ${errorMessage(error)}`);
			} finally {
				setSending(false);
				inputRef.current?.focus();
			}
		},
		[echoCommand, input, sendCommand, sending, server.id]
	);

	const onKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLInputElement>) => {
			const history = historyRef.current;
			if (event.key === "ArrowUp") {
				if (history.length === 0) {
					return;
				}
				event.preventDefault();
				if (cursorRef.current === null) {
					draftRef.current = input;
					cursorRef.current = history.length - 1;
				} else {
					cursorRef.current = Math.max(0, cursorRef.current - 1);
				}
				setInput(history[cursorRef.current] ?? "");
			} else if (event.key === "ArrowDown") {
				if (cursorRef.current === null) {
					return;
				}
				event.preventDefault();
				const next = cursorRef.current + 1;
				if (next >= history.length) {
					cursorRef.current = null;
					setInput(draftRef.current);
				} else {
					cursorRef.current = next;
					setInput(history[next] ?? "");
				}
			} else if (event.key === "Escape") {
				cursorRef.current = null;
				setInput("");
			}
		},
		[input]
	);

	const onChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
		cursorRef.current = null;
		setInput(event.target.value);
	}, []);

	const onPick = useCallback(
		(command: QuickCommand) => {
			if (command.command.includes(ARG_PLACEHOLDER)) {
				const prefix = command.command.slice(
					0,
					command.command.indexOf(ARG_PLACEHOLDER)
				);
				setInput(prefix);
				requestAnimationFrame(() => {
					const el = inputRef.current;
					if (el) {
						el.focus();
						el.setSelectionRange(prefix.length, prefix.length);
					}
				});
				return;
			}
			return sendCommand(command.command)
				.then(() => {
					echoCommand(command.command);
					return true;
				})
				.catch((error: unknown) => {
					toast.error(`Command failed: ${errorMessage(error)}`);
					return false;
				});
		},
		[echoCommand, sendCommand]
	);

	const copyLog = useCallback(async () => {
		try {
			await navigator.clipboard.writeText(consoleLogText(getConsoleLines()));
			toast.success("Console log copied");
		} catch {
			toast.error("Could not access the clipboard");
		}
	}, [getConsoleLines]);

	const downloadLog = useCallback(() => {
		const text = consoleLogText(getConsoleLines());
		const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = consoleLogFileName(server.slug, new Date());
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}, [getConsoleLines, server.slug]);

	const resetMoreHistory = moreHistory.reset;
	const onClear = useCallback(() => {
		clearConsole();
		// History can be loaded again after a Clear.
		resetMoreHistory();
	}, [clearConsole, resetMoreHistory]);

	const chips = quickCommands(game.id);
	const latestLogHref =
		game.id === "minecraft-java" && can("files.read")
			? filesHref(`${basePath}/files`, {
					edit: LATEST_LOG_PATH,
					path: "logs",
				})
			: null;

	return (
		<div className="flex flex-col overflow-hidden rounded-md border">
			<div className="flex items-center justify-between gap-2 border-b px-2 py-1.5 sm:px-3">
				<div className="flex min-w-0 items-center gap-1.5 text-xs">
					<span
						aria-hidden
						className={cn(
							"size-1.5 shrink-0 rounded-full",
							socket.connected ? "bg-success" : "bg-muted-foreground/50"
						)}
					/>
					<span
						aria-live="polite"
						className="truncate text-muted-foreground"
						role="status"
					>
						<span aria-hidden>
							{socket.connected ? "Live" : "Reconnecting…"}
						</span>
						<span className="sr-only">
							{connectionAnnouncement(socket.connected)}
						</span>
					</span>
				</div>
				<div className="flex items-center gap-1">
					<Button
						aria-expanded={consoleSearch.open}
						aria-keyshortcuts="Control+F Meta+F"
						aria-label="Search"
						onClick={consoleSearch.show}
						ref={consoleSearch.triggerRef}
						size="sm"
						variant="ghost"
					>
						<Search />
						<span className="hidden sm:inline">Search</span>
					</Button>
					<ConsoleFilterSelect onChange={setFilter} value={filter} />
					<Button
						aria-label="Download log"
						onClick={downloadLog}
						size="sm"
						variant="ghost"
					>
						<Download />
						<span className="hidden sm:inline">Download log</span>
					</Button>
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									aria-label="More console actions"
									size="icon-sm"
									variant="ghost"
								/>
							}
						>
							<MoreHorizontal />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-56">
							<DropdownMenuGroup>
								<DropdownMenuCheckboxItem
									checked={screenReader}
									onCheckedChange={onScreenReader}
								>
									Screen reader mode
								</DropdownMenuCheckboxItem>
							</DropdownMenuGroup>
							<DropdownMenuSeparator />
							<DropdownMenuGroup>
								<DropdownMenuItem
									disabled={moreHistory.state !== "idle"}
									onClick={moreHistory.load}
								>
									{moreHistory.state === "loading" ? (
										<Loader2 className="animate-spin" />
									) : (
										<History />
									)}
									{historyButtonLabel(moreHistory.state)}
								</DropdownMenuItem>
								{latestLogHref ? (
									<DropdownMenuItem
										render={<Link href={latestLogHref as Route} />}
									>
										<FileText /> Open logs/latest.log
									</DropdownMenuItem>
								) : null}
								<DropdownMenuItem onClick={copyLog}>
									<Copy /> Copy
								</DropdownMenuItem>
								<DropdownMenuItem onClick={onClear}>
									<Eraser /> Clear
								</DropdownMenuItem>
							</DropdownMenuGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</div>
			{consoleSearch.open ? (
				<ConsoleSearchBar
					focusRequest={consoleSearch.focusRequest}
					onChange={consoleSearch.onChange}
					onClose={consoleSearch.close}
					onNext={consoleSearch.findNext}
					onPrevious={consoleSearch.findPrevious}
					plainCount={plainView ? plainCount : null}
					results={consoleSearch.results}
					state={consoleSearch.state}
				/>
			) : null}
			<ConsoleOutput
				filter={filter}
				gameId={game.id}
				getLines={getConsoleLines}
				onCount={setPlainCount}
				onSearchReady={consoleSearch.onReady}
				plainSearch={plainSearch}
				plainView={plainView}
				screenReader={screenReader}
				subscribe={subscribeConsole}
			/>
			<div className="space-y-2 border-t p-3">
				<div className="flex flex-wrap gap-1.5">
					{chips.map((command) => (
						<QuickChip
							command={command}
							disabled={!canSend}
							key={command.command}
							onPick={onPick}
						/>
					))}
				</div>
				<form className="flex items-center gap-2" onSubmit={submit}>
					<div className="relative flex-1">
						<ChevronRight className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
						<Input
							aria-describedby={`${screenReaderId}-hint`}
							aria-keyshortcuts="ArrowUp ArrowDown Escape"
							aria-label="Console command"
							autoCapitalize="off"
							autoComplete="off"
							autoCorrect="off"
							className="pl-7 font-mono"
							disabled={!canSend}
							maxLength={4096}
							onChange={onChange}
							onKeyDown={onKeyDown}
							placeholder={consolePlaceholder(canWrite, running)}
							ref={inputRef}
							spellCheck={false}
							value={input}
						/>
					</div>
					<Button disabled={!canSend || sending || !input.trim()} type="submit">
						<Send /> Send
					</Button>
				</form>
				<p className="sr-only" id={`${screenReaderId}-hint`}>
					Up and down arrows browse the command history. Escape clears the
					input.
				</p>
			</div>
		</div>
	);
}

export function ConsoleTab() {
	return (
		<div className="space-y-4">
			<CrashBanner />
			<AgentGate>
				<ConsolePanel />
			</AgentGate>
		</div>
	);
}
