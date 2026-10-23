import { GAME_LIST, type GameVariable, getGame } from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	PLAN_LIST,
	planSupportsGame,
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
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { GameIcon, gameGradient } from "@/components/game-icon";
import { Section } from "@/components/marketing/section";
import { SiteFooter } from "@/components/site-footer";
import { formatMemory, formatRate } from "@/lib/format";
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
		description: `${game.name} server hosting on dedicated Hetzner VMs. ${game.description}`,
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
	const plans = PLAN_LIST.filter((plan) => planSupportsGame(plan, game));
	const recommended = plans.filter((plan) =>
		plan.recommendedFor.includes(game.id)
	);
	const featured = recommended.length ? recommended : plans;
	const from = plans.length
		? Math.min(...plans.map((p) => p.priceMonthlyCents))
		: null;

	return (
		<>
			<div className="relative overflow-hidden border-b">
				<div
					aria-hidden
					className="absolute inset-0 opacity-20 dark:opacity-25"
					style={{ background: gameGradient(game.id, 160) }}
				/>
				<div
					aria-hidden
					className="absolute inset-0 bg-gradient-to-b from-transparent to-background"
				/>
				<div className="relative mx-auto max-w-7xl px-4 py-20 sm:py-24">
					<GameIcon className="size-16" gameId={game.id} />
					<h1 className="mt-6 max-w-3xl text-balance font-semibold text-4xl tracking-tight sm:text-5xl">
						{game.name} servers, deployed in seconds
					</h1>
					<p className="mt-4 max-w-2xl text-lg text-muted-foreground">
						{game.description}
					</p>
					<div className="mt-8 flex flex-wrap items-center gap-3">
						<Link
							className={cn(
								buttonVariants({ size: "lg" }),
								"h-11 px-5 text-sm"
							)}
							href={routes.deploy({ game: game.id })}
						>
							Deploy {game.shortName} server <ArrowRight />
						</Link>
						{from === null ? null : (
							<span className="text-muted-foreground text-sm">
								from{" "}
								<span className="font-semibold text-foreground">
									{formatCents(from)}
								</span>
								/mo
							</span>
						)}
					</div>
				</div>
			</div>

			<Section className="grid gap-10 lg:grid-cols-3">
				<div className="space-y-10 lg:col-span-2">
					<div>
						<h2 className="mb-4 font-semibold text-xl tracking-tight">
							Startup variables
						</h2>
						<p className="mb-4 text-muted-foreground text-sm">
							Set these during deploy or change them any time from the panel.
							Every other setting lives in editable config files.
						</p>
						<div className="divide-y border">
							{game.variables.map((variable) => (
								<div
									className="flex flex-col gap-1 p-4 sm:flex-row sm:items-center sm:justify-between"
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
										<span className="border px-1.5 py-0.5 text-muted-foreground">
											{VARIABLE_TYPE_LABEL[variable.type]}
										</span>
										<code className="max-w-64 truncate bg-muted px-1.5 py-0.5">
											{variablePreview(variable)}
										</code>
									</div>
								</div>
							))}
						</div>
					</div>

					<div>
						<h2 className="mb-4 font-semibold text-xl tracking-tight">
							Quick config files
						</h2>
						<ul className="grid gap-2 sm:grid-cols-2">
							{game.configFiles.map((file) => (
								<li
									className="flex items-center gap-3 border p-3 text-sm"
									key={file.path}
								>
									<FileCog className="size-4 text-muted-foreground" />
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

				<aside className="space-y-6">
					<div className="border p-5">
						<h2 className="mb-4 font-medium">Technical details</h2>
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
								className="mt-5 inline-flex items-center gap-1.5 text-sm text-violet-600 hover:underline dark:text-violet-400"
								href={game.docsUrl}
								rel="noopener"
								target="_blank"
							>
								<BookOpen className="size-3.5" /> Upstream documentation
							</a>
						) : null}
					</div>

					<div className="border p-5">
						<h2 className="mb-4 font-medium">
							{recommended.length ? "Recommended plans" : "Compatible plans"}
						</h2>
						<ul className="space-y-2">
							{featured.map((plan) => (
								<li key={plan.id}>
									<Link
										className="flex items-center justify-between border p-3 text-sm transition-colors hover:border-foreground/30"
										href={routes.deploy({ game: game.id, plan: plan.id })}
									>
										<span>
											<span className="font-medium">{plan.name}</span>
											<span className="block text-muted-foreground text-xs">
												{plan.vcpu} vCPU · {formatMemory(gameMemoryMb(plan))}{" "}
												for the game
											</span>
										</span>
										<span className="text-right">
											<span className="font-semibold">
												{formatCents(plan.priceMonthlyCents)}
											</span>
											<span className="block text-muted-foreground text-xs">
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
