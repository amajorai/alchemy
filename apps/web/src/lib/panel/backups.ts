import type {
	BackupLocation,
	BackupRecordDto,
	BackupsResponse,
	OffsiteBackupSummary,
} from "@alchemy/shared/backups-offsite";
import type { Backup } from "@alchemy/shared/protocol";

/**
 * Backups tab helpers (v4 F2). The v4 API answers `BackupsResponse`
 * (local + offsite records merged, works while hibernated); v3 APIs answer
 * `{ backups: Backup[] }` with numeric `createdAt`. Both are normalized to
 * {@link BackupsResponse} so the tab renders one shape.
 */

/** Offsite summary used when the API predates v4 (offsite unavailable). */
export const LEGACY_OFFSITE_SUMMARY: OffsiteBackupSummary = {
	enabled: false,
	reason: "not_configured",
	retentionDays: 0,
	slots: 0,
	slotsUsed: 0,
};

const BACKUP_STATUSES = new Set<BackupRecordDto["status"]>([
	"creating",
	"ready",
	"failed",
	"restoring",
	"uploading",
	"fetching",
]);

function isoTime(value: unknown): string {
	if (typeof value === "number" && Number.isFinite(value)) {
		return new Date(value).toISOString();
	}
	if (typeof value === "string" && !Number.isNaN(Date.parse(value))) {
		return value;
	}
	return new Date(0).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: null;
}

/** A v2/v3 agent `Backup` (local only) as a v4 record. */
export function localBackupToRecord(
	backup: Backup,
	previous?: BackupRecordDto
): BackupRecordDto {
	const remote = previous?.remote ?? null;
	return {
		createdAt: isoTime(backup.createdAt),
		createdBy: previous?.createdBy ?? null,
		error: backup.error ?? null,
		id: backup.id,
		localVerifiedAt: new Date().toISOString(),
		location: remote ? "both" : "local",
		name: backup.name,
		remote,
		scheduleId: backup.scheduleId ?? previous?.scheduleId ?? null,
		sha256: backup.sha256 ?? previous?.sha256 ?? null,
		sizeBytes: backup.sizeBytes,
		status: backup.status,
	};
}

function normalizeRecord(raw: unknown): BackupRecordDto | null {
	const item = asRecord(raw);
	if (!item || typeof item.id !== "string") {
		return null;
	}
	const status = BACKUP_STATUSES.has(item.status as BackupRecordDto["status"])
		? (item.status as BackupRecordDto["status"])
		: "ready";
	const location =
		item.location === "remote" || item.location === "both"
			? (item.location as BackupLocation)
			: "local";
	const remote = asRecord(item.remote);
	const createdBy = asRecord(item.createdBy);
	return {
		createdAt: isoTime(item.createdAt),
		createdBy:
			createdBy &&
			typeof createdBy.id === "string" &&
			typeof createdBy.name === "string"
				? { id: createdBy.id, name: createdBy.name }
				: null,
		error: typeof item.error === "string" ? item.error : null,
		id: item.id,
		localVerifiedAt:
			typeof item.localVerifiedAt === "string" ? item.localVerifiedAt : null,
		location,
		name: typeof item.name === "string" ? item.name : item.id,
		remote: remote
			? {
					expiresAt:
						typeof remote.expiresAt === "string" ? remote.expiresAt : null,
					uploadedAt: isoTime(remote.uploadedAt),
				}
			: null,
		scheduleId: typeof item.scheduleId === "string" ? item.scheduleId : null,
		sha256: typeof item.sha256 === "string" ? item.sha256 : null,
		sizeBytes: typeof item.sizeBytes === "number" ? item.sizeBytes : 0,
		status,
	};
}

/** Normalize a `GET /backups` body from any API version. */
export function normalizeBackups(raw: unknown): BackupsResponse {
	const body = asRecord(raw);
	const list = Array.isArray(body?.backups) ? body.backups : [];
	const backups = list
		.map(normalizeRecord)
		.filter((record): record is BackupRecordDto => record !== null);
	const offsite = asRecord(body?.offsite);
	return {
		agentOnline:
			typeof body?.agentOnline === "boolean" ? body.agentOnline : true,
		backups,
		offsite: offsite
			? { ...LEGACY_OFFSITE_SUMMARY, ...(offsite as OffsiteBackupSummary) }
			: LEGACY_OFFSITE_SUMMARY,
	};
}

/** Normalize a `POST /backups` answer (v4 record or v3 `Backup`). */
export function normalizeCreatedBackup(raw: unknown): BackupRecordDto | null {
	return normalizeRecord(raw);
}

