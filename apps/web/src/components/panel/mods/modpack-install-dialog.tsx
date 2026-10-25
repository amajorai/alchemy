"use client";

import type {
	ModpackHit,
	ModpackPreflight,
	ModpackVersion,
} from "@alchemy/shared/modpacks";
import { getPlan } from "@alchemy/shared/plans";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@alchemy/ui/components/dialog";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { cn } from "@alchemy/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, TriangleAlert } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	canInstallModpack,
	diskBar,
	MODPACK_SOURCE_LABELS,
	memoryBar,
	type PreflightBar,
} from "@/lib/panel/modpacks";
import { panelKeys } from "@/lib/panel/queries";
import { queryKeys } from "@/lib/query-keys";

import { usePanel } from "../panel-context";

const NEWEST = "newest";

function versionLabel(version: ModpackVersion): string {
	const parts = [version.name];
	if (version.gameVersion) {
		parts.push(version.gameVersion);
	}
	if (version.type !== "release") {
		parts.push(version.type);
	}
	return parts.join(" · ");
}

function Bar({ label, bar }: { label: string; bar: PreflightBar }) {
	return (
		<div className="grid gap-1">
			<div className="flex items-center justify-between text-xs">
				<span className="font-medium">{label}</span>
				<span className={bar.ok ? "text-muted-foreground" : "text-destructive"}>
					{bar.text}
				</span>
			</div>
			<div
				aria-label={`${label}: ${bar.text}`}
				aria-valuemax={100}
				aria-valuemin={0}
				aria-valuenow={Math.round(bar.percent)}
				className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
				role="progressbar"
			>
				<div
					className={cn(
						"h-full rounded-full",
						bar.ok ? "bg-foreground" : "bg-red-500"
					)}
					style={{ width: `${bar.percent}%` }}
				/>
			</div>
		</div>
	);
}

