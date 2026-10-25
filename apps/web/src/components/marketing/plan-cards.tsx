"use client";

import { formatCents, SELLABLE_PLAN_LIST } from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import { Check } from "lucide-react";
import Link from "next/link";
import { useCallback, useState } from "react";

import { PriceTag } from "@/components/price-tag";
import { BILLED_PER_STARTED_HOUR, USAGE_MINIMUM_NOTE } from "@/lib/copy";
import { formatMemory, formatRate, HOURS_PER_MONTH } from "@/lib/format";
import {
	cpuLabel,
	FREE_PRICE_LABEL,
	FREE_PRICE_NOTE,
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
			<div className="mb-8 flex flex-col items-center gap-3">
				<fieldset className="inline-flex rounded-md border p-0.5">
					<legend className="sr-only">Billing model</legend>
					{(
						[
							["monthly", "Monthly"],
							["usage", "Usage (serverless)"],
						] as const
					).map(([value, label]) => (
						<label
							className={cn(
								"cursor-pointer rounded-[5px] px-3 py-1 text-[13px] transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
								billing === value
									? "bg-muted text-foreground"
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
				{free ? (
					<p className="text-[13px] text-muted-foreground">
						{FREE_PRICE_LABEL}. {FREE_PRICE_NOTE}
					</p>
				) : null}
			</div>

			<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
				{SELLABLE_PLAN_LIST.map((plan) => {
					const popular = plan.id === POPULAR_PLAN_ID;
					return (
						<div
							className={cn(
								"flex flex-col rounded-md border bg-card p-5",
								popular && "border-foreground/30"
							)}
							key={plan.id}
						>
							<h3 className="font-medium text-[15px]">
								{plan.name}
								{popular ? (
									<span className="sr-only"> (most popular)</span>
								) : null}
							</h3>
							<PriceTag className="mt-4" free={free}>
								{billing === "monthly" ? (
									<p>
										<span className="font-semibold text-3xl tracking-[-0.03em]">
											{formatCents(plan.priceMonthlyCents)}
										</span>
										<span className="text-muted-foreground text-sm">/mo</span>
									</p>
								) : (
									<>
										<p>
											<span className="font-semibold text-3xl tracking-[-0.03em]">
												{formatRate(plan.priceHourlyCents)}
											</span>
											<span className="text-muted-foreground text-sm">/h</span>
										</p>
										<p className="mt-1 text-[13px] text-muted-foreground">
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
							<ul className="mt-5 flex-1 space-y-2 text-[13px] text-muted-foreground">
								{[
									cpuLabel(plan),
									`${formatMemory(plan.memoryMb)} RAM`,
									`${plan.volumeGb} GB persistent volume`,
									planRegionsLabel(plan),
								].map((feature) => (
									<li className="flex items-start gap-2" key={feature}>
										<Check className="mt-0.5 size-3.5 shrink-0" />
										{feature}
									</li>
								))}
							</ul>
							<Link
								className={cn(
									buttonVariants({
										variant: popular ? "default" : "outline",
									}),
									"mt-6 w-full"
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
				<p className="mt-4 text-center text-[13px] text-muted-foreground">
					{BILLED_PER_STARTED_HOUR} {USAGE_MINIMUM_NOTE}
				</p>
			) : null}
		</div>
	);
}
