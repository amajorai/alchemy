import { cn } from "@alchemy/ui/lib/utils";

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
		text: "◇ Hetzner.FloatingIp gs-k3v9q   95.217.x.x ....... created",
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
	ok: "text-white",
};

/** Stagger between lines of the boot animation. */
const STEP_MS = 110;

/**
 * Static mock of a deploy log. Every line is rendered on the server, so the
 * box is sized by its content; with motion allowed, the lines fade in once
 * in sequence (pure CSS, so nothing changes on hydration).
 */
export function TerminalDemo({ className }: { className?: string }) {
	return (
		<div
			className={cn(
				"min-w-0 max-w-full overflow-hidden rounded-lg border border-white/[0.1] bg-[#0a0a0a] text-left text-neutral-300",
				className
			)}
		>
			<div className="flex h-10 items-center justify-between border-white/[0.08] border-b px-4 text-[13px]">
				<span className="text-neutral-200">survival-smp</span>
				<span className="flex items-center gap-2 text-neutral-500">
					<span className="size-1.5 rounded-full bg-success" />
					Console
				</span>
			</div>
			<pre
				aria-label="Example deployment log"
				className="min-w-0 max-w-full overflow-x-auto p-4 font-mono text-[12px] leading-[1.7] sm:p-5 sm:text-[13px]"
				role="img"
			>
				{SCRIPT.map((line, i) => (
					<span
						className={cn(
							"motion-safe:fade-in block motion-safe:animate-in motion-safe:duration-300",
							TONES[line.tone ?? "game"]
						)}
						key={line.text}
						style={{
							animationDelay: `${i * STEP_MS}ms`,
							animationFillMode: "backwards",
						}}
					>
						{line.text}
					</span>
				))}
				<span className="block text-neutral-500">
					&gt;{" "}
					<span className="inline-block h-3.5 w-1.5 animate-caret bg-neutral-300 align-middle" />
				</span>
			</pre>
		</div>
	);
}
