import { GAME_LIST } from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	type Plan,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
	STATIC_IP_ADDON,
	SYSTEM_RESERVED_MEMORY_MB,
} from "@alchemy/shared/plans";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@alchemy/ui/components/table";
import { cn } from "@alchemy/ui/lib/utils";
import { Check, Minus } from "lucide-react";
import type { Metadata } from "next";

import { GameIcon } from "@/components/game-icon";
import { JsonLd } from "@/components/json-ld";
import { Faq } from "@/components/marketing/faq";
import { PlanCards } from "@/components/marketing/plan-cards";
import { Section, SectionHeading } from "@/components/marketing/section";
import { SiteFooter } from "@/components/site-footer";
import { comingSoonSummary } from "@/lib/availability";
import {
	BILLED_PER_STARTED_HOUR,
	shortGameNamesSentence,
	USAGE_MINIMUM_NOTE,
} from "@/lib/copy";
import { formatMemory, formatRate } from "@/lib/format";
import {
	cpuLabel,
	isRecommendedPlan,
	POPULAR_PLAN_ID,
	planRegionsLabel,
} from "@/lib/plans-view";
import { SITE_URL } from "@/lib/site";
import {
	STATIC_IP_DESCRIPTION,
	STATIC_IP_TITLE,
	WITHOUT_STATIC_IP_NOTE,
} from "@/lib/static-ip";
import { plansJsonLd } from "@/lib/structured-data";

export const metadata: Metadata = {
	alternates: { canonical: "/pricing" },
	description: `Monthly or usage-based pricing for ${shortGameNamesSentence()} servers, each on its own virtual machine.`,
	title: "Pricing",
};

interface Row {
	label: string;
	value: (plan: Plan) => React.ReactNode;
}

const ROWS: Row[] = [
	{ label: "Monthly price", value: (p) => formatCents(p.priceMonthlyCents) },
	{
		label: "Usage: running",
		value: (p) => `${formatRate(p.priceHourlyCents)}/h`,
	},
	{
		label: "Usage: hibernated",
		value: (p) => `${formatRate(p.priceHibernatedHourlyCents)}/h`,
	},
	{ label: "vCPU", value: (p) => cpuLabel(p) },
	{ label: "Memory", value: (p) => formatMemory(p.memoryMb) },
	{ label: "Memory for the game", value: (p) => formatMemory(gameMemoryMb(p)) },
	{ label: "Persistent volume", value: (p) => `${p.volumeGb} GB` },
	{ label: "System disk (NVMe)", value: (p) => `${p.diskGb} GB` },
	{
		label: "Server type",
		value: (p) => <code>{p.hetznerServerType}</code>,
	},
];

/** Regions as one note when every plan is sold in the same places. */
const REGION_LABELS = new Set(SELLABLE_PLAN_LIST.map(planRegionsLabel));
const SHARED_REGIONS =
	REGION_LABELS.size === 1 ? ([...REGION_LABELS][0] ?? null) : null;
const COMPARE_ROWS: Row[] = SHARED_REGIONS
	? ROWS
	: [...ROWS, { label: "Regions", value: (p) => planRegionsLabel(p) }];

/** First column stays put while the plan columns scroll on phones. */
const STICKY_CELL = "sticky left-0 z-10 bg-background";

