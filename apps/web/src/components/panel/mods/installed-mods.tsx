"use client";

import type { InstalledMod, ModTarget, ModVersion } from "@alchemy/shared/mods";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpCircle, Loader2, Package, Trash2 } from "lucide-react";
import { useCallback, useState } from "react";

import { api } from "@/lib/api";
import { formatAgo, formatBytes } from "@/lib/panel/format";
import {
	installedTitle,
	PLUGIN_SOURCE_LABELS,
	updateAvailable,
} from "@/lib/panel/mods";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";

function ModRow({
	mod,
	busy,
	onRemove,
	onUpdate,
}: {
	mod: InstalledMod;
	busy: boolean;
	onRemove: (mod: InstalledMod) => void;
	onUpdate: (mod: InstalledMod, version: ModVersion) => void;
}) {
	const { server } = usePanel();
	const projectId = mod.modrinth?.projectId ?? "";
	const versions = useQuery({
		enabled: Boolean(mod.modrinth && !mod.disabled),
		queryFn: () => api.mods.versions(server.id, projectId),
		queryKey: panelKeys.modVersions(server.id, projectId),
		staleTime: 10 * 60_000,
	});
	const newer = updateAvailable(mod, versions.data?.versions);
	const remove = useCallback(() => onRemove(mod), [mod, onRemove]);
	const update = useCallback(() => {
		if (newer) {
			onUpdate(mod, newer);
		}
	}, [mod, newer, onUpdate]);
	return (
		<li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center">
			<div className="flex min-w-0 flex-1 items-center gap-3">
				<span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
					<Package className="size-4" />
				</span>
				<div className="min-w-0">
					<p className="flex flex-wrap items-center gap-2 font-medium text-sm">
						<span className="truncate">{installedTitle(mod)}</span>
						{mod.modrinth ? (
							<Badge variant="outline">{mod.modrinth.versionNumber}</Badge>
						) : null}
						{!mod.modrinth && mod.source ? (
							<Badge variant="outline">
								{PLUGIN_SOURCE_LABELS[mod.source.kind]} ·{" "}
								{mod.source.versionNumber}
							</Badge>
						) : null}
						{mod.disabled ? <Badge variant="secondary">Disabled</Badge> : null}
						{newer ? (
							<Badge
								title={`Version ${newer.versionNumber}`}
								variant="secondary"
							>
								Update available
							</Badge>
						) : null}
					</p>
					<p className="truncate text-muted-foreground text-xs tabular-nums">
						<span className="font-mono">{mod.path}</span> ·{" "}
						{formatBytes(mod.sizeBytes)} · modified {formatAgo(mod.modifiedAt)}
					</p>
				</div>
			</div>
			<div className="flex shrink-0 items-center gap-1">
				{newer ? (
					<Button disabled={busy} onClick={update} size="sm" variant="outline">
						<ArrowUpCircle /> Update to {newer.versionNumber}
					</Button>
				) : null}
				<Button
					aria-label={`Remove ${mod.fileName}`}
					disabled={busy}
					onClick={remove}
					size="icon-sm"
					variant="ghost"
				>
					<Trash2 />
				</Button>
			</div>
		</li>
	);
}

/** Jars in plugins/ or mods/, matched to Modrinth where possible. */
export function InstalledMods({
	target,
	mods,
	busy,
	onRemove,
	onUpdate,
	removing,
}: {
	target: ModTarget;
	mods: InstalledMod[];
	busy: boolean;
	removing: boolean;
	onRemove: (mod: InstalledMod) => void;
	onUpdate: (mod: InstalledMod, version: ModVersion) => void;
}) {
	const [confirm, setConfirm] = useState<InstalledMod | null>(null);
	const askRemove = useCallback((mod: InstalledMod) => setConfirm(mod), []);
	const onOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setConfirm(null);
		}
	}, []);
	const doRemove = useCallback(() => {
		if (confirm) {
			onRemove(confirm);
		}
		setConfirm(null);
	}, [confirm, onRemove]);
	const sorted = [...mods].sort((a, b) =>
		installedTitle(a).localeCompare(installedTitle(b))
	);
	const kind = target.kind === "plugin" ? "plugins" : "mods";
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					Installed {kind}
					<span className="ml-2 font-normal text-muted-foreground text-sm tabular-nums">
						{mods.length}
					</span>
				</CardTitle>
				<CardDescription>
					Everything in <code className="font-mono">{target.directory}/</code>,
					including jars you uploaded yourself.
				</CardDescription>
			</CardHeader>
			<CardContent className="py-4">
				{sorted.length === 0 ? (
					<p className="py-6 text-center text-muted-foreground text-sm">
						No {kind} installed yet.
					</p>
				) : (
					<ul className="divide-y">
						{sorted.map((mod) => (
							<ModRow
								busy={busy}
								key={mod.path}
								mod={mod}
								onRemove={askRemove}
								onUpdate={onUpdate}
							/>
						))}
					</ul>
				)}
			</CardContent>
			<AlertDialog onOpenChange={onOpenChange} open={confirm !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							Remove {confirm ? installedTitle(confirm) : ""}?
						</AlertDialogTitle>
						<AlertDialogDescription>
							The jar is deleted from {target.directory}/. Its config folder is
							kept. Restart the server to unload it.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							disabled={removing}
							onClick={doRemove}
							variant="destructive"
						>
							{removing ? <Loader2 className="animate-spin" /> : null}
							Remove
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
