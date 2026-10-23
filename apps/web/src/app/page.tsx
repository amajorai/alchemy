import { GAME_LIST } from "@alchemy/shared/games";
import { formatCents, LOCATION_LIST, PLAN_LIST } from "@alchemy/shared/plans";
import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import {
	ArrowRight,
	Bot,
	Cpu,
	DatabaseBackup,
	FileCode2,
	FolderUp,
	MoonStar,
	ShieldCheck,
	SlidersHorizontal,
	SquareTerminal,
} from "lucide-react";
import Link from "next/link";

import { Faq, type FaqItem } from "@/components/marketing/faq";
import { GameCard } from "@/components/marketing/game-card";
import { Section, SectionHeading } from "@/components/marketing/section";
import { TerminalDemo } from "@/components/marketing/terminal-demo";
import { SiteFooter } from "@/components/site-footer";
import { POPULAR_PLAN_ID } from "@/lib/plans-view";
import { routes } from "@/lib/routes";

const FEATURES = [
	{
		description:
			"Every server is its own Hetzner Cloud VM with its own RAM and a persistent volume for game data — no noisy neighbours sharing a container host.",
		icon: Cpu,
		title: "A VM per server",
	},
	{
		description:
			"Idle servers hibernate automatically: the VM is destroyed, your world stays on its volume, your floating IP is kept, and it wakes on demand.",
		icon: MoonStar,
		title: "Scale-to-zero hibernation",
	},
	{
		description:
			"A real-time console with command history, live CPU, memory and network graphs, and one-click power controls.",
		icon: SquareTerminal,
		title: "Live console & stats",
	},
	{
		description:
			"Browse, upload (drag folders in), download, compress and extract files. Pull mods and maps straight from a URL.",
		icon: FolderUp,
		title: "Full file manager",
	},
	{
		description:
			"Edit server.properties, server.cfg and plugin configs in a Monaco editor with syntax highlighting.",
		icon: FileCode2,
		title: "In-browser editor",
	},
	{
		description:
			"Snapshot your world on demand and restore it in one click. Backups live on your own persistent volume.",
		icon: DatabaseBackup,
		title: "Backups",
	},
	{
		description:
			"Change version, game mode, max players, passwords and tokens from a typed form instead of editing launch scripts.",
		icon: SlidersHorizontal,
		title: "Startup variables",
	},
	{
		description:
			"Ask the built-in assistant to read logs, tweak configs or diagnose a crash — it acts through the same panel APIs you do.",
		icon: Bot,
		title: "AI admin assistant",
	},
	{
		description:
			"Servers run on Hetzner's network with always-on DDoS protection and a firewall that only opens your game's ports.",
		icon: ShieldCheck,
		title: "DDoS-protected network",
	},
] as const;

const STEPS = [
	{
		body: "Minecraft Java or Bedrock, Counter-Strike 2 or Team Fortress 2. Sensible defaults, every variable editable.",
		title: "Pick a game",
	},
	{
		body: "Choose a plan sized for your community and the region closest to your players.",
		title: "Choose plan & region",
	},
	{
		body: "Pay through Polar. Alchemy provisions a firewall, volume, floating IP and VM, then the agent installs the game.",
		title: "Check out",
	},
	{
		body: "Share the address and play. Manage everything from the panel — or let it hibernate when nobody's online.",
		title: "Connect & play",
	},
];

const FAQ: FaqItem[] = [
	{
		answer:
			"When auto-hibernate is enabled and your server has had no players for the idle window you choose, we gracefully stop the game and destroy the VM. Your Hetzner Volume (world, configs, mods) and your Floating IP (plus DNS name, where configured) are kept, so you only pay the small hibernated rate. Waking it re-creates the VM and attaches the same volume — usually in about a minute.",
		question: "What exactly happens when a server hibernates?",
	},
	{
		answer:
			"No. Each server is a dedicated Hetzner Cloud VM with its own memory and disk. Plans with dedicated vCPU (Inferno and Titan) also reserve physical cores for you.",
		question: "Is my server shared with other customers?",
	},
	{
		answer:
			"Yes. The file manager gives you full access to your data directory: upload plugin jars, Workshop collections, SourceMod, datapacks or entire modpacks. You can also switch server type (Paper, Fabric, Forge, NeoForge…) from startup variables.",
		question: "Can I install mods, plugins and custom maps?",
	},
	{
		answer: `We currently run in ${LOCATION_LIST.length} Hetzner locations: ${LOCATION_LIST.map((l) => l.city).join(", ")}. Shared-vCPU plans (${PLAN_LIST.filter(
			(p) => !p.dedicatedCpu
		)
			.map((p) => p.name)
			.join(
				", "
			)}) are available in the EU locations only; dedicated-vCPU plans run everywhere.`,
		question: "Which regions are available?",
	},
	{
		answer:
			"Billing is handled by Polar. You can upgrade, cancel or download invoices from the billing portal in your dashboard at any time. Deleting a server cancels its subscription and destroys its infrastructure.",
		question: "How does billing work?",
	},
	{
		answer:
			"For Counter-Strike 2 and Team Fortress 2, Valve requires a Game Server Login Token for public listing. You can paste one during setup or later in startup variables; private/LAN-style play works without it.",
		question: "Do I need a Steam GSLT?",
	},
];

