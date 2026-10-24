"use client";

import { GAME_LIST } from "@alchemy/shared/games";
import {
	formatCents,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
} from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import { Check, Star } from "lucide-react";
import Link from "next/link";
import { useCallback, useState } from "react";

import { PriceTag } from "@/components/price-tag";
import { BILLED_PER_STARTED_HOUR, USAGE_MINIMUM_NOTE } from "@/lib/copy";
import { formatMemory, formatRate, HOURS_PER_MONTH } from "@/lib/format";
import {
	cpuLabel,
	isFreeBilling,
	POPULAR_PLAN_ID,
	planRegionsLabel,
	shortPlanName,
} from "@/lib/plans-view";
import { routes } from "@/lib/routes";
import { useCatalog } from "@/lib/use-billing";

type Billing = "monthly" | "usage";

export function PlanCards() {
	const [billing, setBilling] = useState<Billing>("monthly");
	const catalog = useCatalog();
	const free = isFreeBilling(catalog.data?.billingMode);
	const onBillingChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setBilling(event.target.value as Billing),
		[]
	);

	return (
		<div>
			<div className="mb-10 flex justify-center">
				<fieldset className="inline-flex rounded-full border p-1">
					<legend className="sr-only">Billing model</legend>
					{(
						[
							["monthly", "Monthly"],
							["usage", "Usage (serverless)"],
						] as const
					).map(([value, label]) => (
						<label
							className={cn(
								"cursor-pointer rounded-full px-4 py-1.5 text-[13px] transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
								billing === value
									? "bg-foreground font-medium text-background"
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

			<div className="grid gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2 lg:grid-cols-4">
				{SELLABLE_PLAN_LIST.map((plan) => {
					const supported = GAME_LIST.filter((g) => planSupportsGame(plan, g));
					const popular = plan.id === POPULAR_PLAN_ID;
					const recommendedGames = GAME_LIST.filter(
						(g) => g.recommendedPlan === plan.id
					);
					return (
						<div
							className={cn(
								"relative flex flex-col bg-background p-5",
								popular &&
									"bg-[color-mix(in_oklch,var(--foreground)_3%,var(--background))]"
							)}
							key={plan.id}
						>
							<div className="flex items-center justify-between gap-2">
								<h3 className="font-medium text-[15px]">{plan.name}</h3>
								{popular ? (
									<span className="rounded-full border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider">
										Popular
									</span>
								) : null}
							</div>
							<p className="mt-1 font-mono text-muted-foreground text-xs">
								Server type {plan.hetznerServerType}
							</p>
							<PriceTag className="mt-6 min-h-20" free={free} showNote>
								{billing === "monthly" ? (
									<>
										<span className="font-semibold text-3xl tracking-[-0.04em]">
											{formatCents(plan.priceMonthlyCents)}
										</span>
										<span className="text-muted-foreground text-sm">/mo</span>
									</>
								) : (
									<>
										<span className="font-semibold text-3xl tracking-[-0.04em]">
											{formatRate(plan.priceHourlyCents)}
										</span>
										<span className="text-muted-foreground text-sm">/h</span>
										<p className="mt-1 font-mono text-[11px] text-muted-foreground">
											{formatRate(plan.priceHibernatedHourlyCents)}/h hibernated
											(≈
											{formatCents(
												plan.priceHibernatedHourlyCents * HOURS_PER_MONTH
											)}
											/mo)
										</p>
									</>
								)}
							</PriceTag>
							<ul className="mt-4 flex-1 space-y-2 border-t pt-4 text-[13px] text-muted-foreground">
								{[
									cpuLabel(plan),
									`${formatMemory(plan.memoryMb)} RAM`,
									`${plan.volumeGb} GB persistent volume`,
									`${plan.diskGb} GB NVMe system disk`,
									planRegionsLabel(plan),
									"Scale-to-zero hibernation",
								].map((feature) => (
									<li className="flex items-start gap-2" key={feature}>
										<Check className="mt-0.5 size-3.5 shrink-0 text-foreground" />
										{feature}
									</li>
								))}
							</ul>
							<div className="mt-5 flex flex-wrap gap-1.5">
								{supported.map((game) => (
									<span
										className={cn(
											"inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[10px]",
											recommendedGames.includes(game)
												? "border-foreground/30 text-foreground"
												: "text-muted-foreground"
										)}
										key={game.id}
										title={
											recommendedGames.includes(game)
												? `Recommended for ${game.name}`
												: `Supports ${game.name}`
										}
									>
										{recommendedGames.includes(game) ? (
											<Star
												aria-label="Recommended"
												className="size-2.5 fill-current"
											/>
										) : null}
										{game.shortName}
									</span>
								))}
							</div>
							<Link
								className={cn(
									buttonVariants({
										variant: popular ? "default" : "outline",
									}),
									"mt-5 w-full"
								)}
								href={routes.deploy({ plan: plan.id })}
							>
								Deploy {shortPlanName(plan)}
							</Link>
						</div>
					);
				})}
			</div>
			{billing === "usage" ? (
				<p className="mt-4 text-center text-muted-foreground text-xs">
					{BILLED_PER_STARTED_HOUR} {USAGE_MINIMUM_NOTE}
				</p>
			) : null}
		</div>
	);
}