/** Newest first. */
export function sortBackups(
	backups: readonly BackupRecordDto[]
): BackupRecordDto[] {
	return [...backups].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Insert or replace a record (the v4 `backupRecord` frame); `deleted` removes it. */
export function mergeBackupRecord(
	prev: BackupsResponse | undefined,
	record: BackupRecordDto,
	deleted = false
): { found: boolean; next: BackupsResponse | undefined } {
	if (!prev) {
		return { found: false, next: prev };
	}
	const found = prev.backups.some((b) => b.id === record.id);
	if (deleted) {
		return {
			found,
			next: {
				...prev,
				backups: prev.backups.filter((b) => b.id !== record.id),
				offsite: recountSlots(
					prev.offsite,
					prev.backups.filter((b) => b.id !== record.id)
				),
			},
		};
	}
	const backups = found
		? prev.backups.map((b) => (b.id === record.id ? record : b))
		: [record, ...prev.backups];
	return {
		found,
		next: { ...prev, backups, offsite: recountSlots(prev.offsite, backups) },
	};
}

/** Apply a v2 `backup` frame (local progress) without losing offsite info. */
export function mergeLocalBackup(
	prev: BackupsResponse | undefined,
	backup: Backup
): { found: boolean; next: BackupsResponse | undefined } {
	if (!prev) {
		return { found: false, next: prev };
	}
	const existing = prev.backups.find((b) => b.id === backup.id);
	const record = localBackupToRecord(backup, existing);
	if (
		existing &&
		existing.status === "uploading" &&
		backup.status === "ready"
	) {
		// The offsite copy is still in flight; the record frame settles it.
		record.status = "uploading";
	}
	return mergeBackupRecord(prev, record);
}

function hasRemote(backup: BackupRecordDto): boolean {
	return backup.location === "remote" || backup.location === "both";
}

function recountSlots(
	summary: OffsiteBackupSummary,
	backups: readonly BackupRecordDto[]
): OffsiteBackupSummary {
	if (!summary.enabled) {
		return summary;
	}
	return { ...summary, slotsUsed: backups.filter(hasRemote).length };
}

/** Result of a local delete: the record stays when an offsite copy remains. */
export function removeBackupLocally(
	prev: BackupsResponse | undefined,
	backupId: string,
	scope: "local" | "remote" | "all"
): BackupsResponse | undefined {
	if (!prev) {
		return prev;
	}
	const backups: BackupRecordDto[] = [];
	for (const backup of prev.backups) {
		if (backup.id !== backupId) {
			backups.push(backup);
			continue;
		}
		const keepRemote = scope === "local" && hasRemote(backup);
		const keepLocal =
			scope === "remote" &&
			(backup.location === "local" || backup.location === "both");
		if (keepRemote) {
			backups.push({ ...backup, localVerifiedAt: null, location: "remote" });
		} else if (keepLocal) {
			backups.push({ ...backup, location: "local", remote: null });
		}
	}
	return { ...prev, backups, offsite: recountSlots(prev.offsite, backups) };
}

export const LOCATION_LABELS: Record<BackupLocation, string> = {
	both: "Both",
	local: "Local",
	remote: "Offsite",
};

export function isBackupInFlight(backup: Pick<BackupRecordDto, "status">) {
	return (
		backup.status === "creating" ||
		backup.status === "restoring" ||
		backup.status === "uploading" ||
		backup.status === "fetching"
	);
}

export interface BackupActions {
	/** "Copy offsite" for a local-only backup. */
	copyOffsite: boolean;
	/** Download the offsite copy (302 to a presigned GET). */
	download: boolean;
	restore: boolean;
}

/**
 * Which row actions apply. Restoring needs the agent (a remote-only backup
 * is fetched first); copying offsite needs a free slot.
 */
export function backupActions(
	backup: BackupRecordDto,
	view: Pick<BackupsResponse, "agentOnline" | "offsite">
): BackupActions {
	const ready = backup.status === "ready";
	const slotsFree = view.offsite.slotsUsed < view.offsite.slots;
	return {
		copyOffsite:
			ready &&
			view.agentOnline &&
			view.offsite.enabled &&
			backup.location === "local" &&
			slotsFree,
		download: ready && view.offsite.enabled && hasRemote(backup),
		restore:
			ready &&
			view.agentOnline &&
			(backup.location !== "remote" || view.offsite.enabled),
	};
}

/** Why offsite backups are unavailable, for the card description. */
export function offsiteUnavailableText(
	reason: OffsiteBackupSummary["reason"]
): string | null {
	switch (reason) {
		case "agent_outdated":
			return "Offsite copies need a newer server agent. Redeploy the server to update it.";
		case "plan_no_slots":
			return "Your plan has no offsite backup slots. Upgrade to keep copies off the server.";
		default:
			return null;
	}
}
