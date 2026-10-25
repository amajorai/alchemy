"use client";

import type { ChangeVersionResponse } from "@alchemy/shared/versions";
import {
	MINECRAFT_SERVER_TYPES,
	type MinecraftServerType,
} from "@alchemy/shared/versions";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layers, Loader2, TriangleAlert } from "lucide-react";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { panelKeys } from "@/lib/panel/queries";
import {
	asServerType,
	initialVersionChoice,
	LATEST_VERSION,
	needsDowngradeConfirmation,
	SERVER_TYPE_LABELS,
	sameSelection,
	selectableVersions,
} from "@/lib/panel/versions";
import { queryKeys } from "@/lib/query-keys";

import { usePanel } from "../panel-context";

function typeLabel(value: MinecraftServerType): string {
	return SERVER_TYPE_LABELS[value] ?? value;
}

function versionLabel(value: string): string {
	return value === LATEST_VERSION ? "Latest release" : value;
}

type IncompatibleMods = ChangeVersionResponse["incompatibleMods"];

const NO_MODS: IncompatibleMods = [];

function VersionForm({
	current,
	incompatible,
	onChanged,
}: {
	current: { configured: string; lastRunVersion: string | null; type: string };
	/** Held by VersionCard: the form remounts when the refetch changes `current`. */
	incompatible: IncompatibleMods;
	onChanged: (mods: IncompatibleMods) => void;
}) {
	const { server, can } = usePanel();
	const queryClient = useQueryClient();
	const typeId = useId();
	const versionId = useId();
	const downgradeId = useId();
	const backupId = useId();
	const initialType = asServerType(current.type) ?? "PAPER";
	const [type, setType] = useState<MinecraftServerType>(initialType);
	const [version, setVersion] = useState(() =>
		initialVersionChoice(current.configured)
	);
	const [confirmDowngrade, setConfirmDowngrade] = useState(false);
	const [backup, setBackup] = useState(true);

	const versions = useQuery({
		queryFn: () => api.minecraftVersions(type),
		queryKey: queryKeys.minecraftVersions(type, false),
		staleTime: 10 * 60_000,
	});
	const latest = versions.data?.latest ?? null;
	const downgrade = needsDowngradeConfirmation(
		current.lastRunVersion,
		version,
		latest
	);
	const unchanged = sameSelection(current, { type, version });
	const apply = useMutation({
		mutationFn: () =>
			api.version.change(server.id, {
				backup,
				confirmDowngrade: downgrade && confirmDowngrade,
				type,
				version,
			}),
		onError: (error) =>
			toast.error(`Could not change the version: ${errorMessage(error)}`),
		onMutate: () => onChanged(NO_MODS),
		onSuccess: (response) => {
			onChanged(response.incompatibleMods);
			setConfirmDowngrade(false);
			queryClient.invalidateQueries({ queryKey: panelKeys.version(server.id) });
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.server(server.id),
			});
			toast.success(
				response.restarting
					? `Switching to ${typeLabel(type)} ${versionLabel(version)}. The server restarts now.`
					: `Switched to ${typeLabel(type)} ${versionLabel(version)}. It applies on the next start.`
			);
		},
	});

	const onType = useCallback((value: MinecraftServerType | null) => {
		if (value) {
			setType(value);
			setVersion(LATEST_VERSION);
			setConfirmDowngrade(false);
		}
	}, []);
	const onVersion = useCallback((value: string | null) => {
		if (value) {
			setVersion(value);
			setConfirmDowngrade(false);
		}
	}, []);
	const onDowngrade = useCallback(
		(checked: boolean) => setConfirmDowngrade(checked),
		[]
	);
	const onBackup = useCallback((checked: boolean) => setBackup(checked), []);
	const onApply = useCallback(() => apply.mutate(), [apply]);

	const options = versions.data
		? selectableVersions(versions.data.versions)
		: [];
	const canApply =
		can("power") &&
		!unchanged &&
		!apply.isPending &&
		(!downgrade || confirmDowngrade);

	return (
		<>
			<CardContent className="grid gap-4 py-4">
				<div className="grid gap-3 sm:grid-cols-2">
					<div className="grid gap-1.5">
						<Label htmlFor={typeId}>Software</Label>
						<Select onValueChange={onType} value={type}>
							<SelectTrigger id={typeId}>
								<SelectValue>{typeLabel}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{MINECRAFT_SERVER_TYPES.map((item) => (
									<SelectItem key={item} value={item}>
										{SERVER_TYPE_LABELS[item]}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor={versionId}>Minecraft version</Label>
						{versions.isPending ? (
							<Skeleton className="h-8" />
						) : (
							<Select onValueChange={onVersion} value={version}>
								<SelectTrigger id={versionId}>
									<SelectValue>{versionLabel}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={LATEST_VERSION}>
										Latest release{latest ? ` (${latest})` : ""}
									</SelectItem>
									{options.map((item) => (
										<SelectItem key={item.version} value={item.version}>
											{item.version}
											{item.channel === "release" ? "" : ` · ${item.channel}`}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						)}
						{versions.isError ? (
							<p className="text-destructive text-xs">
								Couldn't load versions: {errorMessage(versions.error)}
							</p>
						) : null}
						{versions.data?.stale ? (
							<p className="text-muted-foreground text-xs">
								The version list may be out of date.
							</p>
						) : null}
					</div>
				</div>
				<p className="text-muted-foreground text-xs">
					World last saved with{" "}
					<span className="font-mono">
						{current.lastRunVersion ?? "unknown"}
					</span>
					. Mod and plugin jars are not updated for you.
				</p>
				{downgrade ? (
					<Alert variant="destructive">
						<TriangleAlert />
						<AlertTitle>This is a downgrade</AlertTitle>
						<AlertDescription className="grid gap-2">
							<p>
								Your world was saved with {current.lastRunVersion}. Older
								versions can corrupt chunks and lose items. Keep the backup on.
							</p>
							<div className="flex items-center gap-2">
								<Checkbox
									checked={confirmDowngrade}
									id={downgradeId}
									onCheckedChange={onDowngrade}
								/>
								<Label className="font-normal" htmlFor={downgradeId}>
									I understand and want to downgrade
								</Label>
							</div>
						</AlertDescription>
					</Alert>
				) : null}
				<div className="flex items-center gap-2">
					<Checkbox checked={backup} id={backupId} onCheckedChange={onBackup} />
					<Label className="font-normal" htmlFor={backupId}>
						Back up the server first
					</Label>
				</div>
				{incompatible.length > 0 ? (
					<Alert role="status">
						<TriangleAlert />
						<AlertTitle>Some mods may not work</AlertTitle>
						<AlertDescription>
							<ul className="list-disc pl-4">
								{incompatible.map((mod) => (
									<li key={mod.fileName}>
										{mod.title}{" "}
										<code className="font-mono text-xs">{mod.fileName}</code>
									</li>
								))}
							</ul>
						</AlertDescription>
					</Alert>
				) : null}
			</CardContent>
			<CardFooter className="justify-between gap-2">
				<p className="text-muted-foreground text-xs">
					{can("power")
						? "The server restarts to apply the change."
						: "Changing the version needs the Power permission."}
				</p>
				<Button disabled={!canApply} onClick={onApply}>
					{apply.isPending ? <Loader2 className="animate-spin" /> : null}
					Apply & restart
				</Button>
			</CardFooter>
		</>
	);
}

/** Minecraft Java software and version switcher (F7). Hidden on older APIs. */
export function VersionCard() {
	const { server, game } = usePanel();
	const query = useQuery({
		enabled: game.id === "minecraft-java",
		queryFn: () => api.version.get(server.id),
		queryKey: panelKeys.version(server.id),
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status < 500) && count < 2,
	});
	const [incompatible, setIncompatible] = useState<IncompatibleMods>(NO_MODS);
	if (game.id !== "minecraft-java" || query.isError) {
		return null;
	}
	const modpack = query.data && !asServerType(query.data.type);
	return (
		<Card className="scroll-mt-32" id="version">
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Layers className="size-4 text-muted-foreground" /> Version
				</CardTitle>
				<CardDescription>
					Switch the server software or Minecraft version. A backup is taken
					first.
				</CardDescription>
			</CardHeader>
			{query.isPending ? (
				<CardContent className="py-4">
					<Skeleton className="h-20" />
				</CardContent>
			) : null}
			{query.data && modpack ? (
				<CardContent className="py-4 text-muted-foreground text-sm">
					This server runs a modpack ({query.data.type}), which picks its own
					version. Change the pack in the Mods tab.
				</CardContent>
			) : null}
			{query.data && !modpack ? (
				<VersionForm
					current={query.data}
					incompatible={incompatible}
					key={`${query.data.type}-${query.data.configured}`}
					onChanged={setIncompatible}
				/>
			) : null}
		</Card>
	);
}
