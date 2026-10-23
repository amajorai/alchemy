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
	Globe2,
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
import { routes } from "@/lib/routes";

const FEATURES = [
	{
		description:
			"Every server is its own Hetzner Cloud VM with dedicated RAM and NVMe — no noisy neighbours sharing a container host.",
		icon: Cpu,
		title: "An instant VM per server",
	},
	{
		description:
			"Idle servers hibernate automatically: the VM is destroyed, your world and IP address are kept, and it wakes on demand.",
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
		body: "Pay through Polar. Alchemy provisions a firewall, volume, IP and VM, then the agent installs the game.",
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
			"When auto-hibernate is enabled and your server has had no players for the idle window you choose, we gracefully stop the game and destroy the VM. Your Hetzner Volume (world, configs, mods) and your address are kept, so you only pay the small hibernated rate. Waking it re-creates the VM and attaches the same volume — usually in about a minute.",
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
		answer: `We currently run in ${LOCATION_LIST.length} Hetzner locations: ${LOCATION_LIST.map((l) => l.city).join(", ")}.`,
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
					className="absolute inset-0 bg-grid [mask-image:radial-gradient(ellipse_at_top,black_30%,transparent_75%)]"
				/>
				<div
					aria-hidden
					className="absolute -top-40 left-1/2 h-[480px] w-[900px] -translate-x-1/2 rounded-full bg-gradient-to-r from-violet-600/25 via-fuchsia-500/15 to-cyan-500/25 blur-3xl"
				/>
				<div className="relative mx-auto grid max-w-7xl items-center gap-12 px-4 py-20 sm:py-28 lg:grid-cols-2">
					<div>
						<Link
							className="mb-6 inline-flex items-center gap-2 border bg-background/60 px-3 py-1 text-muted-foreground text-xs backdrop-blur hover:text-foreground"
							href={routes.pricing}
						>
							<span className="size-1.5 rounded-full bg-emerald-500" />
							Usage pricing from {formatCents(cheapestHourly)}/hour
							<ArrowRight className="size-3" />
						</Link>
						<h1 className="text-balance font-semibold text-4xl tracking-tight sm:text-6xl">
							Game servers that deploy{" "}
							<span className="bg-gradient-to-r from-violet-500 to-cyan-400 bg-clip-text text-transparent">
								like Vercel
							</span>
						</h1>
						<p className="mt-6 max-w-xl text-balance text-lg text-muted-foreground">
							Spin up Minecraft, Counter-Strike 2 and Team Fortress 2 servers on
							isolated Hetzner VMs in under a minute. A full control panel, live
							console and scale-to-zero hibernation included.
						</p>
						<div className="mt-8 flex flex-wrap gap-3">
							<Link
								className={cn(
									buttonVariants({ size: "lg" }),
									"h-11 px-5 text-sm"
								)}
								href={routes.deploy()}
							>
								Deploy a server <ArrowRight />
							</Link>
							<Link
								className={cn(
									buttonVariants({ size: "lg", variant: "outline" }),
									"h-11 px-5 text-sm"
								)}
								href={routes.pricing}
							>
								See pricing
							</Link>
						</div>
						<dl className="mt-10 grid max-w-md grid-cols-3 gap-6 text-sm">
							<div>
								<dt className="text-muted-foreground">Starting at</dt>
								<dd className="font-semibold text-lg">
									{formatCents(cheapest)}/mo
								</dd>
							</div>
							<div>
								<dt className="text-muted-foreground">Regions</dt>
								<dd className="font-semibold text-lg">
									{LOCATION_LIST.length}
								</dd>
							</div>
							<div>
								<dt className="text-muted-foreground">Games</dt>
								<dd className="font-semibold text-lg">{GAME_LIST.length}</dd>
							</div>
						</dl>
					</div>
					<TerminalDemo />
				</div>
			</div>

			{/* Games */}
			<Section id="games">
				<SectionHeading
					description="Opinionated defaults from the community's favourite images, with every startup variable and config file in reach."
					eyebrow="Games"
					title="Pick your game"
				/>
				<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
					{GAME_LIST.map((game) => (
						<GameCard game={game} key={game.id} />
					))}
				</div>
			</Section>

			{/* Features */}
			<div className="border-y bg-muted/20">
				<Section id="features">
					<SectionHeading
						description="Everything you expect from a premium game host, rebuilt on infrastructure-as-code."
						eyebrow="Platform"
						title="A fully featured panel on dedicated infrastructure"
					/>
					<div className="grid gap-px overflow-hidden border bg-border sm:grid-cols-2 lg:grid-cols-3">
						{FEATURES.map(({ icon: Icon, title, description }) => (
							<div className="bg-background p-6" key={title}>
								<div className="mb-4 flex size-9 items-center justify-center border bg-muted/50">
									<Icon className="size-4 text-violet-500 dark:text-violet-400" />
								</div>
								<h3 className="font-medium text-base">{title}</h3>
								<p className="mt-2 text-muted-foreground text-sm leading-relaxed">
									{description}
								</p>
							</div>
						))}
					</div>
					<div className="mt-10 flex flex-col items-center gap-4">
						<p className="flex items-center gap-2 text-muted-foreground text-sm">
							<Globe2 className="size-4" /> Deploy close to your players
						</p>
						<ul className="flex flex-wrap justify-center gap-2">
							{LOCATION_LIST.map((loc) => (
								<li
									className="flex items-center gap-2 border bg-background px-3 py-1.5 text-sm"
									key={loc.id}
								>
									<span aria-hidden>{loc.flag}</span>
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
			<Section id="how-it-works">
				<SectionHeading
					eyebrow="How it works"
					title="From zero to online in four steps"
				/>
				<ol className="grid gap-6 md:grid-cols-4">
					{STEPS.map((step, i) => (
						<li className="relative border p-6" key={step.title}>
							<span className="font-mono text-muted-foreground text-xs">
								0{i + 1}
							</span>
							<h3 className="mt-3 font-medium text-base">{step.title}</h3>
							<p className="mt-2 text-muted-foreground text-sm leading-relaxed">
								{step.body}
							</p>
						</li>
					))}
				</ol>
			</Section>

			{/* Pricing teaser */}
			<div className="border-y bg-muted/20">
				<Section id="pricing">
					<SectionHeading
						description="Flat monthly plans, or usage billing where you pay by the running hour and almost nothing while hibernated."
						eyebrow="Pricing"
						title="Simple, transparent pricing"
					/>
					<div className="grid gap-4 md:grid-cols-3">
						{teaserPlans.map((plan) => (
							<div
								className={cn(
									"relative flex flex-col border bg-background p-6",
									plan.highlight &&
										"border-violet-500/60 ring-1 ring-violet-500/30"
								)}
								key={plan.id}
							>
								{plan.highlight ? (
									<span className="absolute -top-2.5 left-6 bg-violet-600 px-2 py-0.5 font-medium text-[11px] text-white">
										Most popular
									</span>
								) : null}
								<h3 className="font-medium">{plan.name}</h3>
								<p className="mt-3">
									<span className="font-semibold text-3xl">
										{formatCents(plan.priceMonthlyCents)}
									</span>
									<span className="text-muted-foreground text-sm">/mo</span>
								</p>
								<p className="mt-1 text-muted-foreground text-xs">
									or {formatCents(plan.priceHourlyCents)}/h running ·{" "}
									{formatCents(plan.priceHibernatedHourlyCents)}/h hibernated
								</p>
								<ul className="mt-5 space-y-1.5 text-sm">
									<li>
										{plan.vcpu} vCPU{plan.dedicatedCpu ? " (dedicated)" : ""}
									</li>
									<li>{plan.memoryMb / 1024} GB RAM</li>
									<li>{plan.volumeGb} GB persistent volume</li>
								</ul>
							</div>
						))}
					</div>
					<div className="mt-8 text-center">
						<Link
							className={buttonVariants({ variant: "outline" })}
							href={routes.pricing}
						>
							Compare all {PLAN_LIST.length} plans <ArrowRight />
						</Link>
					</div>
				</Section>
			</div>

			{/* FAQ */}
			<Section id="faq">
				<SectionHeading eyebrow="FAQ" title="Questions, answered" />
				<Faq items={FAQ} />
			</Section>

			{/* CTA */}
			<Section className="pt-0">
				<div className="relative overflow-hidden border bg-zinc-950 px-6 py-16 text-center text-white">
					<div
						aria-hidden
						className="absolute inset-0 bg-gradient-to-br from-violet-600/30 via-transparent to-cyan-500/20"
					/>
					<div className="relative">
						<h2 className="text-balance font-semibold text-3xl tracking-tight">
							Your server is one click away
						</h2>
						<p className="mx-auto mt-3 max-w-lg text-zinc-400">
							Pick a game, a plan and a region. We handle the VM, the firewall,
							the volume and the install.
						</p>
						<Link
							className={cn(
								buttonVariants({ size: "lg" }),
								"mt-8 h-11 bg-white px-6 text-sm text-zinc-950 hover:bg-zinc-200"
							)}
							href={routes.deploy()}
						>
							Deploy now <ArrowRight />
						</Link>
					</div>
				</div>
			</Section>

			<SiteFooter />
		</>
	);
}
