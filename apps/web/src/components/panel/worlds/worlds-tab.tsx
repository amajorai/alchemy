"use client";

import {
	supportsWorlds,
	WORLD_SEED_MAX_CHARS,
	type WorldInfo,
	type WorldsResponse,
} from "@alchemy/shared/worlds";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@alchemy/ui/components/dialog";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Progress } from "@alchemy/ui/components/progress";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Check,
	Download,
	Globe2,
	Loader2,
	RotateCcw,
	Trash2,
	Upload,
} from "lucide-react";
import { useCallback, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatBytes } from "@/lib/panel/format";
import { panelKeys } from "@/lib/panel/queries";
import {
	isImportableWorldFile,
	uniqueWorldName,
	uploadedWorldPath,
	WORLD_UPLOAD_DIR,
	worldFileAccept,
	worldNameFromFile,
} from "@/lib/panel/worlds";
import { queryKeys } from "@/lib/query-keys";

import { usePanel } from "../panel-context";
import { AgentGate, PermissionGate } from "../state-screens";

type Action =
	| { kind: "activate"; world: WorldInfo }
	| { kind: "reset"; world: WorldInfo }
	| { kind: "delete"; world: WorldInfo }
	| null;

const LAYOUT_LABELS: Record<WorldsResponse["layout"], string> = {
	bedrock: "Bedrock",
	"java-split": "Paper layout",
	"java-vanilla": "Vanilla layout",
};

function useWorldsMutation<TInput>(
	run: (input: TInput) => Promise<WorldsResponse>,
	success: (input: TInput) => string
) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: run,
		onError: (error) => toast.error(errorMessage(error)),
		onSuccess: (data, input) => {
			queryClient.setQueryData(panelKeys.worlds(server.id), data);
			queryClient.invalidateQueries({ queryKey: panelKeys.backups(server.id) });
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.server(server.id),
			});
			toast.success(success(input));
		},
	});
}

function WorldRow({
	world,
	canWrite,
	busy,
	onAction,
}: {
	world: WorldInfo;
	canWrite: boolean;
	busy: boolean;
	onAction: (action: Action) => void;
}) {
	const { server, can } = usePanel();
	const [downloading, setDownloading] = useState(false);
	const activate = useCallback(
		() => onAction({ kind: "activate", world }),
		[onAction, world]
	);
	const reset = useCallback(
		() => onAction({ kind: "reset", world }),
		[onAction, world]
	);
	const remove = useCallback(
		() => onAction({ kind: "delete", world }),
		[onAction, world]
	);
	const download = useCallback(async () => {
		setDownloading(true);
		try {
			const { path } = await api.worlds.download(server.id, world.name);
			window.location.assign(api.files.downloadUrl(server.id, path));
		} catch (error) {
			toast.error(`Could not export ${world.name}: ${errorMessage(error)}`);
		} finally {
			setDownloading(false);
		}
	}, [server.id, world.name]);
	const canPower = can("power");
	return (
		<li className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center">
			<div className="min-w-0 flex-1">
				<p className="flex flex-wrap items-center gap-2 font-medium text-sm">
					<span className="truncate">{world.name}</span>
					{world.active ? (
						<Badge>
							<Check /> Active
						</Badge>
					) : null}
				</p>
				<p className="truncate font-mono text-muted-foreground text-xs">
					{world.path}
					{world.sizeBytes === null ? "" : ` · ${formatBytes(world.sizeBytes)}`}
					{world.modifiedAt ? ` · played ${formatAgo(world.modifiedAt)}` : ""}
					{world.seed ? ` · seed ${world.seed}` : ""}
				</p>
			</div>
			<div className="flex flex-wrap gap-1">
				{world.active || !(canWrite && canPower) ? null : (
					<Button
						disabled={busy}
						onClick={activate}
						size="xs"
						variant="outline"
					>
						Activate
					</Button>
				)}
				{canWrite ? (
					<Button
						aria-label={`Export and download ${world.name}`}
						disabled={busy || downloading}
						onClick={download}
						size="xs"
						variant="ghost"
					>
						{downloading ? <Loader2 className="animate-spin" /> : <Download />}
						Download
					</Button>
				) : null}
				{canWrite && canPower ? (
					<Button disabled={busy} onClick={reset} size="xs" variant="ghost">
						<RotateCcw /> Reset
					</Button>
				) : null}
				{canWrite && !world.active ? (
					<Button
						aria-label={`Delete ${world.name}`}
						disabled={busy}
						onClick={remove}
						size="icon-xs"
						variant="ghost"
					>
						<Trash2 />
					</Button>
				) : null}
			</div>
		</li>
	);
}

