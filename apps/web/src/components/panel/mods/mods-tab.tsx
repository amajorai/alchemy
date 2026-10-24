"use client";

import type {
	InstalledMod,
	InstallModResponse,
	ModSearchHit,
	ModVersion,
} from "@alchemy/shared/mods";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useQuery } from "@tanstack/react-query";
import {
	ExternalLink,
	Loader2,
	Puzzle,
	RotateCw,
	TriangleAlert,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { useCallback, useState } from "react";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	effectiveVariable,
	groupVariables,
	hitSource,
	WORKSHOP_LINKS,
} from "@/lib/panel/mods";
import { panelKeys } from "@/lib/panel/queries";

import { agentAvailable, usePanel } from "../panel-context";
import { VariablesCard } from "../settings/variables-card";
import { PermissionGate } from "../state-screens";
import { usePanelActions } from "../use-panel-actions";
import { InstalledMods } from "./installed-mods";
import { ModSearch } from "./mod-search";
import { ModpacksSection } from "./modpacks-section";
import { useModActions } from "./use-mod-actions";

function RestartBanner({ onDismiss }: { onDismiss: () => void }) {
	const { server, can } = usePanel();
	const { power } = usePanelActions(server);
	const restart = useCallback(() => {
		power.mutate("restart", { onSuccess: onDismiss });
	}, [onDismiss, power]);
	const running = server.powerState === "running";
	return (
		<Alert>
			<RotateCw />
			<AlertTitle>Restart required</AlertTitle>
			<AlertDescription className="flex flex-wrap items-center gap-2">
				New jars load the next time the server starts.
				{can("power") && running ? (
					<Button
						disabled={power.isPending}
						onClick={restart}
						size="xs"
						variant="outline"
					>
						{power.isPending ? <Loader2 className="animate-spin" /> : null}
						Restart now
					</Button>
				) : null}
				<Button onClick={onDismiss} size="xs" variant="ghost">
					Dismiss
				</Button>
			</AlertDescription>
		</Alert>
	);
}

function ModrinthSection() {
	const { server, basePath } = usePanel();
	const [restartNeeded, setRestartNeeded] = useState(false);
	const [installingProjectId, setInstallingProjectId] = useState<string | null>(
		null
	);
	const query = useQuery({
		enabled: agentAvailable(server),
		queryFn: () => api.mods.list(server.id),
		queryKey: panelKeys.mods(server.id),
	});
	const onInstalled = useCallback((result: InstallModResponse) => {
		if (result.restartRequired) {
			setRestartNeeded(true);
		}
	}, []);
	const { install, remove, update } = useModActions(onInstalled);
	const dismiss = useCallback(() => setRestartNeeded(false), []);
	const onInstall = useCallback(
		(hit: ModSearchHit, version?: ModVersion) => {
			setInstallingProjectId(hit.projectId);
			install.mutate(
				{
					projectId: hit.projectId,
					source: hitSource(hit),
					title: hit.title,
					versionId: version?.id,
				},
				{ onSettled: () => setInstallingProjectId(null) }
			);
		},
		[install]
	);
	const onRemove = useCallback(
		(mod: InstalledMod) => remove.mutate(mod),
		[remove]
	);
	const onUpdate = useCallback(
		(mod: InstalledMod, version: ModVersion) =>
			update.mutate({ mod, versionId: version.id }),
		[update]
	);

	if (!agentAvailable(server)) {
		return (
			<Alert>
				<Puzzle />
				<AlertTitle>Server offline</AlertTitle>
				<AlertDescription>
					Installing and listing plugins needs the server to be awake. Wake or
					start it to manage them.
				</AlertDescription>
			</Alert>
		);
	}
	if (query.isPending) {
		return <Skeleton className="h-64 w-full rounded-xl" />;
	}
	if (query.isError) {
		return (
			<Alert variant="destructive">
				<TriangleAlert />
				<AlertTitle>Couldn't load mods</AlertTitle>
				<AlertDescription>{errorMessage(query.error)}</AlertDescription>
			</Alert>
		);
	}
	const { target, mods, reason } = query.data;
	if (!target) {
		return (
			<Alert>
				<Puzzle />
				<AlertTitle>This server type can't load plugins or mods</AlertTitle>
				<AlertDescription>
					{reason ??
						"Switch Server type to Paper (plugins) or Fabric (mods) in Settings."}{" "}
					<Link
						className="underline underline-offset-2"
						href={`${basePath}/settings` as Route}
					>
						Open settings
					</Link>
				</AlertDescription>
			</Alert>
		);
	}
	return (
		<div className="grid gap-4">
			{restartNeeded ? <RestartBanner onDismiss={dismiss} /> : null}
			<InstalledMods
				busy={remove.isPending || update.isPending}
				mods={mods}
				onRemove={onRemove}
				onUpdate={onUpdate}
				removing={remove.isPending}
				target={target}
			/>
			<ModSearch
				installed={mods}
				installingProjectId={installingProjectId}
				onInstall={onInstall}
				target={target}
			/>
		</div>
	);
}

