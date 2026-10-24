import { GAME_LIST, type GameVariable, getGame } from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
} from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import {
	ArrowRight,
	BookOpen,
	FileCog,
	HardDrive,
	Lock,
	MemoryStick,
	Network,
	Star,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { GameIcon } from "@/components/game-icon";
import { Section } from "@/components/marketing/section";
import { SiteFooter } from "@/components/site-footer";
import { firstBootText } from "@/lib/copy";
import { formatMemory, formatRate } from "@/lib/format";
import { cpuLabel, isRecommendedPlan } from "@/lib/plans-view";
import { routes } from "@/lib/routes";

export const dynamicParams = false;

export function generateStaticParams() {
	return GAME_LIST.map((game) => ({ gameId: game.id }));
}

export async function generateMetadata({
	params,
}: {
	params: Promise<{ gameId: string }>;
}): Promise<Metadata> {
	const game = getGame((await params).gameId);
	if (!game) {
		return {};
	}
	return {
		alternates: { canonical: routes.game(game.id) },
		description: `${game.name} server hosting, each server on its own virtual machine. ${game.description}`,
		title: `${game.name} server hosting`,
	};
}

const VARIABLE_TYPE_LABEL = {
	boolean: "toggle",
	enum: "choice",
	number: "number",
	secret: "secret",
	string: "text",
} as const;

function variablePreview(variable: GameVariable): string {
	if (variable.type === "secret") {
		return "—";
	}
	if (variable.options) {
		return variable.options.join(" · ");
	}
	return variable.default || "—";
}

export default async function GamePage({
	params,
}: {
	params: Promise<{ gameId: string }>;
}) {
	const game = getGame((await params).gameId);
	if (!game) {
		notFound();
	}
	const plans = SELLABLE_PLAN_LIST.filter((plan) =>
		planSupportsGame(plan, game)
	);
	// The recommended plan first, then the other compatible plans by price.
	const featured = [
		...plans.filter((plan) => isRecommendedPlan(plan, game)),
		...plans.filter((plan) => !isRecommendedPlan(plan, game)),
	];
	const from = plans.length
		? Math.min(...plans.map((p) => p.priceMonthlyCents))
		: null;

	return (
		<>
			<div className="relative overflow-hidden border-b">
				<div
					aria-hidden
					className="mask-radial-fade pointer-events-none absolute inset-0 bg-grid"
				/>
				<div className="relative mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-28">
					<div className="flex items-center gap-3">
						<GameIcon className="size-12" gameId={game.id} />
						<span className="label-caps">{game.shortName} hosting</span>
					</div>
					<h1 className="mt-8 max-w-3xl text-balance font-semibold text-4xl leading-[1.05] tracking-[-0.045em] sm:text-6xl">
						{game.name} servers, online in {firstBootText(game)}
					</h1>
					<p className="mt-5 max-w-2xl text-base text-muted-foreground leading-relaxed sm:text-lg">
						{game.description}
					</p>
					<div className="mt-10 flex flex-wrap items-center gap-4">
						<Link
							className={cn(
								buttonVariants({ size: "lg" }),
								"h-10 rounded-full px-5 text-sm"
							)}
							href={routes.deploy({ game: game.id })}
						>
							Deploy {game.shortName} server <ArrowRight />
						</Link>
						{from === null ? null : (
							<span className="font-mono text-muted-foreground text-xs">
								from{" "}
								<span className="text-foreground">{formatCents(from)}</span>
								/mo
							</span>
						)}
					</div>
				</div>
			</div>

			<Section className="grid gap-10 py-16 sm:py-20 lg:grid-cols-3">
				<div className="min-w-0 space-y-12 lg:col-span-2">
					<div>
						<h2 className="mb-2 font-semibold text-xl tracking-[-0.03em]">
							Startup variables
						</h2>
						<p className="mb-4 text-muted-foreground text-sm">
							Set these during deploy or change them any time from the panel.
							Every other setting lives in editable config files.
						</p>
						<div className="divide-y overflow-hidden rounded-xl border">
							{game.variables.map((variable) => (
								<div
									className="flex flex-col gap-2 p-4 transition-colors hover:bg-foreground/[0.02] sm:flex-row sm:items-center sm:justify-between"
									key={variable.key}
								>
									<div>
										<p className="flex items-center gap-2 font-medium text-sm">
											{variable.type === "secret" ? (
												<Lock className="size-3.5 text-muted-foreground" />
											) : null}
											{variable.label}
										</p>
										<p className="font-mono text-muted-foreground text-xs">
											{variable.key}
										</p>
										{variable.description ? (
											<p className="mt-1 text-muted-foreground text-xs">
												{variable.description}
											</p>
										) : null}
									</div>
									<div className="flex items-center gap-2 text-xs">
										<span className="rounded-full border px-2 py-0.5 font-mono text-[10px] text-muted-foreground uppercase tracking-wider">
											{VARIABLE_TYPE_LABEL[variable.type]}
										</span>
										<code className="max-w-64 truncate rounded-md border bg-foreground/[0.03] px-1.5 py-0.5 font-mono">
											{variablePreview(variable)}
										</code>
									</div>
								</div>
							))}
						</div>
					</div>

					<div>
						<h2 className="mb-4 font-semibold text-xl tracking-[-0.03em]">
							Quick config files
						</h2>
						<ul className="grid gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2">
							{game.configFiles.map((file) => (
								<li
									className="flex items-center gap-3 bg-background p-4 text-sm"
									key={file.path}
								>
									<FileCog
										className="size-4 shrink-0 text-muted-foreground"
										strokeWidth={1.5}
									/>
									<span>
										{file.label}
										<span className="block font-mono text-muted-foreground text-xs">
											{file.path}
										</span>
									</span>
								</li>
							))}
						</ul>
					</div>
				</div>

				<aside className="space-y-6 lg:sticky lg:top-20 lg:self-start">
					<div className="rounded-xl border p-5">
						<h2 className="label-caps mb-5">Technical details</h2>
						<dl className="space-y-3 text-sm">
							<div className="flex items-start gap-3">
								<Network className="mt-0.5 size-4 text-muted-foreground" />
								<div>
									<dt className="text-muted-foreground">Ports</dt>
									<dd className="font-mono text-xs">
										{game.ports.map((port) => (
											<span
												className="block"
												key={`${port.name}-${port.protocol}`}
											>
												{port.port}/{port.protocol} · {port.name}
												{port.public ? "" : " (private)"}
											</span>
										))}
									</dd>
								</div>
							</div>
							<div className="flex items-start gap-3">
								<MemoryStick className="mt-0.5 size-4 text-muted-foreground" />
								<div>
									<dt className="text-muted-foreground">Minimum memory</dt>
									<dd>{formatMemory(game.minMemoryMb)}</dd>
								</div>
							</div>
							<div className="flex items-start gap-3">
								<HardDrive className="mt-0.5 size-4 text-muted-foreground" />
								<div>
									<dt className="text-muted-foreground">Install size</dt>
									<dd>≈ {game.installSizeGb} GB</dd>
								</div>
							</div>
						</dl>
						{game.docsUrl ? (
							<a
								className="mt-5 inline-flex items-center gap-1.5 text-[13px] text-foreground underline-offset-4 hover:underline"
								href={game.docsUrl}
								rel="noopener"
								target="_blank"
							>
								<BookOpen className="size-3.5" /> Upstream documentation
							</a>
						) : null}
					</div>

					<div className="rounded-xl border p-5">
						<h2 className="label-caps mb-5">Compatible plans</h2>
						<ul className="space-y-2">
							{featured.map((plan) => (
								<li key={plan.id}>
									<Link
										className="flex items-center justify-between rounded-lg border p-3 text-sm transition-colors hover:border-foreground/25 hover:bg-foreground/[0.03]"
										href={routes.deploy({ game: game.id, plan: plan.id })}
									>
										<span>
											<span className="flex items-center gap-1.5 font-medium">
												{plan.name}
												{isRecommendedPlan(plan, game) ? (
													<span className="inline-flex items-center gap-1 rounded-full border border-foreground/30 px-1.5 py-0.5 font-normal text-[10px] text-foreground">
														<Star
															aria-hidden
															className="size-2.5 fill-current"
														/>
														Recommended
													</span>
												) : null}
											</span>
											<span className="block text-muted-foreground text-xs">
												{cpuLabel(plan)} · {formatMemory(gameMemoryMb(plan))}{" "}
												for the game
											</span>
										</span>
										<span className="text-right">
											<span className="font-medium font-mono">
												{formatCents(plan.priceMonthlyCents)}
											</span>
											<span className="block font-mono text-[11px] text-muted-foreground">
												or {formatRate(plan.priceHourlyCents)}/h
											</span>
										</span>
									</Link>
								</li>
							))}
						</ul>
						<Link
							className="mt-4 inline-block text-muted-foreground text-xs hover:text-foreground"
							href={routes.pricing}
						>
							Compare all plans →
						</Link>
					</div>
				</aside>
			</Section>
			<SiteFooter />
		</>
	);
}
