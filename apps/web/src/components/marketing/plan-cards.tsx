"use client";

import { GAME_LIST } from "@alchemy/shared/games";
import {
	formatCents,
	PLAN_LIST,
	planSupportsGame,
} from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import { Check } from "lucide-react";
import Link from "next/link";
import { useCallback, useState } from "react";

import { GameIcon } from "@/components/game-icon";
import { formatMemory, formatRate, HOURS_PER_MONTH } from "@/lib/format";
import { routes } from "@/lib/routes";

type Billing = "monthly" | "usage";

export function PlanCards() {
	const [billing, setBilling] = useState<Billing>("monthly");
	const onBillingChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setBilling(event.target.value as Billing),
		[]
	);

	return (
		<div>
			<div className="mb-10 flex justify-center">
				<fieldset className="inline-flex border bg-muted/40 p-1">
					<legend className="sr-only">Billing model</legend>
					{(
						[
							["monthly", "Monthly"],
							["usage", "Usage (serverless)"],
						] as const
					).map(([value, label]) => (
						<label
							className={cn(
								"cursor-pointer px-4 py-1.5 text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
								billing === value
									? "bg-background font-medium text-foreground shadow-sm"
									: "text-muted-foreground hover:text-foreground"
							)}
							key={value}
						>
							<input
								checked={billing === value}
								className="sr-only"
								name="billing"
								onChange={onBillingChange}
								type="radio"
								value={value}
							/>
							{label}
						</label>
					))}
				</fieldset>
			</div>

			<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
				{PLAN_LIST.map((plan) => {
					const supported = GAME_LIST.filter((g) => planSupportsGame(plan, g));
					return (
						<div
							className={cn(
								"relative flex flex-col border bg-card p-5",
								plan.highlight &&
									"border-violet-500/60 ring-1 ring-violet-500/30"
							)}
							key={plan.id}
						>
							{plan.highlight ? (
								<span className="absolute -top-2.5 left-5 bg-violet-600 px-2 py-0.5 font-medium text-[11px] text-white">
									Most popular
								</span>
							) : null}
							<h3 className="font-medium">{plan.name}</h3>
							<p className="mt-1 font-mono text-muted-foreground text-xs">
								Hetzner {plan.hetznerServerType}
							</p>
							<div className="mt-4 min-h-16">
								{billing === "monthly" ? (
									<>
										<span className="font-semibold text-3xl">
											{formatCents(plan.priceMonthlyCents)}
										</span>
										<span className="text-muted-foreground text-sm">/mo</span>
									</>
								) : (
									<>
										<span className="font-semibold text-3xl">
											{formatRate(plan.priceHourlyCents)}
										</span>
										<span className="text-muted-foreground text-sm">/h</span>
										<p className="mt-1 text-muted-foreground text-xs">
											{formatRate(plan.priceHibernatedHourlyCents)}/h hibernated
											(≈
											{formatCents(
												plan.priceHibernatedHourlyCents * HOURS_PER_MONTH
											)}
											/mo)
										</p>
									</>
								)}
							</div>
							<ul className="mt-4 flex-1 space-y-2 text-sm">
								{[
									`${plan.vcpu} ${plan.dedicatedCpu ? "dedicated" : "shared"} vCPU`,
									`${formatMemory(plan.memoryMb)} RAM`,
									`${plan.volumeGb} GB persistent volume`,
									`${plan.diskGb} GB NVMe system disk`,
									"Scale-to-zero hibernation",
								].map((feature) => (
									<li className="flex items-start gap-2" key={feature}>
										<Check className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
										{feature}
									</li>
								))}
							</ul>
							<div className="mt-5 flex flex-wrap gap-1.5">
								{supported.map((game) => (
									<span
										className={cn(
											"inline-flex items-center gap-1 border px-1.5 py-0.5 text-[11px]",
											plan.recommendedFor.includes(game.id)
												? "border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
												: "text-muted-foreground"
										)}
										key={game.id}
										title={
											plan.recommendedFor.includes(game.id)
												? `Recommended for ${game.name}`
												: `Supports ${game.name}`
										}
									>
										<GameIcon className="size-3.5" gameId={game.id} />
										{game.shortName}
									</span>
								))}
							</div>
							<Link
								className={cn(
									buttonVariants({
										variant: plan.highlight ? "default" : "outline",
									}),
									"mt-5 w-full"
								)}
								href={routes.deploy({ plan: plan.id })}
							>
								Deploy {plan.name.split(" ")[0]}
							</Link>
						</div>
					);
				})}
			</div>
		</div>
	);
}
