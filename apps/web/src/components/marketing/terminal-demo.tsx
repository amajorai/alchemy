"use client";

import { cn } from "@alchemy/ui/lib/utils";
import { useEffect, useState } from "react";

interface Line {
	text: string;
	tone?: "cmd" | "ok" | "dim" | "info" | "game";
}

const SCRIPT: Line[] = [
	{
		text: "$ alchemy deploy --game minecraft-java --plan ember --region fsn1",
		tone: "cmd",
	},
	{ text: "◇ Checkout confirmed · subscription active", tone: "dim" },
	{
		text: "◇ Hetzner.Firewall   gs-k3v9q   tcp/25565 ........ created",
		tone: "info",
	},
	{
		text: "◇ Hetzner.Volume     gs-k3v9q   40 GB ............ created",
		tone: "info",
	},
	{
		text: "◇ Hetzner.PrimaryIp  gs-k3v9q   95.217.x.x ....... created",
		tone: "info",
	},
	{
		text: "◇ Hetzner.Server     cx33 · 4 vCPU · 8 GB ........ running",
		tone: "info",
	},
	{ text: "◇ agent connected · pulling itzg/minecraft-server", tone: "dim" },
	{
		text: "[Server thread/INFO]: Starting minecraft server version 1.21.4",
		tone: "game",
	},
	{ text: '[Server thread/INFO]: Preparing level "world"', tone: "game" },
	{
		text: '[Server thread/INFO]: Done (6.214s)! For help, type "help"',
		tone: "game",
	},
	{ text: "✓ Online at mc-k3v9q.play.alchemy.gg:25565 in 47s", tone: "ok" },
];

const TONES: Record<NonNullable<Line["tone"]>, string> = {
	cmd: "text-foreground",
	dim: "text-zinc-500",
	game: "text-zinc-300",
	info: "text-sky-400",
	ok: "text-emerald-400 font-medium",
};

const STEP_MS = 520;
const RESTART_MS = 5000;

export function TerminalDemo({ className }: { className?: string }) {
	const [count, setCount] = useState(1);

	useEffect(() => {
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			setCount(SCRIPT.length);
			return;
		}
		const timer = window.setTimeout(
			() => setCount((c) => (c >= SCRIPT.length ? 1 : c + 1)),
			count >= SCRIPT.length ? RESTART_MS : STEP_MS
		);
		return () => window.clearTimeout(timer);
	}, [count]);

	return (
		<div
			className={cn(
				"overflow-hidden border border-white/10 bg-zinc-950 text-left shadow-2xl shadow-violet-500/10",
				className
			)}
		>
			<div className="flex items-center gap-2 border-white/10 border-b bg-zinc-900/80 px-4 py-2.5">
				<span className="size-2.5 rounded-full bg-red-500/80" />
				<span className="size-2.5 rounded-full bg-amber-500/80" />
				<span className="size-2.5 rounded-full bg-emerald-500/80" />
				<span className="ml-3 font-mono text-[11px] text-zinc-500">
					console — survival-smp
				</span>
			</div>
			<div
				aria-label="Example deployment log"
				className="h-[300px] overflow-hidden p-4 font-mono text-[12px] leading-relaxed sm:text-[13px]"
				role="img"
			>
				{SCRIPT.slice(0, count).map((line, i) => (
					<div
						className={cn(
							"fade-in slide-in-from-bottom-1 animate-in whitespace-pre-wrap break-all duration-300",
							TONES[line.tone ?? "game"]
						)}
						key={line.text}
					>
						{line.text}
						{i === count - 1 && count < SCRIPT.length ? (
							<span className="ml-0.5 inline-block h-3.5 w-1.5 animate-caret bg-zinc-400 align-middle" />
						) : null}
					</div>
				))}
				{count >= SCRIPT.length ? (
					<div className="mt-1 text-zinc-500">
						&gt;{" "}
						<span className="inline-block h-3.5 w-1.5 animate-caret bg-zinc-400 align-middle" />
					</div>
				) : null}
			</div>
		</div>
	);
}
