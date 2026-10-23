"use client";

import type { Backup } from "@alchemy/shared/protocol";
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
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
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
import { Archive, History, Loader2, Plus, Trash2 } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatBytes, formatDateTime } from "@/lib/panel/format";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";
import { AgentGate } from "../state-screens";

type Confirm = { kind: "restore" | "delete"; backup: Backup } | null;

const STATUS_VARIANT: Record<
	Backup["status"],
	"outline" | "secondary" | "destructive" | "default"
> = {
	creating: "secondary",
	failed: "destructive",
	ready: "outline",
	restoring: "secondary",
};

function defaultBackupName() {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `backup-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

function BackupRow({
	backup,
	busy,
	onConfirm,
}: {
	backup: Backup;
	busy: boolean;
	onConfirm: (confirm: Confirm) => void;
}) {
	const restore = useCallback(
		() => onConfirm({ backup, kind: "restore" }),
		[backup, onConfirm]
	);
	const remove = useCallback(
		() => onConfirm({ backup, kind: "delete" }),
		[backup, onConfirm]
	);
	const inFlight =
		backup.status === "creating" || backup.status === "restoring";
	return (
		<TableRow>
			<TableCell className="max-w-0">
				<div className="truncate font-medium">{backup.name}</div>
				{backup.error ? (
					<div className="truncate text-red-500 text-xs" title={backup.error}>
						{backup.error}
					</div>
				) : null}
			</TableCell>
			<TableCell>
				<Badge className="capitalize" variant={STATUS_VARIANT[backup.status]}>
					{inFlight ? <Loader2 className="animate-spin" /> : null}
					{backup.status}
				</Badge>
			</TableCell>
			<TableCell className="hidden text-right tabular-nums sm:table-cell">
				{backup.status === "ready" ? formatBytes(backup.sizeBytes) : "—"}
			</TableCell>
			<TableCell
				className="hidden text-muted-foreground md:table-cell"
				title={formatDateTime(backup.createdAt)}
			>
				{formatAgo(backup.createdAt)}
			</TableCell>
			<TableCell className="text-right">
				<div className="flex justify-end gap-1">
					<Button
						disabled={busy || backup.status !== "ready"}
						onClick={restore}
						size="xs"
						variant="outline"
					>
						<History /> Restore
					</Button>
					<Button
						aria-label={`Delete ${backup.name}`}
						disabled={busy || inFlight}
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

function BackupsPanel() {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const [name, setName] = useState(defaultBackupName);
	const [confirm, setConfirm] = useState<Confirm>(null);
	const key = panelKeys.backups(server.id);

	const query = useQuery({
		queryFn: () => api.backups.list(server.id),
		queryKey: key,
		// Live "backup" frames update the list; poll slowly while something is in flight.
		refetchInterval: (q) =>
			q.state.data?.backups.some(
				(b) => b.status === "creating" || b.status === "restoring"
			)
				? 5000
				: false,
	});

	const create = useMutation({
		mutationFn: (backupName: string) =>
			api.backups.create(server.id, backupName),
		onError: (error) => toast.error(`Backup failed: ${errorMessage(error)}`),
		onSuccess: (backup) => {
			queryClient.setQueryData<{ backups: Backup[] }>(key, (prev) => ({
				backups: [
					backup,
					...(prev?.backups ?? []).filter((b) => b.id !== backup.id),
				],
			}));
			toast.success(`Backup "${backup.name}" started`);
			setName(defaultBackupName());
		},
	});
	const restore = useMutation({
		mutationFn: (backup: Backup) => api.backups.restore(server.id, backup.id),
		onError: (error) => toast.error(`Restore failed: ${errorMessage(error)}`),
		onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
		onSuccess: (_data, backup) =>
			toast.success(`Restoring "${backup.name}" — the server will restart`),
	});
	const remove = useMutation({
		mutationFn: (backup: Backup) => api.backups.delete(server.id, backup.id),
		onError: (error) => toast.error(`Delete failed: ${errorMessage(error)}`),
		onSuccess: (_data, backup) => {
			queryClient.setQueryData<{ backups: Backup[] }>(key, (prev) =>
				prev
					? { backups: prev.backups.filter((b) => b.id !== backup.id) }
					: prev
			);
			toast.success(`Deleted "${backup.name}"`);
		},
	});

	const trimmed = name.trim();
	const nameValid = trimmed.length >= 1 && trimmed.length <= 100;
	const onNameChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value),
		[]
	);
	const onCreate = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (nameValid && !create.isPending) {
				create.mutate(trimmed);
			}
		},
		[create, nameValid, trimmed]
	);
	const onOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setConfirm(null);
		}
	}, []);
	const onConfirmAction = useCallback(() => {
		if (confirm?.kind === "restore") {
			restore.mutate(confirm.backup);
		} else if (confirm?.kind === "delete") {
			remove.mutate(confirm.backup);
		}
		setConfirm(null);
	}, [confirm, remove, restore]);

	const backups = [...(query.data?.backups ?? [])].sort(
		(a, b) => b.createdAt - a.createdAt
	);
	const busy =
		restore.isPending ||
		remove.isPending ||
		backups.some((b) => b.status === "restoring");
	const totalSize = backups.reduce(
		(sum, b) => sum + (b.status === "ready" ? b.sizeBytes : 0),
		0
	);

	let body: React.ReactNode;
	if (query.isPending) {
		body = (
			<div className="space-y-2">
				<Skeleton className="h-10" />
				<Skeleton className="h-10" />
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load backups: {errorMessage(query.error)}
			</p>
		);
	} else if (backups.length === 0) {
		body = (
			<Empty>
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<Archive />
					</EmptyMedia>
					<EmptyTitle>No backups yet</EmptyTitle>
					<EmptyDescription>
						Backups are full snapshots of your data folder, stored on the
						server's volume.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	} else {
		body = (
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Name</TableHead>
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
							key={backup.id}
							onConfirm={setConfirm}
						/>
					))}
				</TableBody>
			</Table>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Backups</CardTitle>
				<CardDescription>
					{backups.length} backup{backups.length === 1 ? "" : "s"} ·{" "}
					{formatBytes(totalSize)} used on the volume
				</CardDescription>
				<CardAction>
					<form className="flex items-center gap-2" onSubmit={onCreate}>
						<Input
							aria-label="Backup name"
							className="hidden h-8 w-56 sm:block"
							maxLength={100}
							onChange={onNameChange}
							value={name}
						/>
						<Button disabled={!nameValid || create.isPending} type="submit">
							{create.isPending ? (
								<Loader2 className="animate-spin" />
							) : (
								<Plus />
							)}
							Create backup
						</Button>
					</form>
				</CardAction>
			</CardHeader>
			<CardContent>{body}</CardContent>
			<AlertDialog onOpenChange={onOpenChange} open={confirm !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{confirm?.kind === "restore"
								? `Restore "${confirm.backup.name}"?`
								: `Delete "${confirm?.backup.name ?? ""}"?`}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{confirm?.kind === "restore"
								? "The server stops, the current data folder is replaced with this backup and the server restarts. Anything changed since the backup is lost — consider creating a fresh backup first."
								: "The backup archive is permanently deleted from the volume."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={onConfirmAction} variant="destructive">
							{confirm?.kind === "restore" ? "Restore & restart" : "Delete"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}

export function BackupsTab() {
	return (
		<AgentGate>
			<BackupsPanel />
		</AgentGate>
	);
}
