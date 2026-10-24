import type { GameId } from "@alchemy/shared/games";
import { cn } from "@alchemy/ui/lib/utils";

interface GameArt {
	/** Legacy two-stop gradient colors (kept for API compatibility). */
	from: string;
	monogram: string;
	to: string;
}

export const GAME_ART: Record<GameId, GameArt> = {
	cs2: { from: "#f59e0b", monogram: "CS", to: "#b45309" },
	"minecraft-bedrock": { from: "#2dd4bf", monogram: "MB", to: "#0e7490" },
	"minecraft-java": { from: "#4ade80", monogram: "MC", to: "#15803d" },
	tf2: { from: "#f97316", monogram: "TF", to: "#991b1b" },
};

/**
 * Background for a game banner. The design is monochrome, so this is a
 * neutral hairline wash regardless of game (kept for API compatibility).
 */
export function gameGradient(_gameId: GameId, angle = 135): string {
	return `linear-gradient(${angle}deg, color-mix(in oklch, var(--foreground) 6%, transparent), transparent)`;
}

/**
 * Monochrome monogram tile for a game. Size it with `className` (defaults to
 * size-10); the monogram scales with the tile via SVG viewBox.
 */
export function GameIcon({
	gameId,
	className,
}: {
	gameId: GameId;
	className?: string;
}) {
	const art = GAME_ART[gameId];
	return (
		<svg
			aria-hidden
			className={cn("size-10 shrink-0", className)}
			focusable="false"
			viewBox="0 0 40 40"
			xmlns="http://www.w3.org/2000/svg"
		>
			<rect
				height="39"
				rx="8.5"
				style={{
					fill: "var(--background)",
					stroke: "color-mix(in oklch, var(--foreground) 18%, transparent)",
				}}
				width="39"
				x="0.5"
				y="0.5"
			/>
			<text
				dominantBaseline="central"
				fontFamily="var(--font-geist-mono), ui-monospace, monospace"
				fontSize="14"
				fontWeight="600"
				letterSpacing="-0.5"
				style={{ fill: "var(--foreground)" }}
				textAnchor="middle"
				x="20"
				y="20.5"
			>
				{art.monogram}
			</text>
		</svg>
	);
}