function PreflightView({ preflight }: { preflight: ModpackPreflight }) {
	const { basePath, can } = usePanel();
	const disk = diskBar(preflight);
	const suggested = preflight.memory.suggestedPlanId
		? getPlan(preflight.memory.suggestedPlanId)
		: undefined;
	return (
		<div className="grid gap-3 rounded-md border p-3">
			<Bar bar={memoryBar(preflight)} label="Memory" />
			{disk ? <Bar bar={disk} label="Disk" /> : null}
			{suggested && !preflight.memory.ok ? (
				<p className="text-muted-foreground text-xs">
					{suggested.name} has enough memory for this pack.{" "}
					{can("billing") ? (
						<Link
							className="underline underline-offset-2 hover:text-foreground"
							href={`${basePath}/settings` as Route}
						>
							Change plan
						</Link>
					) : null}
				</p>
			) : null}
			{preflight.warnings.length > 0 ? (
				<ul className="list-disc pl-4 text-muted-foreground text-xs">
					{preflight.warnings.map((warning) => (
						<li key={warning}>{warning}</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

/** Preflight + install confirmation for one modpack (v4 F6). */
export function ModpackInstallDialog({
	hit,
	onClose,
}: {
	hit: ModpackHit | null;
	onClose: () => void;
}) {
	const { server, can } = usePanel();
	const queryClient = useQueryClient();
	const versionId = useId();
	const wipeId = useId();
	const backupId = useId();
	const forceId = useId();
	const [version, setVersion] = useState(NEWEST);
	const [wipeData, setWipeData] = useState(false);
	const [backup, setBackup] = useState(true);
	const [force, setForce] = useState(false);
	const open = hit !== null;
	const source = hit?.source ?? "modrinth";
	const packId = hit?.packId ?? "";
	const chosenVersion = version === NEWEST ? undefined : version;
	// Every exit path resets the choices, so the next pack starts from defaults.
	const close = useCallback(() => {
		setVersion(NEWEST);
		setWipeData(false);
		setBackup(true);
		setForce(false);
		onClose();
	}, [onClose]);

	const versions = useQuery({
		enabled: open,
		queryFn: () => api.modpacks.versions(server.id, source, packId),
		queryKey: panelKeys.modpackVersions(server.id, source, packId),
		staleTime: 10 * 60_000,
	});
	const preflight = useQuery({
		enabled: open,
		queryFn: () =>
			api.modpacks.preflight(server.id, {
				packId,
				source,
				versionId: chosenVersion,
			}),
		queryKey: [
			...panelKeys.modpackVersions(server.id, source, packId),
			"preflight",
			chosenVersion ?? NEWEST,
		],
		retry: false,
	});
	const install = useMutation({
		mutationFn: () =>
			api.modpacks.install(server.id, {
				backup,
				force,
				packId,
				source,
				versionId: chosenVersion,
				wipeData,
			}),
		onError: (error) => {
			if (
				error instanceof ApiRequestError &&
				error.code === "preflight_failed"
			) {
				toast.error(
					"The pack doesn't fit this server. Check the requirements."
				);
				preflight.refetch();
				return;
			}
			toast.error(`Could not install the pack: ${errorMessage(error)}`);
		},
		onSuccess: () => {
			toast.success(
				`Installing ${hit?.title ?? "the modpack"}. The server reinstalls and downloads it on start.`
			);
			queryClient.invalidateQueries({ queryKey: queryKeys.server(server.id) });
			close();
		},
	});

	const onOpenChange = useCallback(
		(next: boolean) => {
			if (!(next || install.isPending)) {
				close();
			}
		},
		[install.isPending, close]
	);
	const onVersion = useCallback((value: string | null) => {
		if (value) {
			setVersion(value);
			setForce(false);
		}
	}, []);
	const onWipe = useCallback((checked: boolean) => setWipeData(checked), []);
	const onBackup = useCallback((checked: boolean) => setBackup(checked), []);
	const onForce = useCallback((checked: boolean) => setForce(checked), []);
	const onInstall = useCallback(() => install.mutate(), [install]);

	const list = versions.data?.versions ?? [];
	const versionText = (value: string) => {
		if (value === NEWEST) {
			return "Newest version";
		}
		const match = list.find((item) => item.id === value);
		return match ? versionLabel(match) : value;
	};
	const ready =
		preflight.data !== undefined && canInstallModpack(preflight.data, force);

	return (
		<Dialog onOpenChange={onOpenChange} open={open}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>Install {hit?.title}</DialogTitle>
					<DialogDescription>
						From {MODPACK_SOURCE_LABELS[source]}. The server software is
						replaced by the pack and its loader, then the server reinstalls.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-4">
					<div className="grid gap-1.5">
						<Label htmlFor={versionId}>Version</Label>
						{versions.isPending ? (
							<Skeleton className="h-8" />
						) : (
							<Select onValueChange={onVersion} value={version}>
								<SelectTrigger id={versionId}>
									<SelectValue>{versionText}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={NEWEST}>Newest version</SelectItem>
									{list.map((item) => (
										<SelectItem key={item.id} value={item.id}>
											{versionLabel(item)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						)}
					</div>
					{preflight.isPending ? <Skeleton className="h-20" /> : null}
					{preflight.isError ? (
						<p className="text-destructive text-sm">
							Couldn't check the requirements: {errorMessage(preflight.error)}
						</p>
					) : null}
					{preflight.data ? <PreflightView preflight={preflight.data} /> : null}
					{preflight.data && !preflight.data.memory.ok ? (
						<div className="flex items-start gap-2">
							<Checkbox
								checked={force}
								id={forceId}
								onCheckedChange={onForce}
							/>
							<Label className="grid gap-0.5" htmlFor={forceId}>
								<span>Install anyway</span>
								<span className="font-normal text-muted-foreground text-xs">
									The pack may crash or lag with less memory than it needs.
								</span>
							</Label>
						</div>
					) : null}
					<div className="flex items-start gap-2">
						<Checkbox
							checked={backup}
							id={backupId}
							onCheckedChange={onBackup}
						/>
						<Label className="font-normal" htmlFor={backupId}>
							Back up the server first
						</Label>
					</div>
					<div className="flex items-start gap-2">
						<Checkbox checked={wipeData} id={wipeId} onCheckedChange={onWipe} />
						<Label className="grid gap-0.5" htmlFor={wipeId}>
							<span>Start with a fresh data folder</span>
							<span className="font-normal text-muted-foreground text-xs">
								Deletes worlds, configs and mods (the backup is kept).
								Recommended when switching packs.
							</span>
						</Label>
					</div>
					{wipeData && !backup ? (
						<Alert variant="destructive">
							<TriangleAlert />
							<AlertTitle>No backup</AlertTitle>
							<AlertDescription>
								Your current world is deleted permanently.
							</AlertDescription>
						</Alert>
					) : null}
				</div>
				<DialogFooter>
					<Button disabled={install.isPending} onClick={close} variant="ghost">
						Cancel
					</Button>
					<Button
						disabled={!(ready && can("power")) || install.isPending}
						onClick={onInstall}
						variant={wipeData ? "destructive" : "default"}
					>
						{install.isPending ? <Loader2 className="animate-spin" /> : null}
						{wipeData ? "Wipe & install" : "Install pack"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
