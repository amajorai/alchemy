import type { GameId } from "@alchemy/shared/games";
import { cn } from "@alchemy/ui/lib/utils";

interface GameArt {
	/** Two-stop gradient colors. */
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

/** CSS gradient for a game, for banners/backgrounds. */
export function gameGradient(gameId: GameId, angle = 135): string {
	const art = GAME_ART[gameId];
	return `linear-gradient(${angle}deg, ${art.from}, ${art.to})`;
}

/**
 * Monogram tile for a game. Size it with `className` (defaults to size-10);
 * the monogram scales with the tile via SVG viewBox.
 */
export function GameIcon({
	gameId,
	className,
}: {
	gameId: GameId;
	className?: string;
}) {
	const art = GAME_ART[gameId];
	const gradientId = `game-icon-${gameId}`;
	return (
		<svg
			aria-hidden
			className={cn("size-10 shrink-0", className)}
			focusable="false"
			viewBox="0 0 40 40"
			xmlns="http://www.w3.org/2000/svg"
		>
			<defs>
				<linearGradient id={gradientId} x1="0" x2="1" y1="0" y2="1">
					<stop offset="0%" stopColor={art.from} />
					<stop offset="100%" stopColor={art.to} />
				</linearGradient>
			</defs>
			<rect fill={`url(#${gradientId})`} height="40" rx="8" width="40" />
			<rect
				fill="none"
				height="39"
				rx="7.5"
				stroke="white"
				strokeOpacity="0.18"
				width="39"
				x="0.5"
				y="0.5"
			/>
			<path d="M0 26 L40 14 L40 40 L0 40 Z" fill="black" fillOpacity="0.12" />
			<text
				dominantBaseline="central"
				fill="white"
				fontFamily="ui-sans-serif, system-ui, sans-serif"
				fontSize="15"
				fontWeight="800"
				letterSpacing="-0.5"
				textAnchor="middle"
				x="20"
				y="21"
			>
				{art.monogram}
			</text>
		</svg>
	);
}
