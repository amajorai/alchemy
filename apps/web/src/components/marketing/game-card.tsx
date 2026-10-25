import type { GameDefinition } from "@alchemy/shared/games";
import {
	formatCents,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
} from "@alchemy/shared/plans";
import { ArrowUpRight } from "lucide-react";
import Link from "next/link";

import { GameIcon } from "@/components/game-icon";
import { routes } from "@/lib/routes";

export function startingPrice(game: GameDefinition): number | null {
	const prices = SELLABLE_PLAN_LIST.filter((plan) =>
		planSupportsGame(plan, game)
	).map((plan) => plan.priceMonthlyCents);
	return prices.length ? Math.min(...prices) : null;
}

export function GameCard({ game }: { game: GameDefinition }) {
	const from = startingPrice(game);
	return (
		<div className="group relative flex flex-col py-5">
			<div className="flex items-center gap-2">
				<GameIcon className="size-5" gameId={game.id} />
				<h3 className="font-medium text-[15px]">
					<Link
						className="after:absolute after:inset-0"
						href={routes.game(game.id)}
					>
						{game.name}
					</Link>
				</h3>
				<ArrowUpRight className="ml-auto size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
			</div>
			<p className="mt-2 line-clamp-2 flex-1 text-muted-foreground text-sm">
				{game.description}
			</p>
			{from === null ? null : (
				<p className="mt-3 text-[13px] text-muted-foreground tabular-nums">
					From <span className="text-foreground">{formatCents(from)}</span>/mo
				</p>
			)}
		</div>
	);
}
