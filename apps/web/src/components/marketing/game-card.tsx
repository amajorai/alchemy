import type { GameDefinition } from "@alchemy/shared/games";
import {
	formatCents,
	PLAN_LIST,
	planSupportsGame,
} from "@alchemy/shared/plans";
import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { GameIcon, gameGradient } from "@/components/game-icon";
import { routes } from "@/lib/routes";

export function startingPrice(game: GameDefinition): number | null {
	const prices = PLAN_LIST.filter((plan) => planSupportsGame(plan, game)).map(
		(plan) => plan.priceMonthlyCents
	);
	return prices.length ? Math.min(...prices) : null;
}

export function GameCard({ game }: { game: GameDefinition }) {
	const from = startingPrice(game);
	return (
		<div className="group relative flex flex-col overflow-hidden border bg-card transition-colors hover:border-foreground/25">
			<div
				aria-hidden
				className="h-1 w-full opacity-80"
				style={{ background: gameGradient(game.id, 90) }}
			/>
			<div className="flex flex-1 flex-col gap-4 p-5">
				<div className="flex items-center gap-3">
					<GameIcon className="size-11" gameId={game.id} />
					<div>
						<h3 className="font-semibold text-base">
							<Link
								className="after:absolute after:inset-0"
								href={routes.game(game.id)}
							>
								{game.name}
							</Link>
						</h3>
						<p className="font-mono text-muted-foreground text-xs">
							{game.ports
								.find((p) => p.name === "game")
								?.protocol.toUpperCase()}{" "}
							{game.ports.find((p) => p.name === "game")?.port}
						</p>
					</div>
				</div>
				<p className="flex-1 text-muted-foreground text-sm">
					{game.description}
				</p>
				<div className="flex items-center justify-between">
					<span className="text-sm">
						{from === null ? null : (
							<>
								<span className="text-muted-foreground">from </span>
								<span className="font-semibold">{formatCents(from)}</span>
								<span className="text-muted-foreground">/mo</span>
							</>
						)}
					</span>
					<Link
						className="relative z-10 inline-flex items-center gap-1 font-medium text-sm text-violet-600 hover:underline dark:text-violet-400"
						href={routes.deploy({ game: game.id })}
					>
						Deploy{" "}
						<ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
					</Link>
				</div>
			</div>
		</div>
	);
}
