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
	const gamePort = game.ports.find((p) => p.name === "game");
	return (
		<div className="group relative flex flex-col bg-background p-6 transition-colors hover:bg-foreground/[0.03]">
			<div className="flex items-start justify-between">
				<GameIcon className="size-10" gameId={game.id} />
				<ArrowUpRight className="size-4 text-muted-foreground opacity-0 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground group-hover:opacity-100" />
			</div>
			<h3 className="mt-6 font-medium text-[15px] tracking-[-0.01em]">
				<Link
					className="after:absolute after:inset-0"
					href={routes.game(game.id)}
				>
					{game.name}
				</Link>
			</h3>
			<p className="mt-2 line-clamp-3 flex-1 text-muted-foreground text-sm leading-relaxed">
				{game.description}
			</p>
			<div className="mt-6 flex items-center justify-between font-mono text-muted-foreground text-xs">
				<span>
					{gamePort
						? `${gamePort.port}/${gamePort.protocol.toLowerCase()}`
						: null}
				</span>
				<span className="flex items-center gap-3">
					{from === null ? null : (
						<span>
							from <span className="text-foreground">{formatCents(from)}</span>
							/mo
						</span>
					)}
					<Link
						className="relative z-10 text-foreground underline-offset-4 hover:underline"
						href={routes.deploy({ game: game.id })}
					>
						Deploy
					</Link>
				</span>
			</div>
		</div>
	);
}
