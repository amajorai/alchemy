import { GAME_LIST } from "@alchemy/shared/games";
import {
	formatCents,
	LOCATION_LIST,
	SELLABLE_PLAN_LIST,
	STATIC_IP_ADDON,
	TRIAL,
} from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { JsonLd } from "@/components/json-ld";
import { Faq, type FaqItem } from "@/components/marketing/faq";
import { GameCard } from "@/components/marketing/game-card";
import { Section, SectionHeading } from "@/components/marketing/section";
import { TerminalDemo } from "@/components/marketing/terminal-demo";
import { SiteFooter } from "@/components/site-footer";
import { comingSoonSummary } from "@/lib/availability";
import { gameNamesSentence, READY_IN } from "@/lib/copy";
import { formatRate } from "@/lib/format";
import { cpuLabel, POPULAR_PLAN_ID } from "@/lib/plans-view";
import { routes } from "@/lib/routes";
import { faqJsonLd } from "@/lib/structured-data";

/** Regions open for new servers (v5: EU first; US and Asia coming soon). */
const OPEN_LOCATIONS = LOCATION_LIST.filter((location) => !location.comingSoon);

const FEATURES = [
	{
		description:
			"Each server is its own virtual machine with its own RAM and persistent disk.",
		title: "A VM per server",
	},
	{
		description:
			"Idle servers shut down, keep their world on disk and wake on demand.",
		title: "Scale-to-zero",
	},
	{
		description:
			"Real-time console with history, live CPU, memory and network graphs.",
		title: "Live console",
	},
	{
		description:
			"Upload folders, edit configs in the browser, pull mods from a URL.",
		title: "Files and editor",
	},
	{
		description: "Snapshot your world on demand and restore it in one click.",
		title: "Backups",
	},
	{
		description:
			"An assistant that reads logs, tweaks configs and diagnoses crashes.",
		title: "AI assistant",
	},
] as const;

const FAQ: FaqItem[] = [
	{
		answer: `When auto-hibernate is enabled and your server has had no players for the idle window you choose, we gracefully stop the game and shut the machine down. Your disk (world, configs, mods) is kept, so you only pay the small hibernated rate. Waking it starts a new machine with the same disk in ${READY_IN}. Without the Static IP add-on the IP address may change on each wake.`,
		question: "What exactly happens when a server hibernates?",
	},
	{
		answer:
			"Each server is its own virtual machine with its own memory and disk; nobody else runs anything on it. Our plans use shared vCPUs, which means the machine shares host CPU time with other virtual machines, so CPU performance can vary slightly at busy times.",
		question: "Is my server shared with other customers?",
	},
	{
		answer:
			"Yes. The file manager gives you full access to your data directory: upload plugin jars, Workshop collections, SourceMod, datapacks or entire modpacks. You can also switch server type (Paper, Fabric, Forge, NeoForge…) from startup variables.",
		question: "Can I install mods, plugins and custom maps?",
	},
	{
		answer: `New servers run in Europe: ${OPEN_LOCATIONS.map((l) => l.city).join(", ")}. ${comingSoonSummary()} are coming soon; join the waitlist in the deploy wizard and we'll email you when they open. If a plan is sold out in a region, you can pick another region or join its waitlist.`,
		question: "Which regions are available?",
	},
	{
		answer:
			"Billing is handled by Polar. You can upgrade, cancel or download invoices from the billing portal in your dashboard at any time. Deleting a server cancels its subscription and destroys its infrastructure.",
		question: "How does billing work?",
	},
	{
		answer:
			"For Counter-Strike 2, yes: without a Game Server Login Token the server is LAN-only and nobody can join over the internet. For Team Fortress 2 players can join without one, but the server isn't listed reliably in the server browser. Create a token at steamcommunity.com/dev/managegameservers and paste it during setup or later in startup variables.",
		question: "Do I need a Steam GSLT?",
	},
	{
		answer: `It's an optional add-on (${formatCents(STATIC_IP_ADDON.priceMonthlyCents)}/mo, or ${formatRate(STATIC_IP_ADDON.priceHourlyCents)}/h on usage billing) that gives the server a fixed IP address. It keeps the same address across hibernation and lets players wake a sleeping server just by joining. Without it the address may change each time the server wakes. Free trial servers don't include it.`,
		question: "What does the Static IP add-on do?",
	},
	{
		answer: `Usage billing charges each started hour the machine runs, because our provider bills whole hours: a 10-minute session counts as one hour. Hibernated hours are charged at the much lower hibernated rate. The free trial includes ${TRIAL.freeHours} running hours.`,
		question: "How is usage billing rounded?",
	},
];

