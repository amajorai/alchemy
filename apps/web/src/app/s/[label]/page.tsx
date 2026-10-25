import { GAMES } from "@alchemy/shared/games";
import { PUBLIC_STATUS_CACHE_SECONDS } from "@alchemy/shared/public-status";
import { cn } from "@alchemy/ui/lib/utils";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { CopyButton } from "@/components/copy-button";
import { GameIcon } from "@/components/game-icon";
import { AutoRefresh, WakeNow } from "@/components/public/public-actions";
import { api } from "@/lib/api";
import { badgeEmbedCode } from "@/lib/panel/network";
import {
	fetchPublicStatus,
	fetchTurnstileSiteKey,
	isTransitionalState,
	STATE_LABELS,
	stateDescription,
} from "@/lib/public-status";
import { routes } from "@/lib/routes";

/** Rendered on demand and cached; the API caches for the same time (v4 F12). */
export const revalidate = 20;

const REFRESH_MS = PUBLIC_STATUS_CACHE_SECONDS * 1000;
const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "";

export async function generateMetadata({
	params,
}: {
	params: Promise<{ label: string }>;
}): Promise<Metadata> {
	const { label } = await params;
	const result = await fetchPublicStatus(label);
	if (result.kind !== "ok") {
		return { robots: { index: false }, title: "Server status" };
	}
	const { status } = result;
	return {
		description: `${status.name}: ${STATE_LABELS[status.state]}. ${stateDescription(status)}`,
		title: `${status.name} status`,
	};
}

export default async function PublicStatusPage({
	params,
}: {
	params: Promise<{ label: string }>;
}) {
	const { label } = await params;
	const [result, siteKey] = await Promise.all([
		fetchPublicStatus(label),
		fetchTurnstileSiteKey(),
	]);
	if (result.kind === "not_found") {
		notFound();
	}
	if (result.kind === "unavailable") {
		return (
			<div className="mx-auto w-full max-w-2xl px-4 py-16 sm:px-6">
				<h1 className="font-semibold text-2xl tracking-[-0.03em]">
					Status unavailable
				</h1>
				<p className="mt-2 text-muted-foreground text-sm">
					We couldn't load this server's status. Try again in a moment.
				</p>
			</div>
		);
	}
	const { status } = result;
	const game = GAMES[status.gameId];
	const online = status.state === "online";
	const badgeUrl = api.public.badgeUrl(status.label);
	const pageUrl = `${SITE_URL}${routes.publicStatus(status.label)}`;
	const embed = badgeEmbedCode(badgeUrl, pageUrl, status.name);
	return (
		<div className="mx-auto w-full max-w-2xl space-y-8 px-4 py-12 sm:px-6 sm:py-16">
			<AutoRefresh
				active={isTransitionalState(status.state)}
				intervalMs={REFRESH_MS}
			/>
			<header>
				<h1 className="truncate font-semibold text-3xl tracking-[-0.03em]">
					{status.name}
				</h1>
				<p className="mt-1 flex items-center gap-1.5 text-[13px] text-muted-foreground">
					<GameIcon className="size-4" gameId={status.gameId} />
					{game.name}
					{status.version ? ` · ${status.version}` : ""}
				</p>
			</header>

			<section aria-live="polite" className="grid gap-3">
				<div className="flex items-center gap-2">
					<span
						aria-hidden
						className={cn(
							"size-1.5 rounded-full",
							online ? "bg-success" : "bg-muted-foreground/50",
							isTransitionalState(status.state) && "animate-pulse"
						)}
					/>
					<span className="font-medium text-sm">
						{STATE_LABELS[status.state]}
					</span>
				</div>
				<p className="text-muted-foreground text-sm">
					{stateDescription(status)}
				</p>
				{status.motd ? (
					<p className="text-[13px] text-muted-foreground">{status.motd}</p>
				) : null}
				{status.players && status.players.sample.length > 0 ? (
					<ul
						aria-label="Players online"
						className="flex flex-wrap gap-x-3 gap-y-1 text-[13px]"
					>
						{status.players.sample.map((player) => (
							<li key={player}>{player}</li>
						))}
					</ul>
				) : null}
				{status.state === "sleeping" && status.wake.available ? (
					<WakeNow
						label={status.label}
						requiresTurnstile={status.wake.requiresTurnstile}
						siteKey={siteKey}
					/>
				) : null}
			</section>

			{status.connectAddress ? (
				<section className="grid gap-1 border-t pt-6">
					<h2 className="text-[13px] text-muted-foreground">Address</h2>
					<div className="flex items-center gap-1">
						<code className="min-w-0 flex-1 truncate font-mono text-lg">
							{status.connectAddress}
						</code>
						<CopyButton label="Copy address" value={status.connectAddress} />
					</div>
				</section>
			) : null}

			<section className="grid gap-3 border-t pt-6">
				<h2 className="text-[13px] text-muted-foreground">Badge</h2>
				{/* biome-ignore lint/performance/noImgElement: the badge is an SVG served by the API. */}
				<img
					alt={`${status.name} status`}
					className="h-5 w-auto"
					height={20}
					src={badgeUrl}
					width={120}
				/>
				<div className="flex items-start gap-1 rounded-md border bg-card px-3 py-2">
					<code className="min-w-0 flex-1 break-all font-mono text-xs">
						{embed.markdown}
					</code>
					<CopyButton label="Copy Markdown" value={embed.markdown} />
				</div>
			</section>

			<p className="text-[13px] text-muted-foreground">
				Updated{" "}
				<time dateTime={status.updatedAt}>
					{new Date(status.updatedAt).toUTCString()}
				</time>
			</p>
		</div>
	);
}
