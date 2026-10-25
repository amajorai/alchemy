import type { GameServerDto } from "@alchemy/shared/api";
import type {
	BackupRecordDto,
	BackupsResponse,
} from "@alchemy/shared/backups-offsite";
import type { PowerState } from "@alchemy/shared/protocol";
import { openBrowserAsync } from "expo-web-browser";
import {
	Button,
	Chip,
	Spinner,
	Surface,
	useThemeColor,
	useToast,
} from "heroui-native";
import { useCallback, useState } from "react";
import { Alert, Platform, Text, TextInput, View } from "react-native";

import { useServerBackups } from "@/hooks/use-server-backups";
import { useCatalogOffsiteBackups } from "@/hooks/use-waker-locations";
import { api } from "@/lib/api";
import {
	BACKUP_NAME_MAX_CHARS,
	BACKUP_STATUS_LABELS,
	type BackupActionContext,
	backupErrorMessage,
	backupNameToSend,
	backupRowActions,
	defaultBackupName,
	deleteConfirmation,
	LOCATION_LABELS,
	restoreConfirmation,
	scheduleTag,
	serverChangingState,
} from "@/lib/backups";
import { formatBytes, formatRelative } from "@/lib/format";

type RowAction = "delete" | "download" | "offsite" | "restore";

function confirmDestructive(
	copy: { message: string; title: string },
	confirmLabel: string
): Promise<boolean> {
	if (Platform.OS === "web") {
		const text = `${copy.title}\n\n${copy.message}`;
		// biome-ignore lint/suspicious/noAlert: react-native-web has no Alert buttons
		return Promise.resolve(globalThis.confirm(text));
	}
	return new Promise((resolve) => {
		Alert.alert(copy.title, copy.message, [
			{ onPress: () => resolve(false), style: "cancel", text: "Cancel" },
			{
				onPress: () => resolve(true),
				style: "destructive",
				text: confirmLabel,
			},
		]);
	});
}

function RowButton({
	action,
	backup,
	busy,
	disabled,
	label,
	onAction,
	variant,
}: {
	action: RowAction;
	backup: BackupRecordDto;
	busy: boolean;
	disabled: boolean;
	label: string;
	onAction: (action: RowAction, backup: BackupRecordDto) => void;
	variant: "secondary" | "outline" | "danger-soft";
}) {
	const press = useCallback(
		() => onAction(action, backup),
		[action, backup, onAction]
	);
	return (
		<Button
			accessibilityLabel={`${label} ${backup.name}`}
			isDisabled={disabled}
			onPress={press}
			size="sm"
			variant={variant}
		>
			{busy ? (
				<Spinner color="default" size="sm" />
			) : (
				<Button.Label>{label}</Button.Label>
			)}
		</Button>
	);
}

