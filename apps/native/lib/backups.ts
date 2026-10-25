import type { GameServerDto } from "@alchemy/shared/api";
import {
	type BackupLocation,
	type BackupRecordDto,
	BackupRecordDtoSchema,
	type BackupsResponse,
	BackupsResponseSchema,
	type OffsiteBackupSummary,
	OffsiteBackupSummarySchema,
} from "@alchemy/shared/backups-offsite";
import { hasPermission, serverAccess } from "@alchemy/shared/permissions";
import type { PowerState } from "@alchemy/shared/protocol";
import { z } from "zod";

/**
 * Backups on the server screen (v7 P6). The v4+ API answers
 * `BackupsResponse` (local and offsite copies merged, works while the
 * server hibernates); v2/v3 APIs answer `{ backups: Backup[] }` with a
 * numeric `createdAt` and no location fields. Both parse to one
 * `BackupsResponse` so the screen renders a single shape. Malformed items
 * are dropped instead of failing the whole list.
 */

/** Offsite summary for APIs that predate offsite backups (v4 F2). */
export const LEGACY_OFFSITE_SUMMARY: OffsiteBackupSummary = {
	enabled: false,
	reason: "not_configured",
	retentionDays: 0,
	slots: 0,
	slotsUsed: 0,
};

/** Longest backup name the API accepts (`CreateBackupInputSchema`). */
export const BACKUP_NAME_MAX_CHARS = 100;

const EPOCH_ISO = new Date(0).toISOString();

function isoTime(value: unknown): string {
	if (typeof value === "number" && Number.isFinite(value)) {
		return new Date(value).toISOString();
	}
	if (typeof value === "string" && !Number.isNaN(Date.parse(value))) {
		return value;
	}
	return EPOCH_ISO;
}

/**
 * Tolerant reading of one backup: every v4 field gets the value a pre-v4
 * API implies (a local copy, no offsite copy, unknown author). The result
 * is then checked against the shared `BackupRecordDtoSchema`.
 */
const LenientRecordSchema = z.object({
	createdAt: z.unknown().transform(isoTime),
	createdBy: BackupRecordDtoSchema.shape.createdBy.catch(null),
	error: z.string().nullable().catch(null),
	id: z.string().min(1),
	localVerifiedAt: z.string().nullable().catch(null),
	location: BackupRecordDtoSchema.shape.location.catch("local"),
	name: z.string().optional().catch(undefined),
	remote: z
		.object({
			expiresAt: z.string().nullable().catch(null),
			uploadedAt: z.unknown().transform(isoTime),
		})
		.nullable()
		.catch(null),
	scheduleId: z.string().nullable().catch(null),
	sha256: z.string().nullable().catch(null),
	sizeBytes: z.number().finite().nonnegative().catch(0),
	status: BackupRecordDtoSchema.shape.status.catch("ready"),
});

/** One backup from any API version, or null when it has no usable id. */
export function parseBackupRecord(raw: unknown): BackupRecordDto | null {
	const strict = BackupRecordDtoSchema.safeParse(raw);
	if (strict.success) {
		return strict.data;
	}
	const lenient = LenientRecordSchema.safeParse(raw);
	if (!lenient.success) {
		return null;
	}
	const { name, ...rest } = lenient.data;
	const record = BackupRecordDtoSchema.safeParse({
		...rest,
		name: name ?? rest.id,
	});
	return record.success ? record.data : null;
}

