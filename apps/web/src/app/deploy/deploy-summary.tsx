"use client";

import type { GameDefinition } from "@alchemy/shared/games";
import {
	formatCents,
	type LOCATION_LIST,
	type Plan,
} from "@alchemy/shared/plans";
import { Button } from "@alchemy/ui/components/button";
import { ArrowRight, Loader2 } from "lucide-react";

import { GameIcon } from "@/components/game-icon";
import { PriceTag } from "@/components/price-tag";
import { formatMemory, formatRate } from "@/lib/format";
import type { BillingMode } from "@/lib/plans-view";

export function DeploySummary({
	game,
	plan,
	location,
	name,
	billingMode,
	isLastStep,
	pending,
	submitLabel,
	onSubmit,
}: {
	game: GameDefinition | undefined;
	plan: Plan | undefined;
	location: (typeof LOCATION_LIST)[number] | undefined;
	name: string;
	billingMode: BillingMode;
	isLastStep: boolean;
	pending: boolean;
	submitLabel: string;
	onSubmit: () => void;
}) {
	return (
		<aside
			aria-label="Order summary"
			className="lg:sticky lg:top-20 lg:self-start"
		>
			<div className="overflow-hidden rounded-xl border">
				<div className="border-b px-5 py-4">
					<h2 className="label-caps">Summary</h2>
				</div>
				<dl className="divide-y text-sm">
					<SummaryRow label="Game">
						{game ? (
							<span className="flex items-center justify-end gap-2">
								<GameIcon className="size-5" gameId={game.id} />
								{game.shortName}
							</span>
						) : null}
					</SummaryRow>
					<SummaryRow label="Plan">
						{plan
							? `${plan.name.split(" ")[0]} · ${plan.vcpu} vCPU / ${formatMemory(plan.memoryMb)}`
							: null}
					</SummaryRow>
					<SummaryRow label="Region">
						{location ? (
							<span>
								{location.city}{" "}
								<span className="font-mono text-muted-foreground text-xs">
									{location.id}
								</span>
							</span>
						) : null}
					</SummaryRow>
					<SummaryRow label="Name">{name.trim() || null}</SummaryRow>
				</dl>
				<div className="border-t p-5">
					<PriceBlock billingMode={billingMode} plan={plan} />
					{isLastStep ? (
						<Button
							className="mt-5 hidden w-full lg:inline-flex"
							disabled={pending}
							onClick={onSubmit}
							size="lg"
							type="button"
						>
							{pending ? <Loader2 className="animate-spin" /> : null}
							{submitLabel}
						</Button>
					) : null}
				</div>
			</div>
		</aside>
	);
}

function PriceBlock({
	plan,
	billingMode,
}: {
	plan: Plan | undefined;
	billingMode: BillingMode;
}) {
	if (!plan) {
		return (
			<p className="text-muted-foreground text-sm">
				Select a plan to see pricing.
			</p>
		);
	}
	if (billingMode === "free") {
		return (
			<div className="flex items-start justify-between gap-4">
				<span className="text-muted-foreground text-sm">Total</span>
				<PriceTag className="text-right" free showNote>
					<span className="font-mono text-sm">
						{formatCents(plan.priceMonthlyCents)}/mo
					</span>
				</PriceTag>
			</div>
		);
	}
	if (billingMode === "usage") {
		return (
			<>
				<p className="flex items-baseline justify-between">
					<span className="text-muted-foreground text-sm">Running</span>
					<span className="font-semibold text-2xl tracking-[-0.04em]">
						{formatRate(plan.priceHourlyCents)}/h
					</span>
				</p>
				<p className="mt-1 flex items-baseline justify-between text-muted-foreground text-xs">
					<span>Hibernated</span>
					<span>{formatRate(plan.priceHibernatedHourlyCents)}/h</span>
				</p>
				<p className="mt-2 text-muted-foreground text-xs">
					Metered hourly via Polar.
				</p>
			</>
		);
	}
	return (
		<>
			<p className="flex items-baseline justify-between">
				<span className="text-muted-foreground text-sm">Total</span>
				<span>
					<span className="font-semibold text-2xl tracking-[-0.04em]">
						{formatCents(plan.priceMonthlyCents)}
					</span>
					<span className="text-muted-foreground text-xs">/mo</span>
				</span>
			</p>
			<p className="mt-1 text-muted-foreground text-xs">
				Billed monthly via Polar. Cancel any time.
			</p>
		</>
	);
}

function SummaryRow({
	label,
	children,
}: {
	label: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex items-center justify-between gap-4 px-5 py-3 text-[13px]">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className="min-w-0 truncate text-right">
				{children ?? <span className="text-muted-foreground">—</span>}
			</dd>
		</div>
	);
}

/** Short price for the mobile bar ("$14.99/mo", "$0.022/h", "Free during beta"). */
function shortPrice(plan: Plan, billingMode: BillingMode): string {
	if (billingMode === "free") {
		return "Free during beta";
	}
	if (billingMode === "usage") {
		return `${formatRate(plan.priceHourlyCents)}/h`;
	}
	return `${formatCents(plan.priceMonthlyCents)}/mo`;
}

/**
 * Sticky bottom bar below `lg` (v3 U7): what is selected so far and the
 * Continue / Deploy action, which submits the wizard form by id.
 */
export function MobileDeployBar({
	game,
	plan,
	billingMode,
	canContinue,
	formId,
	isLastStep,
	pending,
	submitLabel,
}: {
	game: GameDefinition | undefined;
	plan: Plan | undefined;
	billingMode: BillingMode;
	canContinue: boolean;
	formId: string;
	isLastStep: boolean;
	pending: boolean;
	submitLabel: string;
}) {
	return (
		<div
			className="fixed inset-x-0 bottom-0 z-30 border-t bg-background px-4 pt-3 pb-[max(env(safe-area-inset-bottom),0.75rem)] lg:hidden"
			data-mobile-deploy-bar=""
		>
			<div className="mx-auto flex max-w-6xl items-center justify-between gap-3">
				<div className="min-w-0 text-[13px]">
					<p className="truncate font-medium">
						{[game?.shortName, plan?.name.split(" ")[0]]
							.filter(Boolean)
							.join(" · ") || "Choose a game"}
					</p>
					<p className="truncate font-mono text-muted-foreground text-xs">
						{plan ? shortPrice(plan, billingMode) : "Pricing after a plan"}
					</p>
				</div>
				<Button
					className="shrink-0"
					disabled={isLastStep ? pending : !canContinue}
					form={formId}
					size="lg"
					type="submit"
				>
					{isLastStep && pending ? <Loader2 className="animate-spin" /> : null}
					{isLastStep ? (
						submitLabel
					) : (
						<>
							Continue <ArrowRight />
						</>
					)}
				</Button>
			</div>
		</div>
	);
}