function BackupRow({
	backup,
	busyAction,
	context,
	onAction,
	view,
}: {
	backup: BackupRecordDto;
	busyAction: RowAction | null;
	context: BackupActionContext;
	onAction: (action: RowAction, backup: BackupRecordDto) => void;
	view: BackupsResponse;
}) {
	const actions = backupRowActions(backup, view, context);
	const tag = scheduleTag(backup);
	const busy = busyAction !== null;
	const status =
		backup.status === "ready" ? null : BACKUP_STATUS_LABELS[backup.status];
	return (
		<View
			accessibilityLabel={`${backup.name}, ${LOCATION_LABELS[backup.location]}${status ? `, ${status}` : ""}`}
			className="gap-2 py-3"
		>
			<View className="flex-row items-start justify-between gap-3">
				<View className="flex-1 gap-0.5">
					<Text
						className="font-medium text-foreground text-sm"
						numberOfLines={1}
					>
						{backup.name}
					</Text>
					<Text className="text-muted text-xs">
						{formatRelative(backup.createdAt)} · {formatBytes(backup.sizeBytes)}
						{status ? ` · ${status}` : ""}
					</Text>
				</View>
				<View className="flex-row flex-wrap justify-end gap-1">
					<Chip
						color={backup.location === "local" ? "default" : "accent"}
						size="sm"
						variant="soft"
					>
						<Chip.Label>{LOCATION_LABELS[backup.location]}</Chip.Label>
					</Chip>
					{tag ? (
						<Chip color="default" size="sm" variant="soft">
							<Chip.Label>{tag}</Chip.Label>
						</Chip>
					) : null}
				</View>
			</View>
			{backup.status === "failed" && backup.error ? (
				<Text className="text-danger text-xs">{backup.error}</Text>
			) : null}
			<View className="flex-row flex-wrap gap-2">
				<RowButton
					action="restore"
					backup={backup}
					busy={busyAction === "restore"}
					disabled={busy || !actions.restore}
					label="Restore"
					onAction={onAction}
					variant="secondary"
				/>
				{actions.copyOffsite ? (
					<RowButton
						action="offsite"
						backup={backup}
						busy={busyAction === "offsite"}
						disabled={busy}
						label="Copy offsite"
						onAction={onAction}
						variant="outline"
					/>
				) : null}
				{actions.download ? (
					<RowButton
						action="download"
						backup={backup}
						busy={busyAction === "download"}
						disabled={busy}
						label="Download"
						onAction={onAction}
						variant="outline"
					/>
				) : null}
				<RowButton
					action="delete"
					backup={backup}
					busy={busyAction === "delete"}
					disabled={busy || !actions.delete}
					label="Delete"
					onAction={onAction}
					variant="danger-soft"
				/>
			</View>
			{actions.restoreDisabledReason && backup.status === "ready" ? (
				<Text className="text-muted text-xs">
					{actions.restoreDisabledReason}
				</Text>
			) : null}
		</View>
	);
}

function CreateBackupForm({
	creating,
	onCancel,
	onCreate,
}: {
	creating: boolean;
	onCancel: () => void;
	onCreate: (name: string) => void;
}) {
	const muted = useThemeColor("muted");
	const [name, setName] = useState(() => defaultBackupName());
	const submit = useCallback(() => onCreate(name), [name, onCreate]);
	return (
		<View className="gap-2 rounded-md border border-border p-3">
			<Text className="text-muted text-xs" nativeID="backup-name-label">
				Backup name
			</Text>
			<TextInput
				accessibilityLabel="Backup name"
				accessibilityLabelledBy="backup-name-label"
				autoFocus
				className="rounded-md border border-border px-3 py-2 text-foreground text-sm"
				editable={!creating}
				maxLength={BACKUP_NAME_MAX_CHARS}
				onChangeText={setName}
				onSubmitEditing={submit}
				placeholderTextColor={muted}
				returnKeyType="done"
				value={name}
			/>
			<View className="flex-row gap-2">
				<Button
					className="flex-1"
					isDisabled={creating}
					onPress={submit}
					size="sm"
					variant="primary"
				>
					{creating ? (
						<Spinner color="default" size="sm" />
					) : (
						<Button.Label>Create backup</Button.Label>
					)}
				</Button>
				<Button
					className="flex-1"
					isDisabled={creating}
					onPress={onCancel}
					size="sm"
					variant="secondary"
				>
					<Button.Label>Cancel</Button.Label>
				</Button>
			</View>
		</View>
	);
}

/**
 * Backups on the server screen (v7 P6; needs the `backups` permission):
 * back up now, copy offsite, download an offsite copy in the browser,
 * restore and delete. Refreshes when the socket reports a backup change.
 */
