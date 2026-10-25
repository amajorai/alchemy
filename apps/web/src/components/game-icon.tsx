import type { GameId } from "@alchemy/shared/games";
import { cn } from "@alchemy/ui/lib/utils";
import {
	BoxIcon,
	CrosshairIcon,
	type LucideIcon,
	PickaxeIcon,
	SwordsIcon,
} from "lucide-react";

interface GameArt {
	/** Legacy two-stop gradient colors (kept for API compatibility). */
	from: string;
	/** Neutral line glyph that stands in for the game's identity. */
	glyph: LucideIcon;
	/** Legacy short code (kept for API compatibility; not rendered). */
	monogram: string;
	to: string;
}

export const GAME_ART: Record<GameId, GameArt> = {
	cs2: { from: "#f59e0b", glyph: CrosshairIcon, monogram: "CS", to: "#b45309" },
	"minecraft-bedrock": {
		from: "#2dd4bf",
		glyph: BoxIcon,
		monogram: "MB",
		to: "#0e7490",
	},
	"minecraft-java": {
		from: "#4ade80",
		glyph: PickaxeIcon,
		monogram: "MC",
		to: "#15803d",
	},
	tf2: { from: "#f97316", glyph: SwordsIcon, monogram: "TF", to: "#991b1b" },
};

/**
 * Background for a game banner. The design is monochrome, so this is a
 * neutral hairline wash regardless of game (kept for API compatibility).
 */
export function gameGradient(_gameId: GameId, angle = 135): string {
	return `linear-gradient(${angle}deg, color-mix(in oklch, var(--foreground) 6%, transparent), transparent)`;
}

/**
 * Neutral line glyph for a game — no tile, border or colour. `className`
 * sizes the box it occupies (defaults to size-5); the glyph fills ~60% of it
 * so legacy tile sizes keep their layout footprint while reading as a small
 * mark. Prefer size-4 / size-5 in new code.
 */
export function GameIcon({
	gameId,
	className,
}: {
	gameId: GameId;
	className?: string;
}) {
	const Glyph = GAME_ART[gameId].glyph;
	return (
		<span
			aria-hidden
			className={cn(
				"inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground",
				className
			)}
			data-slot="game-icon"
		>
			<Glyph className="size-[60%] min-h-3.5 min-w-3.5" strokeWidth={1.5} />
		</span>
	);
}
