"use client";

import { Button } from "@alchemy/ui/components/button";
import { Input } from "@alchemy/ui/components/input";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@alchemy/ui/components/tooltip";
import { cn } from "@alchemy/ui/lib/utils";
import { ChevronRight, Copy, Download, Eraser, Send } from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { errorMessage } from "@/lib/errors";
import { stripAnsi } from "@/lib/panel/ansi";
import { type QuickCommand, quickCommands } from "@/lib/panel/game-helpers";
import { useServerSocket } from "@/lib/panel/use-server-socket";

import { usePanel } from "../panel-context";
import { AgentGate } from "../state-screens";

const XtermView = dynamic(() => import("./xterm-view"), {
	loading: () => <Skeleton className="h-full w-full rounded-none" />,
	ssr: false,
});

const HISTORY_LIMIT = 100;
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
	onPick: (command: QuickCommand) => void;
}) {
	const onClick = useCallback(() => onPick(command), [command, onPick]);
	const button = (
		<Button
			className="rounded-full font-mono"
			disabled={disabled}
			onClick={onClick}
			size="xs"
			variant="outline"
		>
			{command.label}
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

function consolePlaceholder(canWrite: boolean, running: boolean): string {
	if (!canWrite) {
		return "You don't have permission to run commands";
	}
	return running
		? "Type a command… (↑/↓ for history)"
		: "Start the server to send commands";
}

function ConsolePanel() {
	const { server, game, can } = usePanel();
	const socket = useServerSocket();
	const { subscribeConsole, getConsoleLines, clearConsole, sendCommand } =
		socket;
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
		[input, sendCommand, sending, server.id]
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
			sendCommand(command.command).catch((error: unknown) =>
				toast.error(`Command failed: ${errorMessage(error)}`)
			);
		},
		[sendCommand]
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
						className={cn(
							"size-1.5 rounded-full",
							socket.connected ? "bg-emerald-500" : "bg-muted-foreground/50"
						)}
					/>
					<span className="text-muted-foreground">
						{socket.connected ? "Streaming live" : "Reconnecting…"}
					</span>
				</div>
				<div className="flex items-center gap-1">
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
			<XtermView
				className="h-[55vh] min-h-72 w-full overflow-hidden bg-black p-2 sm:p-3"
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
