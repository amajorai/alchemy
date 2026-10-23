"use client";

import { cn } from "@alchemy/ui/lib/utils";
import type { DynamicToolUIPart, ToolUIPart, UITools } from "ai";
import {
	AlertCircle,
	ChevronRight,
	Cpu,
	FilePen,
	FileText,
	FolderTree,
	Loader2,
	Power,
	ScrollText,
	SquareTerminal,
	Wrench,
} from "lucide-react";
import { useCallback, useState } from "react";

import { stripAnsi } from "@/lib/panel/ansi";
import { formatBytes, formatPercent } from "@/lib/panel/format";

type ToolPart = ToolUIPart<UITools> | DynamicToolUIPart;

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Json)
		: {};
}

function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

interface ToolView {
	detail?: React.ReactNode;
	icon: typeof Wrench;
	title: string;
}

function linesOf(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((l): l is string => typeof l === "string")
		: [];
}

function Pre({ children }: { children: string }) {
	return (
		<pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all bg-black p-2 font-mono text-[11px] text-neutral-300">
			{children}
		</pre>
	);
}

function describeConsole(input: Json, output: Json): ToolView {
	const lines = linesOf(output.lines);
	return {
		detail: lines.length ? (
			<Pre>{lines.map(stripAnsi).join("\n")}</Pre>
		) : undefined,
		icon: ScrollText,
		title:
			`Read ${lines.length || num(input.lines) || ""} console lines`.replace(
				"  ",
				" "
			),
	};
}

function describeCommand(input: Json, output: Json): ToolView {
	const recent = linesOf(output.recentOutput);
	const error = str(output.error);
	return {
		detail:
			error || recent.length ? (
				<Pre>{error ?? recent.map(stripAnsi).join("\n")}</Pre>
			) : undefined,
		icon: SquareTerminal,
		title: `Ran \`${str(input.command) ?? "command"}\``,
	};
}

function describeList(input: Json, output: unknown): ToolView {
	const entries = Array.isArray(output) ? output.map(asRecord) : [];
	return {
		detail: entries.length ? (
			<Pre>
				{entries
					.map(
						(e) =>
							`${e.type === "directory" ? "📁" : "  "} ${str(e.name) ?? ""}`
					)
					.join("\n")}
			</Pre>
		) : undefined,
		icon: FolderTree,
		title: `Listed /${str(input.path) ?? ""}${entries.length ? ` (${entries.length} entries)` : ""}`,
	};
}

function describeRead(input: Json, output: Json): ToolView {
	const content = str(output.content);
	const size = num(output.size);
	return {
		detail: content ? <Pre>{content}</Pre> : undefined,
		icon: FileText,
		title: `Read ${str(input.path) ?? "file"}${size === undefined ? "" : ` (${formatBytes(size)})`}`,
	};
}

function describeWrite(input: Json, output: Json): ToolView {
	const content = str(input.content);
	const error = str(output.error);
	const shown = error ?? content;
	return {
		detail: shown ? <Pre>{shown}</Pre> : undefined,
		icon: FilePen,
		title: `Wrote ${str(input.path) ?? "file"}${content ? ` (${formatBytes(new Blob([content]).size)})` : ""}`,
	};
}

function describeStats(output: Json): ToolView {
	const stats = asRecord(output.stats);
	const cpu = num(stats.cpuPercent);
	const mem = num(stats.memoryBytes);
	const players = asRecord(stats.players);
	const parts = [
		str(output.state),
		cpu === undefined ? undefined : `CPU ${formatPercent(cpu)}`,
		mem === undefined ? undefined : `RAM ${formatBytes(mem)}`,
		num(players.online) === undefined
			? undefined
			: `${num(players.online)}/${num(players.max)} players`,
	].filter(Boolean);
	return {
		icon: Cpu,
		title: parts.length
			? `Checked stats · ${parts.join(" · ")}`
			: "Checked stats",
	};
}

function describe(name: string, input: unknown, output: unknown): ToolView {
	const i = asRecord(input);
	const o = asRecord(output);
	switch (name) {
		case "readConsole":
			return describeConsole(i, o);
		case "runConsoleCommand":
			return describeCommand(i, o);
		case "listFiles":
			return describeList(i, output);
		case "readFile":
			return describeRead(i, o);
		case "writeFile":
			return describeWrite(i, o);
		case "getStats":
			return describeStats(o);
		case "power":
			return { icon: Power, title: `Power: ${str(i.action) ?? "action"}` };
		default:
			return {
				detail:
					output === undefined ? undefined : (
						<Pre>{JSON.stringify(output, null, 2)}</Pre>
					),
				icon: Wrench,
				title: name,
			};
	}
}

/** Compact, expandable card for one assistant tool call. */
export function ToolCard({ part, name }: { part: ToolPart; name: string }) {
	const [open, setOpen] = useState(false);
	const toggle = useCallback(() => setOpen((v) => !v), []);
	const done = part.state === "output-available";
	const failed =
		part.state === "output-error" || part.state === "output-denied";
	const running = !(done || failed);
	const view = describe(name, part.input, done ? part.output : undefined);
	const Icon = view.icon;
	const expandable = Boolean(view.detail) || failed;
	return (
		<div className="w-full max-w-xl overflow-hidden rounded-lg border text-xs">
			<button
				aria-expanded={expandable ? open : undefined}
				className={cn(
					"flex w-full items-center gap-2 px-2.5 py-1.5 text-left",
					expandable && "hover:bg-foreground/[0.05]"
				)}
				disabled={!expandable}
				onClick={toggle}
				type="button"
			>
				{running ? (
					<Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
				) : null}
				{failed ? (
					<AlertCircle className="size-3.5 shrink-0 text-red-500" />
				) : null}
				{done ? (
					<Icon className="size-3.5 shrink-0 text-muted-foreground" />
				) : null}
				<span className="min-w-0 flex-1 truncate font-mono">{view.title}</span>
				{expandable ? (
					<ChevronRight
						className={cn(
							"size-3.5 shrink-0 transition-transform",
							open && "rotate-90"
						)}
					/>
				) : null}
			</button>
			{open ? (
				<div className="border-t p-2">
					{failed ? (
						<p className="text-red-500">
							{part.state === "output-error" ? part.errorText : "Denied"}
						</p>
					) : (
						view.detail
					)}
				</div>
			) : null}
		</div>
	);
}
