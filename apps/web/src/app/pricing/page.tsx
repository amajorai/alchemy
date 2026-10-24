import { GAME_LIST } from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	LOCATION_LIST,
	PLAN_LIST,
	planSupportsGame,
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
import { Check, Minus, Star } from "lucide-react";
import type { Metadata } from "next";

import { GameIcon } from "@/components/game-icon";
import { Faq } from "@/components/marketing/faq";
import { PlanCards } from "@/components/marketing/plan-cards";
import { Section, SectionHeading } from "@/components/marketing/section";
import { SiteFooter } from "@/components/site-footer";
import { shortGameNamesSentence } from "@/lib/copy";
import { formatMemory, formatRate } from "@/lib/format";
import { isRecommendedPlan, POPULAR_PLAN_ID } from "@/lib/plans-view";

export const metadata: Metadata = {
	description: `Monthly or usage-based pricing for ${shortGameNamesSentence()} servers on dedicated machines.`,
	title: "Pricing",
};

interface Row {
	label: string;
	value: (plan: (typeof PLAN_LIST)[number]) => React.ReactNode;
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
	{
		label: "vCPU",
		value: (p) => `${p.vcpu}${p.dedicatedCpu ? " dedicated" : " shared"}`,
	},
	{ label: "Memory", value: (p) => formatMemory(p.memoryMb) },
	{ label: "Memory for the game", value: (p) => formatMemory(gameMemoryMb(p)) },
	{ label: "Persistent volume", value: (p) => `${p.volumeGb} GB` },
	{ label: "System disk (NVMe)", value: (p) => `${p.diskGb} GB` },
	{
		label: "Regions",
		value: (p) =>
			p.locations.length === LOCATION_LIST.length ? "All" : "EU only",
	},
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
					description="Every plan is a dedicated virtual machine. Pay a flat monthly price, or go serverless: pay per running hour and a fraction of a cent while hibernated."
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
								{PLAN_LIST.map((plan) => (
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
									{PLAN_LIST.map((plan) => (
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
									{PLAN_LIST.map((plan) => {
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
					the OS, Docker and the Alchemy agent. Prices in USD, excluding tax.
				</p>
			</Section>

			<Section className="pt-0">
				<SectionHeading className="mb-8" title="Billing questions" />
				<Faq
					items={[
						{
							answer:
								"Monthly plans are a fixed subscription. Usage billing meters every hour your VM runs at the running rate, and every hibernated hour at the hibernated rate (only your volume and floating IP are kept).",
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
