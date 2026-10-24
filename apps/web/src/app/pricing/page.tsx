import { GAME_LIST } from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	type Plan,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
	STATIC_IP_ADDON,
	SYSTEM_RESERVED_MEMORY_MB,
	USAGE_MINIMUM_MONTHLY_CENTS,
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
import { Check, Minus, Star } from "lucide-react";
import type { Metadata } from "next";

import { GameIcon } from "@/components/game-icon";
import { JsonLd } from "@/components/json-ld";
import { Faq } from "@/components/marketing/faq";
import { PlanCards } from "@/components/marketing/plan-cards";
import { Section, SectionHeading } from "@/components/marketing/section";
import { SiteFooter } from "@/components/site-footer";
import { comingSoonSummary } from "@/lib/availability";
import { BILLED_PER_STARTED_HOUR, shortGameNamesSentence } from "@/lib/copy";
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
	{ label: "Regions", value: (p) => planRegionsLabel(p) },
	{
		label: "Server type",
		value: (p) => <code>{p.hetznerServerType}</code>,
	},
];

export default function PricingPage() {
	return (
		<>
			<Section className="pb-12">
				<SectionHeading
					align="center"
					description="Every server is its own virtual machine with shared vCPUs. Pay a flat monthly price, or go serverless: pay per started running hour and a fraction of a cent while hibernated."
					eyebrow="Pricing"
					title="One VM per server. No surprises."
				/>
				<PlanCards />
			</Section>

			<Section className="pt-0">
				<h2 className="mb-6 font-semibold text-2xl tracking-[-0.03em]">
					Compare plans
				</h2>
				<div className="overflow-x-auto rounded-xl border">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead className="min-w-44">Plan</TableHead>
								{SELLABLE_PLAN_LIST.map((plan) => (
									<TableHead
										className={cn(
											"min-w-28",
											plan.id === POPULAR_PLAN_ID && "text-foreground"
										)}
										key={plan.id}
									>
										{plan.name}
									</TableHead>
								))}
							</TableRow>
						</TableHeader>
						<TableBody>
							{ROWS.map((row) => (
								<TableRow key={row.label}>
									<TableCell className="text-muted-foreground">
										{row.label}
									</TableCell>
									{SELLABLE_PLAN_LIST.map((plan) => (
										<TableCell className="font-mono text-xs" key={plan.id}>
											{row.value(plan)}
										</TableCell>
									))}
								</TableRow>
							))}
							{GAME_LIST.map((game) => (
								<TableRow key={game.id}>
									<TableCell>
										<span className="flex items-center gap-2">
											<GameIcon className="size-6" gameId={game.id} />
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
				</div>
				<p className="mt-3 text-muted-foreground text-xs">
					{formatMemory(SYSTEM_RESERVED_MEMORY_MB)} of each VM is reserved for
					the OS, Docker and the Alchemy agent. Shared vCPUs share host CPU time
					with other machines. Prices in USD, excluding tax.{" "}
					{comingSoonSummary()} are coming soon.
				</p>
			</Section>

			<Section className="pt-0">
				<h2 className="mb-6 font-semibold text-2xl tracking-[-0.03em]">
					Add-ons
				</h2>
				<div className="grid gap-6 rounded-xl border p-6 sm:grid-cols-[1fr_auto] sm:items-start">
					<div>
						<h3 className="font-medium text-[15px]">{STATIC_IP_TITLE}</h3>
						<p className="mt-2 max-w-2xl text-muted-foreground text-sm leading-relaxed">
							{STATIC_IP_DESCRIPTION} {WITHOUT_STATIC_IP_NOTE} Not available on
							free trials.
						</p>
					</div>
					<div className="font-mono sm:text-right">
						<p>
							<span className="font-semibold text-2xl tracking-[-0.04em]">
								{formatCents(STATIC_IP_ADDON.priceMonthlyCents)}
							</span>
							<span className="text-muted-foreground text-sm">/mo</span>
						</p>
						<p className="mt-1 text-muted-foreground text-xs">
							or {formatRate(STATIC_IP_ADDON.priceHourlyCents)}/h for every hour
							the server exists
						</p>
					</div>
				</div>
			</Section>

			<Section className="pt-0">
				<SectionHeading className="mb-8" title="Billing questions" />
				<Faq
					items={[
						{
							answer: `Monthly plans are a fixed subscription. Usage billing charges every started hour your VM runs at the running rate, and every hibernated hour at the hibernated rate (only your data volume is kept), with a ${formatCents(USAGE_MINIMUM_MONTHLY_CENTS)} monthly minimum. ${BILLED_PER_STARTED_HOUR}`,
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
			<span className="inline-flex items-center gap-1 text-foreground text-xs">
				<Star className="size-3.5 fill-current" /> Recommended
			</span>
		);
	}
	if (supported) {
		return (
			<span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
				<Check className="size-3.5" /> Supported
			</span>
		);
	}
	return (
		<span className="inline-flex items-center gap-1 text-muted-foreground">
			<Minus className="size-3.5" />
			<span className="sr-only">Not supported</span>
		</span>
	);
}
