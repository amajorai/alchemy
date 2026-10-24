"use client";

import type {
	BackupRecordDto,
	BackupsResponse,
	DeleteBackupScope,
} from "@alchemy/shared/backups-offsite";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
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
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@alchemy/ui/components/table";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Archive,
	CloudUpload,
	Download,
	History,
	Loader2,
	Moon,
	Plus,
	Trash2,
} from "lucide-react";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	backupActions,
	isBackupInFlight,
	LOCATION_LABELS,
	mergeBackupRecord,
	offsiteUnavailableText,
	removeBackupLocally,
	sortBackups,
} from "@/lib/panel/backups";
import { formatAgo, formatBytes, formatDateTime } from "@/lib/panel/format";
import { panelKeys } from "@/lib/panel/queries";
import { useFeatures } from "@/lib/use-billing";

import { MeterBar } from "../charts";
import { usePanel } from "../panel-context";
import { AgentGate } from "../state-screens";

type Confirm =
	| { kind: "restore"; backup: BackupRecordDto }
	| { kind: "delete"; backup: BackupRecordDto }
	| null;

const STATUS_VARIANT: Record<
	BackupRecordDto["status"],
	"outline" | "secondary" | "destructive" | "default"
> = {
	creating: "secondary",
	failed: "destructive",
	fetching: "secondary",
	ready: "outline",
	restoring: "secondary",
	uploading: "secondary",
};

const STATUS_LABELS: Record<BackupRecordDto["status"], string> = {
	creating: "Creating",
	failed: "Failed",
	fetching: "Downloading",
	ready: "Ready",
	restoring: "Restoring",
	uploading: "Copying offsite",
};

/** Statuses that keep the tab polling slowly as a safety net. */
const POLL_WHILE_BUSY_MS = 5000;
/** Hibernated servers: the record list only changes through the sweep. */
const OFFLINE_STATUSES = new Set(["hibernated", "hibernating", "waking"]);