export default function PricingPage() {
	return (
		<>
			<Section className="pb-12 sm:pb-16">
				<SectionHeading
					align="center"
					as="h1"
					description="Pay a flat monthly price, or by the running hour."
					title="One VM per server. No surprises."
				/>
				<PlanCards />
			</Section>

			<Section className="pt-0 pb-12 sm:pt-0 sm:pb-16">
				<h2 className="mb-4 font-semibold text-xl tracking-[-0.02em]">
					Compare plans
				</h2>
				<Table className="min-w-[640px]">
					<TableHeader>
						<TableRow>
							<TableHead
								className={cn(STICKY_CELL, "min-w-36 text-muted-foreground")}
							>
								Plan
							</TableHead>
							{SELLABLE_PLAN_LIST.map((plan) => (
								<TableHead
									className={cn(
										"min-w-28",
										plan.id === POPULAR_PLAN_ID
											? "text-foreground"
											: "text-muted-foreground"
									)}
									key={plan.id}
								>
									{plan.name}
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{COMPARE_ROWS.map((row) => (
							<TableRow key={row.label}>
								<TableCell className={cn(STICKY_CELL, "text-muted-foreground")}>
									{row.label}
								</TableCell>
								{SELLABLE_PLAN_LIST.map((plan) => (
									<TableCell className="tabular-nums" key={plan.id}>
										{row.value(plan)}
									</TableCell>
								))}
							</TableRow>
						))}
						{GAME_LIST.map((game) => (
							<TableRow key={game.id}>
								<TableCell className={STICKY_CELL}>
									<span className="flex items-center gap-2">
										<GameIcon
											className="size-4 text-muted-foreground"
											gameId={game.id}
										/>
										{game.name}
									</span>
								</TableCell>
								{SELLABLE_PLAN_LIST.map((plan) => {
									const supported = planSupportsGame(plan, game);
									const recommended =
										supported && isRecommendedPlan(plan, game);
									return (
										<TableCell key={plan.id}>
											<SupportCell
												recommended={recommended}
												supported={supported}
											/>
										</TableCell>
									);
								})}
							</TableRow>
						))}
					</TableBody>
				</Table>
				<p className="mt-4 text-[13px] text-muted-foreground">
					{SHARED_REGIONS ? `Every plan runs in ${SHARED_REGIONS}. ` : null}
					{formatMemory(SYSTEM_RESERVED_MEMORY_MB)} of each VM is reserved for
					the OS, Docker and the Alchemy agent. Shared vCPUs share host CPU time
					with other machines. Prices in USD, excluding tax.{" "}
					{comingSoonSummary()} are coming soon.
				</p>
			</Section>

			<Section className="pt-0 pb-12 sm:pt-0 sm:pb-16">
				<h2 className="mb-4 font-semibold text-xl tracking-[-0.02em]">
					Add-ons
				</h2>
				<div className="grid gap-4 border-y py-5 sm:grid-cols-[1fr_auto] sm:items-start">
					<div>
						<h3 className="font-medium text-[15px]">{STATIC_IP_TITLE}</h3>
						<p className="mt-1 max-w-2xl text-muted-foreground text-sm">
							{STATIC_IP_DESCRIPTION} {WITHOUT_STATIC_IP_NOTE} Not available on
							free trials.
						</p>
					</div>
					<div className="tabular-nums sm:text-right">
						<p>
							<span className="font-semibold text-xl tracking-[-0.02em]">
								{formatCents(STATIC_IP_ADDON.priceMonthlyCents)}
							</span>
							<span className="text-muted-foreground text-sm">/mo</span>
						</p>
						<p className="mt-1 text-[13px] text-muted-foreground">
							or {formatRate(STATIC_IP_ADDON.priceHourlyCents)}/h for every hour
							the server exists
						</p>
					</div>
				</div>
			</Section>

			<Section className="pt-0 sm:pt-0">
				<h2 className="mb-4 font-semibold text-xl tracking-[-0.02em]">
					Billing questions
				</h2>
				<Faq
					items={[
						{
							answer: `Monthly plans are a fixed subscription. Usage billing charges every started hour your VM runs at the running rate, and every hibernated hour at the hibernated rate (only your data volume is kept). ${USAGE_MINIMUM_NOTE} ${BILLED_PER_STARTED_HOUR}`,
							question:
								"What's the difference between monthly and usage billing?",
						},
						{
							answer:
								"Yes — hibernation is available on every plan. On monthly plans it simply frees the VM; on usage billing it drops your cost to the hibernated rate.",
							question: "Can I hibernate on a monthly plan?",
						},
						{
							answer:
								"Payments, invoices and cancellations are handled by Polar. Open the billing portal from your dashboard to manage them.",
							question: "Who processes payments?",
						},
					]}
				/>
			</Section>
			<JsonLd data={plansJsonLd(SELLABLE_PLAN_LIST, SITE_URL)} />
			<SiteFooter />
		</>
	);
}

function SupportCell({
	supported,
	recommended,
}: {
	supported: boolean;
	recommended: boolean;
}) {
	if (recommended) {
		return (
			<span className="flex items-center gap-1.5 text-muted-foreground">
				<Check aria-hidden className="size-3.5" />
				Recommended
			</span>
		);
	}
	if (supported) {
		return (
			<span className="text-muted-foreground">
				<Check aria-hidden className="size-3.5" />
				<span className="sr-only">Supported</span>
			</span>
		);
	}
	return (
		<span className="text-muted-foreground/50">
			<Minus aria-hidden className="size-3.5" />
			<span className="sr-only">Not supported</span>
		</span>
	);
}
