"use client";

import { Button } from "@alchemy/ui/components/button";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { Switch } from "@alchemy/ui/components/switch";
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
	Send,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { errorMessage } from "@/lib/errors";
import { stripAnsi } from "@/lib/panel/ansi";
import {
	appendPlainLog,
	connectionAnnouncement,
	consolePlaceholder,
	loadScreenReaderMode,
	type PlainLogLine,
	saveScreenReaderMode,
} from "@/lib/panel/console";
import { type QuickCommand, quickCommands } from "@/lib/panel/game-helpers";
import {
	type ConsoleListener,
	useServerSocket,
} from "@/lib/panel/use-server-socket";

import { usePanel } from "../panel-context";
import { AgentGate } from "../state-screens";

const XtermView = dynamic(() => import("./xterm-view"), {
	loading: () => <Skeleton className="h-full w-full rounded-none" />,
	ssr: false,
});

const HISTORY_LIMIT = 100;
/** How long a quick-command chip shows its check mark after sending. */
const CHIP_SENT_MS = 1500;
const ARG_PLACEHOLDER = "{arg}";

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
			className="rounded-full font-mono"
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
	const nextIdRef = useRef(0);
	const endRef = useRef<HTMLLIElement>(null);
	useEffect(
		() =>
			subscribe((event) => {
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
			aria-live="polite"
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

function ConsolePanel() {
	const { server, game, can } = usePanel();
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
			await navigator.clipboard.writeText(
				getConsoleLines().map(stripAnsi).join("\n")
			);
			toast.success("Console log copied");
		} catch {
			toast.error("Could not access the clipboard");
		}
	}, [getConsoleLines]);

	const downloadLog = useCallback(() => {
		const text = getConsoleLines().map(stripAnsi).join("\n");
		const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = `${server.slug}-console-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}, [getConsoleLines, server.slug]);

	const chips = quickCommands(game.id);

	return (
		<div className="flex flex-col overflow-hidden rounded-xl border">
			<div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
				<div className="flex items-center gap-2 font-mono text-xs">
					<span
						aria-hidden
						className={cn(
							"size-1.5 rounded-full",
							socket.connected ? "bg-emerald-500" : "bg-muted-foreground/50"
						)}
					/>
					<span
						aria-live="polite"
						className="text-muted-foreground"
						role="status"
					>
						<span aria-hidden>
							{socket.connected ? "Streaming live" : "Reconnecting…"}
						</span>
						<span className="sr-only">
							{connectionAnnouncement(socket.connected)}
						</span>
					</span>
				</div>
				<div className="flex flex-wrap items-center gap-1">
					<div className="mr-1 flex items-center gap-1.5">
						<Switch
							checked={screenReader}
							id={screenReaderId}
							onCheckedChange={onScreenReader}
							size="sm"
						/>
						<Label className="font-normal text-xs" htmlFor={screenReaderId}>
							Screen reader mode
						</Label>
					</div>
					<Button onClick={copyLog} size="xs" variant="ghost">
						<Copy /> Copy
					</Button>
					<Button onClick={downloadLog} size="xs" variant="ghost">
						<Download /> Download
					</Button>
					<Button onClick={clearConsole} size="xs" variant="ghost">
						<Eraser /> Clear
					</Button>
				</div>
			</div>
			{screenReader ? (
				<ScreenReaderLog subscribe={subscribeConsole} />
			) : (
				<div aria-label="Server console output" role="log">
					<XtermView
						className="h-[55vh] min-h-72 w-full overflow-hidden bg-black p-2 sm:p-3"
						subscribe={subscribeConsole}
					/>
				</div>
			)}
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
							className="h-9 pl-7 font-mono"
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
					<Button
						className="h-9"
						disabled={!canSend || sending || !input.trim()}
						type="submit"
					>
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
		<AgentGate>
			<ConsolePanel />
		</AgentGate>
	);
}