function defaultBackupName() {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `backup-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

function LocationBadge({ backup }: { backup: BackupRecordDto }) {
	const expires = backup.remote?.expiresAt;
	return (
		<Badge
			title={
				expires
					? `Offsite copy kept until ${formatDateTime(expires)}`
					: undefined
			}
			variant={backup.location === "local" ? "outline" : "secondary"}
		>
			{LOCATION_LABELS[backup.location]}
		</Badge>
	);
}

function BackupRow({
	backup,
	view,
	busy,
	showLocation,
	onConfirm,
	onCopyOffsite,
	copying,
}: {
	backup: BackupRecordDto;
	view: BackupsResponse;
	busy: boolean;
	showLocation: boolean;
	onConfirm: (confirm: Confirm) => void;
	onCopyOffsite: (backup: BackupRecordDto) => void;
	copying: boolean;
}) {
	const { server } = usePanel();
	const actions = backupActions(backup, view);
	const restore = useCallback(
		() => onConfirm({ backup, kind: "restore" }),
		[backup, onConfirm]
	);
	const remove = useCallback(
		() => onConfirm({ backup, kind: "delete" }),
		[backup, onConfirm]
	);
	const copy = useCallback(
		() => onCopyOffsite(backup),
		[backup, onCopyOffsite]
	);
	const inFlight = isBackupInFlight(backup);
	// Deleting a local copy needs the agent; a remote-only one does not.
	const canDelete =
		!inFlight && (view.agentOnline || backup.location === "remote");
	return (
		<TableRow>
			<TableCell className="max-w-0">
				<div className="truncate font-medium">{backup.name}</div>
				{backup.createdBy ? (
					<div className="truncate text-muted-foreground text-xs">
						by {backup.createdBy.name}
					</div>
				) : null}
				{backup.error ? (
					<div className="truncate text-red-500 text-xs" title={backup.error}>
						{backup.error}
					</div>
				) : null}
			</TableCell>
			{showLocation ? (
				<TableCell>
					<LocationBadge backup={backup} />
				</TableCell>
			) : null}
			<TableCell>
				<Badge variant={STATUS_VARIANT[backup.status]}>
					{inFlight ? <Loader2 className="animate-spin" /> : null}
					{STATUS_LABELS[backup.status]}
				</Badge>
			</TableCell>
			<TableCell className="hidden text-right tabular-nums sm:table-cell">
				{backup.status === "ready" || backup.sizeBytes > 0
					? formatBytes(backup.sizeBytes)
					: "—"}
			</TableCell>
			<TableCell
				className="hidden text-muted-foreground md:table-cell"
				title={formatDateTime(backup.createdAt)}
			>
				{formatAgo(backup.createdAt)}
			</TableCell>
			<TableCell className="text-right">
				<div className="flex justify-end gap-1">
					{actions.copyOffsite ? (
						<Button
							aria-label={`Copy ${backup.name} offsite`}
							disabled={busy || copying}
							onClick={copy}
							size="xs"
							variant="ghost"
						>
							{copying ? <Loader2 className="animate-spin" /> : <CloudUpload />}
							<span className="hidden lg:inline">Copy offsite</span>
						</Button>
					) : null}
					{actions.download ? (
						<Button
							aria-label={`Download ${backup.name}`}
							nativeButton={false}
							render={
								<a
									download
									href={api.backups.downloadUrl(server.id, backup.id)}
								/>
							}
							size="icon-xs"
							variant="ghost"
						>
							<Download />
						</Button>
					) : null}
					<Button
						disabled={busy || !actions.restore}
						onClick={restore}
						size="xs"
						variant="outline"
					>
						<History /> Restore
					</Button>
					<Button
						aria-label={`Delete ${backup.name}`}
						disabled={busy || !canDelete}
						onClick={remove}
						size="icon-xs"
						variant="ghost"
					>
						<Trash2 />
					</Button>
				</div>
			</TableCell>
		</TableRow>
	);
}

function SlotsMeter({ view }: { view: BackupsResponse }) {
	const { offsite } = view;
	if (!offsite.enabled) {
		return null;
	}
	const percent =
		offsite.slots > 0 ? (offsite.slotsUsed / offsite.slots) * 100 : 0;
	return (
		<div className="grid max-w-xs gap-1.5">
			<div className="flex items-center justify-between text-muted-foreground text-xs">
				<span>Offsite slots</span>
				<span className="font-mono tabular-nums">
					{offsite.slotsUsed} / {offsite.slots}
				</span>
			</div>
			<MeterBar percent={percent} />
			<p className="text-muted-foreground text-xs">
				Offsite copies are kept for {offsite.retentionDays} days.
			</p>
		</div>
	);
}

function DeleteDialogBody({
	backup,
	onDelete,
}: {
	backup: BackupRecordDto;
	onDelete: (scope: DeleteBackupScope) => void;
}) {
	const deleteLocal = useCallback(() => onDelete("local"), [onDelete]);
	const deleteRemote = useCallback(() => onDelete("remote"), [onDelete]);
	const deleteAll = useCallback(() => onDelete("all"), [onDelete]);
	if (backup.location !== "both") {
		return (
			<>
				<AlertDialogHeader>
					<AlertDialogTitle>Delete "{backup.name}"?</AlertDialogTitle>
					<AlertDialogDescription>
						{backup.location === "remote"
							? "The offsite copy is permanently deleted."
							: "The backup archive is permanently deleted from the server's disk."}
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction onClick={deleteAll} variant="destructive">
						Delete
					</AlertDialogAction>
				</AlertDialogFooter>
			</>
		);
	}
	return (
		<>
			<AlertDialogHeader>
				<AlertDialogTitle>Delete "{backup.name}"?</AlertDialogTitle>
				<AlertDialogDescription>
					This backup exists on the server and offsite. Free disk space by
					deleting only the local copy, or delete both.
				</AlertDialogDescription>
			</AlertDialogHeader>
			<AlertDialogFooter className="flex-wrap">
				<AlertDialogCancel>Cancel</AlertDialogCancel>
				<AlertDialogAction onClick={deleteRemote} variant="outline">
					Offsite copy only
				</AlertDialogAction>
				<AlertDialogAction onClick={deleteLocal} variant="outline">
					Local copy only
				</AlertDialogAction>
				<AlertDialogAction onClick={deleteAll} variant="destructive">
					Delete both
				</AlertDialogAction>
			</AlertDialogFooter>
		</>
	);
}

function CreateBackupForm({
	view,
	disabled,
}: {
	view: BackupsResponse;
	disabled: boolean;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const checkboxId = useId();
	const [name, setName] = useState(defaultBackupName);
	const [offsite, setOffsite] = useState(true);
	const key = panelKeys.backups(server.id);
	const slotsFull = view.offsite.slotsUsed >= view.offsite.slots;
	const offerOffsite = view.offsite.enabled;
	const create = useMutation({
		mutationFn: (input: { name: string; offsite?: boolean }) =>
			api.backups.create(server.id, input),
		onError: (error) => toast.error(`Backup failed: ${errorMessage(error)}`),
		onSuccess: (record, input) => {
			if (record) {
				queryClient.setQueryData<BackupsResponse>(
					key,
					(prev) => mergeBackupRecord(prev, record).next
				);
			} else {
				queryClient.invalidateQueries({ queryKey: key });
			}
			toast.success(`Backup "${input.name}" started`);
			setName(defaultBackupName());
		},
	});
	const trimmed = name.trim();
	const nameValid = trimmed.length >= 1 && trimmed.length <= 100;
	const onNameChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value),
		[]
	);
	const onOffsite = useCallback((checked: boolean) => setOffsite(checked), []);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (!nameValid || create.isPending || disabled) {
				return;
			}
			create.mutate(
				offerOffsite
					? { name: trimmed, offsite: offsite && !slotsFull }
					: { name: trimmed }
			);
		},
		[create, disabled, nameValid, offerOffsite, offsite, slotsFull, trimmed]
	);
	return (
		<form
			className="flex flex-wrap items-center justify-end gap-2"
			onSubmit={onSubmit}
		>
			<Input
				aria-label="Backup name"
				className="hidden h-8 w-56 sm:block"
				disabled={disabled}
				maxLength={100}
				onChange={onNameChange}
				value={name}
			/>
			{offerOffsite ? (
				<div className="flex items-center gap-1.5">
					<Checkbox
						checked={offsite && !slotsFull}
						disabled={disabled || slotsFull}
						id={checkboxId}
						onCheckedChange={onOffsite}
					/>
					<Label
						className="font-normal text-xs"
						htmlFor={checkboxId}
						title={slotsFull ? "All offsite slots are used" : undefined}
					>
						Copy offsite
					</Label>
				</div>
			) : null}
			<Button
				disabled={!nameValid || create.isPending || disabled}
				type="submit"
			>
				{create.isPending ? <Loader2 className="animate-spin" /> : <Plus />}
				Create backup
			</Button>
		</form>
	);
}

function RestoreDialogBody({
	backup,
	onRestore,
}: {
	backup: BackupRecordDto;
	onRestore: () => void;
}) {
	return (
		<>
			<AlertDialogHeader>
				<AlertDialogTitle>Restore "{backup.name}"?</AlertDialogTitle>
				<AlertDialogDescription>
					{backup.location === "remote"
						? "The offsite copy is downloaded to the server first. "
						: ""}
					The server stops, the current data folder is replaced with this backup
					and the server restarts. Anything changed since the backup is lost, so
					consider creating a fresh backup first.
				</AlertDialogDescription>
			</AlertDialogHeader>
			<AlertDialogFooter>
				<AlertDialogCancel>Cancel</AlertDialogCancel>
				<AlertDialogAction onClick={onRestore} variant="destructive">
					Restore & restart
				</AlertDialogAction>
			</AlertDialogFooter>
		</>
	);
}

function BackupsBody({
	backups,
	busy,
	copyingId,
	error,
	onConfirm,
	onCopyOffsite,
	pending,
	showLocation,
	view,
}: {
	backups: BackupRecordDto[];
	busy: boolean;
	copyingId: string | null;
	error: unknown;
	onConfirm: (confirm: Confirm) => void;
	onCopyOffsite: (backup: BackupRecordDto) => void;
	pending: boolean;
	showLocation: boolean;
	view: BackupsResponse | undefined;
}) {
	if (pending) {
		return (
			<div className="space-y-2">
				<Skeleton className="h-10" />
				<Skeleton className="h-10" />
			</div>
		);
	}
	if (!view) {
		return (
			<p className="text-muted-foreground text-sm">
				Couldn't load backups: {errorMessage(error)}
			</p>
		);
	}
	if (backups.length === 0) {
		return (
			<Empty>
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<Archive />
					</EmptyMedia>
					<EmptyTitle>No backups yet</EmptyTitle>
					<EmptyDescription>
						Backups are full snapshots of your data folder, stored on the
						server's disk
						{view.offsite.enabled ? " and, if you choose, offsite" : ""}.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	}
	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead>Name</TableHead>
					{showLocation ? <TableHead>Location</TableHead> : null}
					<TableHead>Status</TableHead>
					<TableHead className="hidden text-right sm:table-cell">
						Size
					</TableHead>
					<TableHead className="hidden md:table-cell">Created</TableHead>
					<TableHead className="text-right">
						<span className="sr-only">Actions</span>
					</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{backups.map((backup) => (
					<BackupRow
						backup={backup}
						busy={busy}
						copying={copyingId === backup.id}
						key={backup.id}
						onConfirm={onConfirm}
						onCopyOffsite={onCopyOffsite}
						showLocation={showLocation}
						view={view}
					/>
				))}
			</TableBody>
		</Table>
	);
}

function BackupsPanel() {
	const { server } = usePanel();
	const features = useFeatures();
	const queryClient = useQueryClient();
	const [confirm, setConfirm] = useState<Confirm>(null);
	const key = panelKeys.backups(server.id);

	const query = useQuery({
		queryFn: () => api.backups.list(server.id),
		queryKey: key,
		// Live frames update the list; poll slowly while something is in flight.
		refetchInterval: (q) =>
			q.state.data?.backups.some(isBackupInFlight) ? POLL_WHILE_BUSY_MS : false,
	});

	const restore = useMutation({
		mutationFn: (backup: BackupRecordDto) =>
			api.backups.restore(server.id, backup.id),
		onError: (error) => toast.error(`Restore failed: ${errorMessage(error)}`),
		onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
		onSuccess: (_data, backup) =>
			toast.success(
				backup.location === "remote"
					? `Downloading "${backup.name}", then restoring. The server will restart.`
					: `Restoring "${backup.name}". The server will restart.`
			),
	});
	const remove = useMutation({
		mutationFn: ({
			backup,
			scope,
		}: {
			backup: BackupRecordDto;
			scope: DeleteBackupScope;
		}) =>
			api.backups.delete(
				server.id,
				backup.id,
				backup.location === "local" ? undefined : scope
			),
		onError: (error) => toast.error(`Delete failed: ${errorMessage(error)}`),
		onSuccess: (_data, { backup, scope }) => {
			queryClient.setQueryData<BackupsResponse>(key, (prev) =>
				removeBackupLocally(prev, backup.id, scope)
			);
			toast.success(`Deleted "${backup.name}"`);
		},
	});
	const copyOffsite = useMutation({
		mutationFn: (backup: BackupRecordDto) =>
			api.backups.offsite(server.id, backup.id),
		onError: (error) =>
			toast.error(`Could not copy offsite: ${errorMessage(error)}`),
		onSuccess: (record) => {
			queryClient.setQueryData<BackupsResponse>(
				key,
				(prev) => mergeBackupRecord(prev, record).next
			);
			toast.success(`Copying "${record.name}" offsite`);
		},
	});

	const onOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setConfirm(null);
		}
	}, []);
	const onRestore = useCallback(() => {
		if (confirm?.kind === "restore") {
			restore.mutate(confirm.backup);
		}
		setConfirm(null);
	}, [confirm, restore]);
	const onDelete = useCallback(
		(scope: DeleteBackupScope) => {
			if (confirm?.kind === "delete") {
				remove.mutate({ backup: confirm.backup, scope });
			}
			setConfirm(null);
		},
		[confirm, remove]
	);
	const onCopyOffsite = useCallback(
		(backup: BackupRecordDto) => copyOffsite.mutate(backup),
		[copyOffsite]
	);

	const view = query.data;
	const backups = view ? sortBackups(view.backups) : [];
	const agentOnline = view?.agentOnline ?? true;
	const showLocation =
		features.offsiteBackups || backups.some((b) => b.location !== "local");
	const busy =
		restore.isPending ||
		remove.isPending ||
		backups.some((b) => b.status === "restoring" || b.status === "fetching");
	const localSize = backups.reduce(
		(sum, b) =>
			sum + (b.location !== "remote" && b.status === "ready" ? b.sizeBytes : 0),
		0
	);
	const unavailable = features.offsiteBackups
		? offsiteUnavailableText(view?.offsite.reason ?? null)
		: null;

	return (
		<div className="grid gap-4">
			{agentOnline ? null : (
				<Alert>
					<Moon />
					<AlertTitle>Server asleep: offsite backups only</AlertTitle>
					<AlertDescription>
						Local backups live on the server and are listed from the last time
						it was awake. Wake the server to create or restore a backup; offsite
						copies can still be downloaded or deleted.
					</AlertDescription>
				</Alert>
			)}
			<Card>
				<CardHeader>
					<CardTitle>Backups</CardTitle>
					<CardDescription>
						{backups.length} backup{backups.length === 1 ? "" : "s"} ·{" "}
						{formatBytes(localSize)} used on the server's disk
						{unavailable ? (
							<span className="mt-1 block">{unavailable}</span>
						) : null}
					</CardDescription>
					<CardAction>
						{view ? (
							<CreateBackupForm disabled={!agentOnline} view={view} />
						) : null}
					</CardAction>
				</CardHeader>
				<CardContent className="grid gap-4">
					{view ? <SlotsMeter view={view} /> : null}
					<BackupsBody
						backups={backups}
						busy={busy}
						copyingId={
							copyOffsite.isPending ? (copyOffsite.variables?.id ?? null) : null
						}
						error={query.error}
						onConfirm={setConfirm}
						onCopyOffsite={onCopyOffsite}
						pending={query.isPending}
						showLocation={showLocation}
						view={view}
					/>
				</CardContent>
				<AlertDialog onOpenChange={onOpenChange} open={confirm !== null}>
					<AlertDialogContent>
						{confirm?.kind === "delete" ? (
							<DeleteDialogBody backup={confirm.backup} onDelete={onDelete} />
						) : null}
						{confirm?.kind === "restore" ? (
							<RestoreDialogBody
								backup={confirm.backup}
								onRestore={onRestore}
							/>
						) : null}
					</AlertDialogContent>
				</AlertDialog>
			</Card>
		</div>
	);
}

/**
 * Backups tab (v4 F2). With offsite backups configured the list also works
 * while the server sleeps (the API serves the stored records).
 */
export function BackupsTab() {
	const { server } = usePanel();
	const features = useFeatures();
	if (features.offsiteBackups && OFFLINE_STATUSES.has(server.status)) {
		return <BackupsPanel />;
	}
	return (
		<AgentGate>
			<BackupsPanel />
		</AgentGate>
	);
}