function ActionDialog({
	action,
	worldNames,
	onClose,
}: {
	action: Action;
	worldNames: string[];
	onClose: () => void;
}) {
	const { server } = usePanel();
	const seedId = useId();
	const backupId = useId();
	const [seed, setSeed] = useState("");
	const [backup, setBackup] = useState(true);
	const activate = useWorldsMutation(
		(name: string) => api.worlds.activate(server.id, { backup, name }),
		(name) => `${name} is now the active world`
	);
	const reset = useWorldsMutation(
		(name: string) =>
			api.worlds.reset(server.id, { backup, name, seed: seed.trim() }),
		(name) => `${name} was reset. A new world is generated on start.`
	);
	const remove = useWorldsMutation(
		(name: string) => api.worlds.delete(server.id, name),
		(name) => `Deleted ${name}`
	);
	const pending = activate.isPending || reset.isPending || remove.isPending;
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || pending)) {
				onClose();
			}
		},
		[onClose, pending]
	);
	const onSeed = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setSeed(event.target.value),
		[]
	);
	const onBackup = useCallback((checked: boolean) => setBackup(checked), []);
	const confirm = useCallback(() => {
		if (!action) {
			return;
		}
		const done = { onSuccess: onClose };
		if (action.kind === "activate") {
			activate.mutate(action.world.name, done);
		} else if (action.kind === "reset") {
			reset.mutate(action.world.name, done);
		} else {
			remove.mutate(action.world.name, done);
		}
	}, [action, activate, onClose, remove, reset]);

	const worldName = action?.world.name ?? "";
	const titles = {
		activate: `Play ${worldName}?`,
		delete: `Delete ${worldName}?`,
		reset: `Reset ${worldName}?`,
	};
	const descriptions = {
		activate:
			"The game stops, switches to this world and starts again if it was running.",
		delete: `The world folder is deleted permanently. ${worldNames.length - 1} other world${worldNames.length === 2 ? "" : "s"} stay.`,
		reset:
			"The world is deleted and a fresh one is generated on the next start. The game stops while this runs.",
	};
	return (
		<Dialog onOpenChange={onOpenChange} open={action !== null}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{action ? titles[action.kind] : ""}</DialogTitle>
					<DialogDescription>
						{action ? descriptions[action.kind] : ""}
					</DialogDescription>
				</DialogHeader>
				{action?.kind === "reset" ? (
					<div className="grid gap-1.5">
						<Label htmlFor={seedId}>Seed (optional)</Label>
						<Input
							id={seedId}
							maxLength={WORLD_SEED_MAX_CHARS}
							onChange={onSeed}
							placeholder="Random"
							value={seed}
						/>
					</div>
				) : null}
				{action && action.kind !== "delete" ? (
					<div className="flex items-center gap-2">
						<Checkbox
							checked={backup}
							id={backupId}
							onCheckedChange={onBackup}
						/>
						<Label className="font-normal" htmlFor={backupId}>
							Back up the server first
						</Label>
					</div>
				) : null}
				<DialogFooter>
					<Button disabled={pending} onClick={onClose} variant="ghost">
						Cancel
					</Button>
					<Button
						disabled={pending}
						onClick={confirm}
						variant={action?.kind === "activate" ? "default" : "destructive"}
					>
						{pending ? <Loader2 className="animate-spin" /> : null}
						{action?.kind === "activate" ? "Switch world" : null}
						{action?.kind === "reset" ? "Reset world" : null}
						{action?.kind === "delete" ? "Delete world" : null}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ImportButton({ worldNames }: { worldNames: string[] }) {
	const { server, game } = usePanel();
	const inputRef = useRef<HTMLInputElement>(null);
	const [progress, setProgress] = useState<number | null>(null);
	const importWorld = useWorldsMutation(
		(input: { name: string; path: string }) =>
			api.worlds.import(server.id, {
				activate: true,
				backup: true,
				name: input.name,
				path: input.path,
			}),
		(input) => `Imported ${input.name} and made it the active world`
	);
	const pick = useCallback(() => inputRef.current?.click(), []);
	const onFile = useCallback(
		async (event: React.ChangeEvent<HTMLInputElement>) => {
			const file = event.target.files?.[0];
			event.target.value = "";
			if (!file) {
				return;
			}
			if (!isImportableWorldFile(file.name, game.id)) {
				toast.error(
					`${file.name} is not a world archive (${worldFileAccept(game.id)})`
				);
				return;
			}
			setProgress(0);
			try {
				const result = await api.files.upload(
					server.id,
					WORLD_UPLOAD_DIR,
					[file],
					setProgress
				);
				setProgress(null);
				importWorld.mutate({
					name: uniqueWorldName(worldNameFromFile(file.name), worldNames),
					path: uploadedWorldPath(file.name, result.uploaded),
				});
			} catch (error) {
				setProgress(null);
				toast.error(`Upload failed: ${errorMessage(error)}`);
			}
		},
		[game.id, importWorld, server.id, worldNames]
	);
	const busy = progress !== null || importWorld.isPending;
	return (
		<div className="flex items-center gap-2">
			{progress === null ? null : (
				<Progress
					aria-label="Uploading world"
					className="w-24"
					value={Math.round(progress * 100)}
				/>
			)}
			<input
				accept={worldFileAccept(game.id)}
				className="sr-only"
				onChange={onFile}
				ref={inputRef}
				tabIndex={-1}
				type="file"
			/>
			<Button disabled={busy} onClick={pick} variant="outline">
				{busy ? <Loader2 className="animate-spin" /> : <Upload />}
				{importWorld.isPending ? "Importing…" : "Import world"}
			</Button>
		</div>
	);
}

function WorldsPanel() {
	const { server, can } = usePanel();
	const [action, setAction] = useState<Action>(null);
	const query = useQuery({
		queryFn: () => api.worlds.list(server.id),
		queryKey: panelKeys.worlds(server.id),
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status < 500) && count < 2,
	});
	const close = useCallback(() => setAction(null), []);
	const canWrite = can("files.write");

	if (
		query.error instanceof ApiRequestError &&
		query.error.code === "agent_outdated"
	) {
		return (
			<Alert>
				<Globe2 />
				<AlertTitle>World management needs a newer agent</AlertTitle>
				<AlertDescription>
					Redeploy the server from Settings to update its agent, then come back
					here. Worlds can still be managed in the Files tab.
				</AlertDescription>
			</Alert>
		);
	}
	if (query.isPending) {
		return <Skeleton className="h-48 rounded-xl" />;
	}
	if (query.isError) {
		return (
			<Alert variant="destructive">
				<Globe2 />
				<AlertTitle>Couldn't load worlds</AlertTitle>
				<AlertDescription>{errorMessage(query.error)}</AlertDescription>
			</Alert>
		);
	}
	const { data } = query;
	const names = data.worlds.map((world) => world.name);
	return (
		<Card>
			<CardHeader>
				<CardTitle>Worlds</CardTitle>
				<CardDescription>
					{LAYOUT_LABELS[data.layout]} · active:{" "}
					{data.active ?? "none yet (generated on start)"}
				</CardDescription>
				{canWrite && can("power") ? (
					<CardAction>
						<ImportButton worldNames={names} />
					</CardAction>
				) : null}
			</CardHeader>
			<CardContent>
				{data.worlds.length === 0 ? (
					<Empty>
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Globe2 />
							</EmptyMedia>
							<EmptyTitle>No worlds yet</EmptyTitle>
							<EmptyDescription>
								Start the server to generate one, or import a world archive.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<ul className="divide-y">
						{data.worlds.map((world) => (
							<WorldRow
								busy={action !== null}
								canWrite={canWrite}
								key={world.name}
								onAction={setAction}
								world={world}
							/>
						))}
					</ul>
				)}
			</CardContent>
			<ActionDialog
				action={action}
				key={action ? `${action.kind}-${action.world.name}` : "none"}
				onClose={close}
				worldNames={names}
			/>
		</Card>
	);
}

/** Worlds tab (v4 F8), Minecraft only. */
export function WorldsTab() {
	const { game } = usePanel();
	if (!supportsWorlds(game.id)) {
		return (
			<Empty className="rounded-xl border border-dashed py-16">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<Globe2 />
					</EmptyMedia>
					<EmptyTitle>No world management for {game.shortName}</EmptyTitle>
					<EmptyDescription>
						Maps and saves can be managed in the Files tab.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	}
	return (
		<PermissionGate permission="files.read">
			<AgentGate>
				<WorldsPanel />
			</AgentGate>
		</PermissionGate>
	);
}
