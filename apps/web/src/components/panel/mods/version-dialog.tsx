"use client";

import type { ModSearchHit, ModVersion } from "@alchemy/shared/mods";
import { primaryModFile } from "@alchemy/shared/mods";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@alchemy/ui/components/dialog";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useQuery } from "@tanstack/react-query";
import { Download, Loader2 } from "lucide-react";
import { useCallback, useState } from "react";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatBytes, formatDateTime } from "@/lib/panel/format";
import { formatCount, hitSource, sortVersions } from "@/lib/panel/mods";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";

const TYPE_VARIANT: Record<
	ModVersion["versionType"],
	"default" | "secondary" | "outline"
> = {
	alpha: "outline",
	beta: "secondary",
	release: "default",
};

function VersionRow({
	version,
	installing,
	installed,
	onInstall,
}: {
	version: ModVersion;
	installing: boolean;
	installed: boolean;
	onInstall: (version: ModVersion) => void;
}) {
	const onClick = useCallback(() => onInstall(version), [onInstall, version]);
	const file = primaryModFile(version);
	const required = version.dependencies.filter(
		(dependency) => dependency.dependencyType === "required"
	).length;
	return (
		<li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center">
			<div className="min-w-0 flex-1 space-y-1">
				<p className="flex flex-wrap items-center gap-2 font-medium text-sm">
					{version.versionNumber}
					<Badge
						className="capitalize"
						variant={TYPE_VARIANT[version.versionType]}
					>
						{version.versionType}
					</Badge>
					{installed ? <Badge variant="secondary">Installed</Badge> : null}
				</p>
				<p className="truncate text-muted-foreground text-xs">
					{version.gameVersions.slice(0, 6).join(", ")}
					{version.gameVersions.length > 6 ? "…" : ""} ·{" "}
					{version.loaders.join(", ")}
				</p>
				<p className="text-muted-foreground text-xs">
					{formatDateTime(version.datePublished)} ·{" "}
					{formatCount(version.downloads)} downloads
					{file ? ` · ${formatBytes(file.size)}` : ""}
					{required > 0
						? ` · ${required} required dependenc${required === 1 ? "y" : "ies"}`
						: ""}
				</p>
			</div>
			<Button
				disabled={installing || installed || !file}
				onClick={onClick}
				size="sm"
				variant="outline"
			>
				{installing ? <Loader2 className="animate-spin" /> : <Download />}
				Install
			</Button>
		</li>
	);
}

/** Version picker for one project of any source (compatible versions only). */
export function VersionDialog({
	hit,
	installedVersionIds,
	installing,
	onClose,
	onInstall,
}: {
	hit: ModSearchHit | null;
	installedVersionIds: ReadonlySet<string>;
	installing: boolean;
	onClose: () => void;
	onInstall: (hit: ModSearchHit, version: ModVersion) => void;
}) {
	const { server } = usePanel();
	const [pendingId, setPendingId] = useState<string | null>(null);
	const query = useQuery({
		enabled: hit !== null,
		queryFn: () =>
			api.mods.versions(
				server.id,
				hit?.projectId ?? "",
				hit ? hitSource(hit) : undefined
			),
		queryKey: panelKeys.modVersions(
			server.id,
			hit?.projectId ?? "",
			hit ? hitSource(hit) : undefined
		),
		staleTime: 10 * 60_000,
	});
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!open) {
				onClose();
			}
		},
		[onClose]
	);
	const install = useCallback(
		(version: ModVersion) => {
			if (hit) {
				setPendingId(version.id);
				onInstall(hit, version);
			}
		},
		[hit, onInstall]
	);
	const versions = sortVersions(query.data?.versions ?? []);

	let body: React.ReactNode;
	if (query.isPending) {
		body = (
			<div className="space-y-2">
				<Skeleton className="h-14" />
				<Skeleton className="h-14" />
				<Skeleton className="h-14" />
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load versions: {errorMessage(query.error)}
			</p>
		);
	} else if (versions.length === 0) {
		body = (
			<p className="text-muted-foreground text-sm">
				No version of {hit?.title} supports this server's loader and Minecraft
				version.
			</p>
		);
	} else {
		body = (
			<ul className="max-h-[55vh] divide-y overflow-y-auto pr-1">
				{versions.map((version) => (
					<VersionRow
						installed={installedVersionIds.has(version.id)}
						installing={installing && pendingId === version.id}
						key={version.id}
						onInstall={install}
						version={version}
					/>
				))}
			</ul>
		);
	}

	return (
		<Dialog onOpenChange={onOpenChange} open={hit !== null}>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>{hit?.title} versions</DialogTitle>
					<DialogDescription>
						Compatible with this server. Required dependencies aren't installed
						automatically — install them from search.
					</DialogDescription>
				</DialogHeader>
				{body}
			</DialogContent>
		</Dialog>
	);
}
