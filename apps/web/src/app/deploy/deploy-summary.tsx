"use client";

import type { GameDefinition, GameEula } from "@alchemy/shared/games";
import {
	formatCents,
	type LocationInfo,
	type Plan,
	STATIC_IP_ADDON,
} from "@alchemy/shared/plans";
import { Button } from "@alchemy/ui/components/button";
import { ArrowRight, Loader2 } from "lucide-react";

import { EulaCheckbox } from "@/components/eula-checkbox";
import { GameIcon } from "@/components/game-icon";
import { PriceTag } from "@/components/price-tag";
import {
	BILLED_PER_STARTED_HOUR,
	USAGE_MINIMUM_NOTE,
	USAGE_MINIMUM_SHORT,
} from "@/lib/copy";
import { formatMemory, formatRate } from "@/lib/format";
import { type BillingMode, shortPlanName } from "@/lib/plans-view";
import {
	hibernatedHourlyCents,
	monthlyTotalCents,
	runningHourlyCents,
	STATIC_IP_SECOND_CHECKOUT_NOTE,
} from "@/lib/static-ip";

/** v5 B7: the EULA checkbox shown on the last step for games with an EULA. */
export interface EulaChoice {
	checked: boolean;
	error: string | null;
	eula: GameEula;
	onChange: (checked: boolean) => void;
}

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
	staticIp,
	eula,
}: {
	game: GameDefinition | undefined;
	plan: Plan | undefined;
	location: LocationInfo | undefined;
	name: string;
	billingMode: BillingMode;
	isLastStep: boolean;
	pending: boolean;
	submitLabel: string;
	onSubmit: () => void;
	/** v5 B2: the add-on choice; null when it isn't offered (trials). */
	staticIp: boolean | null;
	/** v5 B7: shown on the last step for games with an EULA. */
	eula: EulaChoice | null;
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
							? `${shortPlanName(plan)} · ${plan.vcpu} vCPU / ${formatMemory(plan.memoryMb)}`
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
					{staticIp === null ? null : (
						<SummaryRow label="Static IP">
							{staticIp ? "Included" : "No · IP may change on wake"}
						</SummaryRow>
					)}
				</dl>
				<div className="border-t p-5">
					<PriceBlock
						billingMode={billingMode}
						plan={plan}
						staticIp={staticIp === true}
					/>
					{isLastStep && eula ? (
						<div className="mt-5 border-t pt-4">
							<EulaCheckbox
								checked={eula.checked}
								error={eula.error}
								eula={eula.eula}
								onCheckedChange={eula.onChange}
							/>
						</div>
					) : null}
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
	staticIp,
}: {
	plan: Plan | undefined;
	billingMode: BillingMode;
	staticIp: boolean;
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
						{formatCents(monthlyTotalCents(plan, staticIp))}/mo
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
						{formatRate(runningHourlyCents(plan, staticIp))}/h
					</span>
				</p>
				<p className="mt-1 flex items-baseline justify-between text-muted-foreground text-xs">
					<span>Hibernated</span>
					<span>{formatRate(hibernatedHourlyCents(plan, staticIp))}/h</span>
				</p>
				{staticIp ? (
					<p className="mt-1 text-muted-foreground text-xs">
						Includes the static IP at{" "}
						{formatRate(STATIC_IP_ADDON.priceHourlyCents)}/h.
					</p>
				) : null}
				<p className="mt-2 text-muted-foreground text-xs">
					Metered via Polar. {BILLED_PER_STARTED_HOUR} {USAGE_MINIMUM_NOTE}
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
						{formatCents(monthlyTotalCents(plan, staticIp))}
					</span>
					<span className="text-muted-foreground text-xs">/mo</span>
				</span>
			</p>
			{staticIp ? (
				<p className="mt-1 text-muted-foreground text-xs">
					{shortPlanName(plan)} {formatCents(plan.priceMonthlyCents)} + static
					IP {formatCents(STATIC_IP_ADDON.priceMonthlyCents)}.{" "}
					{STATIC_IP_SECOND_CHECKOUT_NOTE}
				</p>
			) : null}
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

/** Short price for the mobile bar ("$14.99/mo", "$0.022/h · $3.00/mo min", "Free during beta"). */
function shortPrice(
	plan: Plan,
	billingMode: BillingMode,
	staticIp: boolean
): string {
	if (billingMode === "free") {
		return "Free during beta";
	}
	if (billingMode === "usage") {
		return `${formatRate(runningHourlyCents(plan, staticIp))}/h · ${USAGE_MINIMUM_SHORT}`;
	}
	return `${formatCents(monthlyTotalCents(plan, staticIp))}/mo`;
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
	staticIp,
}: {
	game: GameDefinition | undefined;
	plan: Plan | undefined;
	billingMode: BillingMode;
	staticIp: boolean;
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
						{[game?.shortName, plan ? shortPlanName(plan) : undefined]
							.filter(Boolean)
							.join(" · ") || "Choose a game"}
					</p>
					<p className="truncate font-mono text-muted-foreground text-xs">
						{plan
							? shortPrice(plan, billingMode, staticIp)
							: "Pricing after a plan"}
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