export default function Home() {
	const cheapest = Math.min(...PLAN_LIST.map((p) => p.priceMonthlyCents));
	const cheapestHourly = Math.min(...PLAN_LIST.map((p) => p.priceHourlyCents));
	const teaserPlans = PLAN_LIST.slice(0, 3);

	return (
		<>
			{/* Hero */}
			<div className="relative overflow-hidden border-b">
				<div
					aria-hidden
					className="mask-radial-fade pointer-events-none absolute inset-0 bg-grid"
				/>
				<div className="relative mx-auto max-w-6xl px-4 pt-20 pb-16 text-center sm:px-6 sm:pt-28 sm:pb-24">
					<Link
						className="inline-flex items-center gap-2 rounded-full border bg-background px-3 py-1 text-muted-foreground text-xs transition-colors hover:border-foreground/25 hover:text-foreground"
						href={routes.pricing}
					>
						<span className="size-1.5 rounded-full bg-emerald-500" />
						Usage pricing from {formatCents(cheapestHourly)}/hour
						<ArrowRight className="size-3" />
					</Link>
					<h1 className="mx-auto mt-8 max-w-4xl text-balance font-semibold text-[44px] leading-[1.02] tracking-[-0.045em] sm:text-7xl">
						Game servers that deploy like Vercel.
					</h1>
					<p className="mx-auto mt-6 max-w-xl text-balance text-base text-muted-foreground leading-relaxed sm:text-lg">
						Minecraft, Counter-Strike 2 and Team Fortress 2 on isolated Hetzner
						VMs in under a minute. Full panel, live console, scale-to-zero.
					</p>
					<div className="mt-10 flex flex-wrap justify-center gap-3">
						<Link
							className={cn(
								buttonVariants({ size: "lg" }),
								"h-10 rounded-full px-5 text-sm"
							)}
							href={routes.deploy()}
						>
							Deploy a server
						</Link>
						<Link
							className={cn(
								buttonVariants({ size: "lg", variant: "outline" }),
								"h-10 rounded-full bg-transparent px-5 text-sm dark:bg-transparent"
							)}
							href={routes.pricing}
						>
							See pricing
						</Link>
					</div>
					<dl className="mx-auto mt-12 flex max-w-md items-center justify-center divide-x font-mono text-xs">
						<div className="px-5">
							<dt className="sr-only">Starting at</dt>
							<dd>
								<span className="text-foreground">{formatCents(cheapest)}</span>
								<span className="text-muted-foreground">/mo</span>
							</dd>
						</div>
						<div className="px-5">
							<dt className="sr-only">Regions</dt>
							<dd>
								<span className="text-foreground">{LOCATION_LIST.length}</span>
								<span className="text-muted-foreground"> regions</span>
							</dd>
						</div>
						<div className="px-5">
							<dt className="sr-only">Games</dt>
							<dd>
								<span className="text-foreground">{GAME_LIST.length}</span>
								<span className="text-muted-foreground"> games</span>
							</dd>
						</div>
					</dl>
					<TerminalDemo className="mx-auto mt-16 max-w-3xl" />
				</div>
			</div>

			{/* Games */}
			<Section id="games">
				<SectionHeading
					description="Opinionated defaults from the community's favourite images, with every startup variable and config file in reach."
					eyebrow="Games"
					title="Pick your game"
				/>
				<div className="grid gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2 lg:grid-cols-4">
					{GAME_LIST.map((game) => (
						<GameCard game={game} key={game.id} />
					))}
				</div>
			</Section>

			{/* Features */}
			<div className="border-t">
				<Section id="features">
					<SectionHeading
						description="Everything you expect from a premium game host, rebuilt on infrastructure-as-code."
						eyebrow="Platform"
						title="A fully featured panel on dedicated infrastructure"
					/>
					<div className="grid gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2 lg:grid-cols-3">
						{FEATURES.map(({ icon: Icon, title, description }) => (
							<div
								className="bg-background p-6 transition-colors hover:bg-foreground/[0.02] sm:p-8"
								key={title}
							>
								<Icon
									className="size-5 text-muted-foreground"
									strokeWidth={1.5}
								/>
								<h3 className="mt-5 font-medium text-[15px]">{title}</h3>
								<p className="mt-2 text-muted-foreground text-sm leading-relaxed">
									{description}
								</p>
							</div>
						))}
					</div>
					<div className="mt-12 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
						<p className="label-caps">Deploy close to your players</p>
						<ul className="flex flex-wrap gap-2">
							{LOCATION_LIST.map((loc) => (
								<li
									className="flex items-center gap-2 rounded-full border px-3 py-1 text-[13px]"
									key={loc.id}
								>
									{loc.city}
									<span className="font-mono text-muted-foreground text-xs">
										{loc.id}
									</span>
								</li>
							))}
						</ul>
					</div>
				</Section>
			</div>

			{/* How it works */}
			<div className="border-t">
				<Section id="how-it-works">
					<SectionHeading
						eyebrow="How it works"
						title="From zero to online in four steps"
					/>
					<ol className="grid gap-px overflow-hidden rounded-xl border bg-border md:grid-cols-4">
						{STEPS.map((step, i) => (
							<li className="bg-background p-6 sm:p-8" key={step.title}>
								<span className="font-mono text-muted-foreground text-xs">
									0{i + 1}
								</span>
								<h3 className="mt-6 font-medium text-[15px]">{step.title}</h3>
								<p className="mt-2 text-muted-foreground text-sm leading-relaxed">
									{step.body}
								</p>
							</li>
						))}
					</ol>
				</Section>
			</div>

			{/* Pricing teaser */}
			<div className="border-t">
				<Section id="pricing">
					<SectionHeading
						description="Flat monthly plans, or usage billing where you pay by the running hour and almost nothing while hibernated."
						eyebrow="Pricing"
						title="Simple, transparent pricing"
					/>
					<div className="grid gap-px overflow-hidden rounded-xl border bg-border md:grid-cols-3">
						{teaserPlans.map((plan) => (
							<div
								className="relative flex flex-col bg-background p-6 sm:p-8"
								key={plan.id}
							>
								<div className="flex items-center justify-between">
									<h3 className="font-medium text-[15px]">{plan.name}</h3>
									{plan.id === POPULAR_PLAN_ID ? (
										<span className="rounded-full border px-2 py-0.5 font-mono text-[10px] text-foreground uppercase tracking-wider">
											Popular
										</span>
									) : null}
								</div>
								<p className="mt-6 flex items-baseline gap-1">
									<span className="font-semibold text-4xl tracking-[-0.04em]">
										{formatCents(plan.priceMonthlyCents)}
									</span>
									<span className="text-muted-foreground text-sm">/mo</span>
								</p>
								<p className="mt-2 font-mono text-muted-foreground text-xs">
									{formatCents(plan.priceHourlyCents)}/h running ·{" "}
									{formatCents(plan.priceHibernatedHourlyCents)}/h hibernated
								</p>
								<ul className="mt-6 space-y-2 border-t pt-6 text-muted-foreground text-sm">
									<li>
										{plan.vcpu} vCPU{plan.dedicatedCpu ? " (dedicated)" : ""}
									</li>
									<li>{plan.memoryMb / 1024} GB RAM</li>
									<li>{plan.volumeGb} GB persistent volume</li>
								</ul>
							</div>
						))}
					</div>
					<div className="mt-8">
						<Link
							className={cn(
								buttonVariants({ variant: "outline" }),
								"rounded-full bg-transparent px-4 dark:bg-transparent"
							)}
							href={routes.pricing}
						>
							Compare all {PLAN_LIST.length} plans <ArrowRight />
						</Link>
					</div>
				</Section>
			</div>

			{/* FAQ */}
			<div className="border-t">
				<Section
					className="grid gap-10 lg:grid-cols-[1fr_2fr] lg:gap-16"
					id="faq"
				>
					<SectionHeading
						className="mb-0"
						eyebrow="FAQ"
						title="Questions, answered"
					/>
					<Faq items={FAQ} />
				</Section>
			</div>

			{/* CTA */}
			<div className="border-t">
				<Section>
					<div className="relative overflow-hidden rounded-xl border px-6 py-20 text-center">
						<div
							aria-hidden
							className="mask-radial-fade pointer-events-none absolute inset-0 bg-grid"
						/>
						<div className="relative">
							<h2 className="text-balance font-semibold text-3xl tracking-[-0.04em] sm:text-5xl">
								Your server is one click away.
							</h2>
							<p className="mx-auto mt-4 max-w-lg text-muted-foreground">
								Pick a game, a plan and a region. We handle the VM, the
								firewall, the volume and the install.
							</p>
							<Link
								className={cn(
									buttonVariants({ size: "lg" }),
									"mt-8 h-10 rounded-full px-5 text-sm"
								)}
								href={routes.deploy()}
							>
								Deploy now <ArrowRight />
							</Link>
						</div>
					</div>
				</Section>
			</div>

			<SiteFooter />
		</>
	);
}
