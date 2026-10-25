import { GAME_LIST, type GameVariable, getGame } from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
} from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { ArrowRight, Lock } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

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

/** Sentence-case label for an option or default value ("PAPER" → "Paper"). */
function humanize(value: string): string {
	if (value !== value.toUpperCase()) {
		return value;
	}
	const lower = value.toLowerCase().replaceAll("_", " ");
	return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function variablePreview(variable: GameVariable): string {
	if (variable.type === "secret") {
		return "Secret";
	}
	if (variable.type === "boolean") {
		return variable.default === "true" ? "On by default" : "Off by default";
	}
	if (variable.options) {
		return variable.options
			.map((option) => {
				const label = humanize(option);
				return label.charAt(0).toUpperCase() + label.slice(1);
			})
			.join(", ");
	}
	return variable.default ? humanize(variable.default) : "—";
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
			<div className="border-b">
				<div className="mx-auto max-w-6xl px-4 py-16 text-center sm:px-6 sm:py-24">
					<h1 className="mx-auto max-w-3xl text-balance font-semibold text-4xl leading-[1.05] tracking-[-0.04em] sm:text-6xl">
						{game.name} servers, online in {firstBootText(game)}
					</h1>
					<p className="mx-auto mt-5 max-w-2xl text-balance text-base text-muted-foreground sm:text-lg">
						{game.description}
					</p>
					<div className="mt-8 flex flex-wrap items-center justify-center gap-4">
						<Link
							className={buttonVariants({ size: "lg" })}
							href={routes.deploy({ game: game.id })}
						>
							Deploy {game.shortName} server
						</Link>
						{from === null ? null : (
							<span className="text-muted-foreground text-sm tabular-nums">
								From{" "}
								<span className="text-foreground">{formatCents(from)}</span>
								/mo
							</span>
						)}
					</div>
				</div>
			</div>

			<Section className="grid gap-12 py-12 sm:py-16 lg:grid-cols-3">
				<div className="min-w-0 space-y-12 lg:col-span-2">
					<div>
						<h2 className="font-semibold text-xl tracking-[-0.02em]">
							Startup variables
						</h2>
						<p className="mt-1 text-muted-foreground text-sm">
							Set during deploy, editable any time from the panel.
						</p>
						<ul className="mt-4 divide-y border-y">
							{game.variables.map((variable) => (
								<li
									className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
									key={variable.key}
								>
									<div className="min-w-0">
										<p className="flex items-center gap-2 font-medium text-sm">
											{variable.type === "secret" ? (
												<Lock className="size-3.5 text-muted-foreground" />
											) : null}
											{variable.label}
										</p>
										<code className="font-mono text-muted-foreground text-xs">
											{variable.key}
										</code>
									</div>
									<p className="text-muted-foreground text-sm sm:max-w-72 sm:truncate sm:text-right">
										{variablePreview(variable)}
									</p>
								</li>
							))}
						</ul>
					</div>

					<div>
						<h2 className="font-semibold text-xl tracking-[-0.02em]">
							Config files
						</h2>
						<ul className="mt-4 divide-y border-y">
							{game.configFiles.map((file) => (
								<li
									className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3 text-sm"
									key={file.path}
								>
									{file.label}
									<code className="font-mono text-muted-foreground text-xs">
										{file.path}
									</code>
								</li>
							))}
						</ul>
					</div>
				</div>

				<aside className="space-y-10 lg:sticky lg:top-20 lg:self-start">
					<div>
						<h2 className="font-medium text-sm">Technical details</h2>
						<dl className="mt-3 divide-y border-y text-sm">
							<div className="flex justify-between gap-4 py-2.5">
								<dt className="text-muted-foreground">Ports</dt>
								<dd className="text-right font-mono text-xs leading-5">
									{game.ports.map((port) => (
										<span
											className="block"
											key={`${port.name}-${port.protocol}`}
										>
											{port.port}/{port.protocol.toLowerCase()} {port.name}
											{port.public ? "" : " (private)"}
										</span>
									))}
								</dd>
							</div>
							<div className="flex justify-between gap-4 py-2.5">
								<dt className="text-muted-foreground">Minimum memory</dt>
								<dd className="tabular-nums">
									{formatMemory(game.minMemoryMb)}
								</dd>
							</div>
							<div className="flex justify-between gap-4 py-2.5">
								<dt className="text-muted-foreground">Install size</dt>
								<dd className="tabular-nums">≈ {game.installSizeGb} GB</dd>
							</div>
						</dl>
						{game.docsUrl ? (
							<a
								className="mt-3 inline-flex text-[13px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
								href={game.docsUrl}
								rel="noopener"
								target="_blank"
							>
								Upstream documentation
							</a>
						) : null}
					</div>

					<div>
						<h2 className="font-medium text-sm">Compatible plans</h2>
						<ul className="mt-3 divide-y border-y">
							{featured.map((plan) => (
								<li key={plan.id}>
									<Link
										className="flex items-center justify-between gap-4 py-3 text-sm transition-colors hover:text-foreground"
										href={routes.deploy({ game: game.id, plan: plan.id })}
									>
										<span>
											<span className="font-medium">{plan.name}</span>
											{isRecommendedPlan(plan, game) ? (
												<span className="text-muted-foreground">
													{" "}
													· Recommended
												</span>
											) : null}
											<span className="block text-[13px] text-muted-foreground">
												{cpuLabel(plan)} · {formatMemory(gameMemoryMb(plan))}{" "}
												for the game
											</span>
										</span>
										<span className="text-right tabular-nums">
											{formatCents(plan.priceMonthlyCents)}
											<span className="block text-[13px] text-muted-foreground">
												or {formatRate(plan.priceHourlyCents)}/h
											</span>
										</span>
									</Link>
								</li>
							))}
						</ul>
						<Link
							className="mt-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"
							href={routes.pricing}
						>
							Compare all plans <ArrowRight className="size-3.5" />
						</Link>
					</div>
				</aside>
			</Section>
			<SiteFooter />
		</>
	);
}