export default function Home() {
	const teaserPlans = SELLABLE_PLAN_LIST.slice(0, 3);

	return (
		<>
			{/* Hero */}
			<div className="mx-auto w-full max-w-6xl px-4 pt-20 pb-16 text-center sm:px-6 sm:pt-28 sm:pb-20">
				<h1 className="mx-auto max-w-3xl text-balance font-semibold text-4xl leading-[1.05] tracking-[-0.045em] sm:text-6xl">
					Game servers that deploy like Vercel.
				</h1>
				<p className="mx-auto mt-6 max-w-xl text-balance text-base text-muted-foreground sm:text-lg">
					Isolated machines, online in {READY_IN}, asleep when nobody plays.
				</p>
				<div className="mt-10 flex flex-wrap justify-center gap-3">
					<Link
						className={buttonVariants({ size: "lg" })}
						href={routes.deploy()}
					>
						Deploy a server
					</Link>
					<Link
						className={buttonVariants({ size: "lg", variant: "outline" })}
						href={routes.pricing}
					>
						See pricing
					</Link>
				</div>
				<TerminalDemo className="mx-auto mt-16 min-w-0 max-w-3xl sm:mt-20" />
			</div>

			{/* Features */}
			<Section id="features">
				<SectionHeading
					description={`${gameNamesSentence()}, on infrastructure you don't have to run.`}
					title="Everything a server needs"
				/>
				<ul className="grid gap-x-10 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
					{FEATURES.map(({ title, description }) => (
						<li key={title}>
							<h3 className="font-medium text-[15px]">{title}</h3>
							<p className="mt-1.5 text-muted-foreground text-sm">
								{description}
							</p>
						</li>
					))}
				</ul>
			</Section>

			{/* Games */}
			<Section id="games">
				<SectionHeading
					description="Opinionated defaults for each game."
					title="Pick your game"
				/>
				<div className="grid gap-x-10 divide-y sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4">
					{GAME_LIST.map((game) => (
						<GameCard game={game} key={game.id} />
					))}
				</div>
			</Section>

			{/* Pricing teaser */}
			<Section id="pricing">
				<SectionHeading
					description="Flat monthly plans, or pay by the running hour."
					title="Simple pricing"
				/>
				<ul className="divide-y border-y">
					{teaserPlans.map((plan) => (
						<li
							className="flex flex-wrap items-baseline gap-x-6 gap-y-1 py-4"
							key={plan.id}
						>
							<h3 className="w-24 font-medium text-[15px]">
								{plan.name}
								{plan.id === POPULAR_PLAN_ID ? (
									<span className="sr-only"> (most popular)</span>
								) : null}
							</h3>
							<span className="flex-1 text-muted-foreground text-sm">
								{cpuLabel(plan)} · {plan.memoryMb / 1024} GB RAM ·{" "}
								{plan.volumeGb} GB disk
							</span>
							<span className="text-sm tabular-nums">
								{formatCents(plan.priceMonthlyCents)}
								<span className="text-muted-foreground">/mo</span>
							</span>
						</li>
					))}
				</ul>
				<Link
					className="mt-6 inline-flex items-center gap-1 text-muted-foreground text-sm transition-colors hover:text-foreground"
					href={routes.pricing}
				>
					Compare all {SELLABLE_PLAN_LIST.length} plans
					<ArrowRight className="size-3.5" />
				</Link>
			</Section>

			{/* FAQ */}
			<Section
				className="grid gap-10 lg:grid-cols-[1fr_2fr] lg:gap-16"
				id="faq"
			>
				<SectionHeading className="mb-0" title="Questions" />
				<Faq items={FAQ} />
				<JsonLd data={faqJsonLd(FAQ)} />
			</Section>

			{/* CTA */}
			<Section className="flex flex-col items-start justify-between gap-6 sm:flex-row sm:items-center">
				<h2 className="font-semibold text-2xl tracking-[-0.03em] sm:text-3xl">
					Your server is one click away.
				</h2>
				<Link className={buttonVariants({ size: "lg" })} href={routes.deploy()}>
					Deploy now
				</Link>
			</Section>

			<SiteFooter />
		</>
	);
}