/** Newest first. */
export function sortBackups(
	backups: readonly BackupRecordDto[]
): BackupRecordDto[] {
	return [...backups].sort(
		(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
	);
}

/** Parse a `GET /api/servers/:id/backups` body from any API version. */
export function parseBackups(raw: unknown): BackupsResponse {
	const strict = BackupsResponseSchema.safeParse(raw);
	if (strict.success) {
		return { ...strict.data, backups: sortBackups(strict.data.backups) };
	}
	const body =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	const list = Array.isArray(body.backups) ? body.backups : [];
	const backups: BackupRecordDto[] = [];
	for (const item of list) {
		const record = parseBackupRecord(item);
		if (record) {
			backups.push(record);
		}
	}
	const offsite = OffsiteBackupSummarySchema.safeParse(body.offsite);
	return {
		// Pre-v4 APIs only answered while the agent was connected.
		agentOnline:
			typeof body.agentOnline === "boolean" ? body.agentOnline : true,
		backups: sortBackups(backups),
		offsite: offsite.success ? offsite.data : LEGACY_OFFSITE_SUMMARY,
	};
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

/** Default name of a backup taken from the app: "Mobile 2026-10-25 14:30" (local time). */
export function defaultBackupName(now: Date = new Date()): string {
	const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	return `Mobile ${date} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** The name to send: trimmed and capped; empty input falls back to the default. */
export function backupNameToSend(input: string, now?: Date): string {
	const trimmed = input.trim().slice(0, BACKUP_NAME_MAX_CHARS).trim();
	return trimmed || defaultBackupName(now);
}

export const LOCATION_LABELS: Record<BackupLocation, string> = {
	both: "Local + offsite",
	local: "Local",
	remote: "Offsite",
};

export const BACKUP_STATUS_LABELS: Record<BackupRecordDto["status"], string> = {
	creating: "Creating…",
	failed: "Failed",
	fetching: "Downloading to server…",
	ready: "Ready",
	restoring: "Restoring…",
	uploading: "Copying offsite…",
};

/** Whether the backups section is shown at all (`backups` permission; owners hold all). */
export function canManageBackups(
	server: Pick<GameServerDto, "access">
): boolean {
	return hasPermission(serverAccess(server), "backups");
}

function hasRemote(backup: Pick<BackupRecordDto, "location">): boolean {
	return backup.location === "remote" || backup.location === "both";
}

const CHANGING_POWER: ReadonlySet<PowerState> = new Set([
	"installing",
	"starting",
	"stopping",
]);

/**
 * The server is changing state (provisioning, waking, hibernating, starting,
 * stopping, …), so a restore would race the transition.
 */
export function serverChangingState(
	server: Pick<GameServerDto, "status">,
	powerState: PowerState | null
): boolean {
	if (server.status !== "active" && server.status !== "hibernated") {
		return true;
	}
	return powerState !== null && CHANGING_POWER.has(powerState);
}

export function isBackupInFlight(
	backup: Pick<BackupRecordDto, "status">
): boolean {
	return backup.status !== "ready" && backup.status !== "failed";
}

export interface BackupRowActions {
	/** Copy a local-only backup offsite. */
	copyOffsite: boolean;
	delete: boolean;
	/** Open the offsite copy (302 to a presigned URL) in the browser. */
	download: boolean;
	restore: boolean;
	/** Why Restore is disabled, or null when it is enabled. */
	restoreDisabledReason: string | null;
}

export interface BackupActionContext {
	/** `CatalogFeatures.offsiteBackups` (false or unknown on older APIs). */
	offsiteFeature: boolean;
	/** Another backup is restoring or being fetched. */
	restoreRunning: boolean;
	/** {@link serverChangingState}. */
	serverBusy: boolean;
}

function restoreBlockedReason(
	backup: BackupRecordDto,
	view: Pick<BackupsResponse, "agentOnline" | "offsite">,
	context: BackupActionContext
): string | null {
	if (backup.status !== "ready") {
		return "The backup isn't ready yet.";
	}
	if (context.serverBusy) {
		return "Wait until the server has finished changing state.";
	}
	if (context.restoreRunning) {
		return "Another restore is running.";
	}
	if (!view.agentOnline) {
		return "Wake the server to restore a backup.";
	}
	if (backup.location === "remote" && !view.offsite.enabled) {
		return "Offsite backups are unavailable right now.";
	}
	return null;
}

/**
 * Row actions for `backup`. Copy offsite needs the platform feature, an
 * enabled summary, a free slot and a local-only copy; download needs an
 * offsite copy; restore needs the agent (a remote-only backup is fetched
 * first) and a server that is not changing state.
 */
export function backupRowActions(
	backup: BackupRecordDto,
	view: Pick<BackupsResponse, "agentOnline" | "offsite">,
	context: BackupActionContext
): BackupRowActions {
	const ready = backup.status === "ready";
	const offsite = context.offsiteFeature && view.offsite.enabled;
	const slotsFree = view.offsite.slotsUsed < view.offsite.slots;
	const restoreDisabledReason = restoreBlockedReason(backup, view, context);
	return {
		copyOffsite:
			ready &&
			offsite &&
			view.agentOnline &&
			backup.location === "local" &&
			slotsFree,
		delete: !isBackupInFlight(backup),
		download: ready && offsite && hasRemote(backup),
		restore: restoreDisabledReason === null,
		restoreDisabledReason,
	};
}

/** Short tag shown next to backups a schedule created. */
export function scheduleTag(
	backup: Pick<BackupRecordDto, "scheduleId">
): string | null {
	return backup.scheduleId ? "Scheduled" : null;
}

/** API error codes with a friendlier explanation on the phone. */
const BACKUP_ERROR_MESSAGES: Record<string, string> = {
	agent_offline:
		"The server is offline. Wake or start it, then try again. Offsite copies stay listed while it sleeps.",
	agent_outdated:
		"This needs a newer server agent. Redeploy the server from the web panel to update it.",
	backup_slots_full:
		"All offsite backup slots are in use. Delete an offsite copy or upgrade the plan.",
	disk_full:
		"The server's disk is full. Delete old backups or files, or upgrade to a plan with a larger disk.",
	offsite_disabled: "Offsite backups aren't available on this platform.",
};

/** Message for a failed backup request: mapped by API error code, else the API's own text. */
export function backupErrorMessage(error: unknown): string {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? (error as { code: unknown }).code
			: undefined;
	if (typeof code === "string" && code in BACKUP_ERROR_MESSAGES) {
		return BACKUP_ERROR_MESSAGES[code] as string;
	}
	if (error instanceof Error && error.message) {
		return error.message;
	}
	return "Something went wrong";
}

/** Copy of the destructive restore confirmation (names the backup). */
export function restoreConfirmation(backup: Pick<BackupRecordDto, "name">): {
	message: string;
	title: string;
} {
	return {
		message:
			"The server stops, its current files are replaced by this backup, and it starts again. Changes since the backup are lost.",
		title: `Restore "${backup.name}"?`,
	};
}

/** Copy of the delete confirmation; says which copies go away. */
export function deleteConfirmation(
	backup: Pick<BackupRecordDto, "location" | "name">
): { message: string; title: string } {
	const copies =
		backup.location === "both"
			? "Both the local and the offsite copy are deleted."
			: "The backup is deleted.";
	return {
		message: `${copies} This can't be undone.`,
		title: `Delete "${backup.name}"?`,
	};
}

/**
 * Where the download 302 pointed: the final URL once the redirect was
 * followed, or null when the API answered without redirecting (an error,
 * or an unexpected body).
 */
export function downloadTarget(
	requestUrl: string,
	status: number,
	responseUrl: string | null | undefined
): string | null {
	if (status < 200 || status >= 300 || !responseUrl) {
		return null;
	}
	if (responseUrl === requestUrl) {
		return null;
	}
	try {
		const url = new URL(responseUrl);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.toString()
			: null;
	} catch {
		return null;
	}
}

/**
 * Tracks the last status of every backup seen on the v2 `backup` frame so
 * progress frames only trigger a refetch when a backup appears or changes
 * status. `backupRecord` frames always refetch.
 */
export class BackupStatusTracker {
	private readonly statuses = new Map<string, string>();

	changed(backupId: string, status: string): boolean {
		if (this.statuses.get(backupId) === status) {
			return false;
		}
		this.statuses.set(backupId, status);
		return true;
	}
}