function ModpackCard() {
	const { game, server } = usePanel();
	const variables = groupVariables(game, "modpack");
	if (variables.length === 0) {
		return null;
	}
	const type = effectiveVariable(game, server.variables, "TYPE")?.toUpperCase();
	const active =
		type === "MODRINTH" || type === "AUTO_CURSEFORGE" || type === "FTBA";
	return (
		<VariablesCard
			description={
				<>
					Advanced: set the pack variables by hand. Most packs are easier to
					install from Modpacks above, which also takes a backup first.
				</>
			}
			title="Modpack variables"
			variables={variables}
		>
			<p className="flex items-start gap-1.5 text-muted-foreground text-xs">
				<TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
				{active
					? "This server runs a modpack. Changing the pack or switching the server type rebuilds the server files; back up your world first."
					: "Switching the server type to a modpack type rebuilds the server files; back up your world first."}
			</p>
		</VariablesCard>
	);
}

function WorkshopCard() {
	const { game } = usePanel();
	const variables = groupVariables(game, "workshop");
	if (variables.length === 0) {
		return null;
	}
	const link = WORKSHOP_LINKS[game.id];
	return (
		<VariablesCard
			description={
				game.id === "tf2"
					? "Workshop maps need a Steam Web API key. Then set the start map in Settings to workshop/<id>."
					: "Load a Workshop map or a whole collection on start. When set, the start map and map group in Settings are ignored."
			}
			title="Steam Workshop"
			variables={variables}
		>
			{link ? (
				<a
					className="inline-flex items-center gap-1 text-muted-foreground text-xs underline-offset-2 hover:text-foreground hover:underline"
					href={link}
					rel="noopener noreferrer"
					target="_blank"
				>
					Browse the {game.shortName} Workshop{" "}
					<ExternalLink className="size-3" />
				</a>
			) : null}
		</VariablesCard>
	);
}

function ModsContent() {
	const { game } = usePanel();
	if (game.id === "minecraft-java") {
		return (
			<div className="grid gap-4">
				<ModrinthSection />
				<ModpacksSection />
				<ModpackCard />
			</div>
		);
	}
	if (groupVariables(game, "workshop").length > 0) {
		return <WorkshopCard />;
	}
	return (
		<Empty className="rounded-xl border border-dashed py-16">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<Puzzle />
				</EmptyMedia>
				<EmptyTitle>No mod support for {game.shortName} yet</EmptyTitle>
				<EmptyDescription>
					Add-ons can still be uploaded through the Files tab.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/** Mods tab (F4): Modrinth plugins/mods + modpacks for Java, Workshop for Source. */
export function ModsTab() {
	return (
		<PermissionGate permission="mods">
			<ModsContent />
		</PermissionGate>
	);
}
