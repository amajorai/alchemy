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
	cmd: "text-white",
	dim: "text-neutral-500",
	game: "text-neutral-300",
	info: "text-neutral-400",
	ok: "text-emerald-400",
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
				"overflow-hidden rounded-xl border border-white/[0.12] bg-black text-left text-neutral-300",
				className
			)}
		>
			<div className="flex items-center gap-2 border-white/[0.08] border-b px-4 py-3">
				<span className="size-2.5 rounded-full border border-white/20" />
				<span className="size-2.5 rounded-full border border-white/20" />
				<span className="size-2.5 rounded-full border border-white/20" />
				<span className="ml-auto font-mono text-[11px] text-neutral-500">
					survival-smp — console
				</span>
				<span className="ml-auto flex items-center gap-1.5 font-mono text-[11px] text-neutral-500">
					<span className="size-1.5 rounded-full bg-emerald-500" />
					live
				</span>
			</div>
			<div
				aria-label="Example deployment log"
				className="h-[316px] overflow-hidden p-4 font-mono text-[11px] leading-[1.7] sm:p-5 sm:text-[13px]"
				role="img"
			>
				{SCRIPT.slice(0, count).map((line, i) => (
					<div
						className={cn(
							"fade-in slide-in-from-bottom-1 animate-in overflow-hidden text-ellipsis whitespace-pre duration-300 sm:whitespace-pre-wrap sm:break-all",
							TONES[line.tone ?? "game"]
						)}
						key={line.text}
					>
						{line.text}
						{i === count - 1 && count < SCRIPT.length ? (
							<span className="ml-0.5 inline-block h-3.5 w-1.5 animate-caret bg-neutral-300 align-middle" />
						) : null}
					</div>
				))}
				{count >= SCRIPT.length ? (
					<div className="mt-1 text-neutral-500">
						&gt;{" "}
						<span className="inline-block h-3.5 w-1.5 animate-caret bg-neutral-300 align-middle" />
					</div>
				) : null}
			</div>
		</div>
	);
}