export function BackupsSection({
	powerState,
	server,
	version,
}: {
	powerState: PowerState | null;
	server: GameServerDto;
	version: number;
}) {
	const { toast } = useToast();
	const offsiteFeature = useCatalogOffsiteBackups();
	const { error, loading, reload, view } = useServerBackups(
		server.id,
		true,
		server.status,
		version
	);
	const [creatingForm, setCreatingForm] = useState(false);
	const [creating, setCreating] = useState(false);
	const [busy, setBusy] = useState<{ action: RowAction; id: string } | null>(
		null
	);
	const serverId = server.id;

	const showError = useCallback(
		(label: string, err: unknown) => {
			toast.show({
				description: backupErrorMessage(err),
				label,
				variant: "danger",
			});
		},
		[toast]
	);

	const create = useCallback(
		async (input: string) => {
			setCreating(true);
			try {
				await api.createBackup(serverId, backupNameToSend(input));
				toast.show({ label: "Backup started", variant: "success" });
				setCreatingForm(false);
				reload();
			} catch (err) {
				showError("Couldn't start the backup", err);
			} finally {
				setCreating(false);
			}
		},
		[reload, serverId, showError, toast]
	);

	const runAction = useCallback(
		async (action: RowAction, backup: BackupRecordDto) => {
			if (
				action === "restore" &&
				!(await confirmDestructive(restoreConfirmation(backup), "Restore"))
			) {
				return;
			}
			if (
				action === "delete" &&
				!(await confirmDestructive(deleteConfirmation(backup), "Delete"))
			) {
				return;
			}
			setBusy({ action, id: backup.id });
			try {
				switch (action) {
					case "download":
						await openBrowserAsync(
							await api.downloadBackupUrl(serverId, backup.id)
						);
						break;
					case "offsite":
						await api.backupOffsite(serverId, backup.id);
						toast.show({ label: "Copying offsite", variant: "success" });
						break;
					case "restore":
						await api.restoreBackup(serverId, backup.id);
						toast.show({ label: "Backup restored", variant: "success" });
						break;
					default:
						await api.deleteBackup(serverId, backup.id);
						toast.show({ label: "Backup deleted", variant: "success" });
						break;
				}
				if (action !== "download") {
					reload();
				}
			} catch (err) {
				showError(
					action === "download"
						? "Couldn't open the download"
						: "Backup action failed",
					err
				);
			} finally {
				setBusy(null);
			}
		},
		[reload, serverId, showError, toast]
	);

	const openForm = useCallback(() => setCreatingForm(true), []);
	const closeForm = useCallback(() => setCreatingForm(false), []);

	const restoreRunning =
		view?.backups.some(
			(backup) => backup.status === "restoring" || backup.status === "fetching"
		) === true || busy?.action === "restore";
	const context: BackupActionContext = {
		offsiteFeature,
		restoreRunning,
		serverBusy: serverChangingState(server, powerState),
	};
	const canCreate =
		server.status === "active" &&
		server.agentConnected &&
		view?.agentOnline !== false;

	return (
		<View className="gap-2">
			<View className="flex-row items-center justify-between">
				<Text className="font-semibold text-foreground">Backups</Text>
				{creatingForm ? null : (
					<Button
						isDisabled={!canCreate}
						onPress={openForm}
						size="sm"
						variant="secondary"
					>
						<Button.Label>Back up now</Button.Label>
					</Button>
				)}
			</View>
			{creatingForm ? (
				<CreateBackupForm
					creating={creating}
					onCancel={closeForm}
					onCreate={create}
				/>
			) : null}
			<Surface className="rounded-lg px-4 py-1" variant="secondary">
				{loading && !view ? (
					<View className="items-center py-4">
						<Spinner />
					</View>
				) : null}
				{error && !view ? (
					<Text className="py-3 text-muted text-sm">
						Couldn't load backups: {error}
					</Text>
				) : null}
				{view && view.backups.length === 0 ? (
					<Text className="py-3 text-muted text-sm">
						No backups yet. Take one before big changes, or add a backup
						schedule in the web panel.
					</Text>
				) : null}
				{view?.backups.map((backup) => (
					<BackupRow
						backup={backup}
						busyAction={busy?.id === backup.id ? busy.action : null}
						context={context}
						key={backup.id}
						onAction={runAction}
						view={view}
					/>
				))}
			</Surface>
			{view && !view.agentOnline ? (
				<Text className="text-muted text-xs">
					The server is asleep. Local backups are shown as last seen; wake the
					server to back up or restore.
				</Text>
			) : null}
			{view && offsiteFeature && view.offsite.enabled ? (
				<Text className="text-muted text-xs">
					Offsite: {view.offsite.slotsUsed} of {view.offsite.slots} slots used
					{view.offsite.retentionDays > 0
						? `, kept ${view.offsite.retentionDays} days`
						: ""}
					.
				</Text>
			) : null}
		</View>
	);
}
