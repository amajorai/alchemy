import { toObjectId } from "@alchemy/db/ids";
import {
	BackupRecord,
	type BackupRecordFields,
} from "@alchemy/db/models/backup-record.model";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import {
	acquirePlatformLock,
	releasePlatformLock,
} from "@alchemy/db/models/platform-lock.model";
import {
	BACKUP_SWEEP_UTC_HOUR,
	type BackupLocation,
	type BackupRecordDto,
	type BackupS3Config,
	type BackupsResponse,
	backupObjectKey,
	DELETED_SERVER_BACKUP_GRACE_DAYS,
	type DeleteBackupScope,
	DOWNLOAD_URL_TTL_SECONDS,
	FETCH_URL_TTL_SECONDS,
	isAllowedBackupUrl,
	type OffsiteBackupSummary,
	planMultipartParts,
	STALE_MULTIPART_UPLOAD_HOURS,
	UPLOAD_PART_URL_TTL_SECONDS,
	UPLOAD_PARTS_PER_CALL,
} from "@alchemy/shared/backups-offsite";
import { getPlan, serverLimits } from "@alchemy/shared/plans";
import type { Backup } from "@alchemy/shared/protocol";
import type { Types } from "mongoose";

import { ApiHttpError, conflict, notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { ServerBus } from "../realtime/bus";
import type { TunnelHub } from "../tunnel/hub";
import { RpcError, rpcTimeoutFor } from "../tunnel/rpc";
import { logActivity } from "./activity";
import { S3Client } from "./s3";
import { findUsers } from "./users";

const log = createLogger("offsite-backups");

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const SWEEP_LOCK = "backup-sweep";
const SWEEP_LEASE_MS = 2 * HOUR_MS;
const SWEEP_CHECK_MS = 15 * 60_000;
const ERROR_MAX_CHARS = 500;

type RecordLean = BackupRecordFields & { _id: Types.ObjectId };

export const offsiteDisabled = () =>
	conflict("Offsite backups are not configured", "offsite_disabled");
export const slotsFull = (slots: number) =>
	conflict(
		`All ${slots} offsite backup slots are in use; delete an offsite copy first`,
		"backup_slots_full"
	);
export const agentOffline = () =>
	conflict(
		"The server is asleep; wake it first to restore this backup",
		"agent_offline"
	);

const iso = (date: Date | null | undefined): string | null =>
	date ? new Date(date).toISOString() : null;

function locationOf(local: boolean, remote: boolean): BackupLocation | null {
	if (local && remote) {
		return "both";
	}
	if (local) {
		return "local";
	}
	return remote ? "remote" : null;
}

type Server = Pick<
	GameServerDoc,
	"_id" | "planId" | "trial" | "status" | "deletedAt"
>;

export interface OffsiteDeps {
	bus: ServerBus;
	config: BackupS3Config | null;
	fetch?: typeof fetch;
	hub: Pick<TunnelHub, "call" | "hasFeature" | "isConnected">;
}

/**
 * Backups (v4 F2): local backups mirrored into `BackupRecord`s (so the list
 * works while the agent is offline) plus offsite copies in an
 * S3-compatible bucket, uploaded by the agent through presigned multipart
 * URLs. Every offsite operation answers 409 `offsite_disabled` without a
 * configured bucket.
 */
export class OffsiteBackupService {
	readonly s3: S3Client | null;
	private readonly deps: OffsiteDeps;
	private readonly uploading = new Set<string>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private lastSweepDay = "";
	readonly instanceId =
		`backups:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

	constructor(deps: OffsiteDeps) {
		this.deps = deps;
		this.s3 = deps.config ? new S3Client(deps.config, deps.fetch) : null;
	}

	get enabled(): boolean {
		return this.s3 !== null;
	}

	private requireS3(): S3Client {
		if (!this.s3) {
			throw offsiteDisabled();
		}
		return this.s3;
	}

	/** Offsite slots and retention of a server's plan (trials have none). */
	limits(server: Pick<GameServerDoc, "planId" | "trial">) {
		const plan = getPlan(server.planId);
		const limits = plan
			? serverLimits(plan, Boolean(server.trial?.active))
			: { backupRetentionDays: 0, backupSlots: 0 };
		return {
			retentionDays: limits.backupRetentionDays,
			slots: limits.backupSlots,
		};
	}

	/** Whether this server can copy backups offsite right now, or why not. */
	summary(
		server: Pick<GameServerDoc, "_id" | "planId" | "trial">,
		slotsUsed: number
	): OffsiteBackupSummary {
		const { retentionDays, slots } = this.limits(server);
		const serverId = server._id.toString();
		let reason: OffsiteBackupSummary["reason"] = null;
		if (!this.enabled) {
			reason = "not_configured";
		} else if (slots === 0) {
			reason = "plan_no_slots";
		} else if (
			this.deps.hub.isConnected(serverId) &&
			!this.deps.hub.hasFeature(serverId, "offsite-backups")
		) {
			reason = "agent_outdated";
		}
		return {
			enabled: reason === null,
			reason,
			retentionDays,
			slots,
			slotsUsed,
		};
	}

	private records(serverId: string): Promise<RecordLean[]> {
		return BackupRecord.find({ serverId: toObjectId(serverId) })
			.sort({ createdAt: -1 })
			.lean<RecordLean[]>()
			.exec();
	}

	private remoteCount(serverId: string): Promise<number> {
		return BackupRecord.countDocuments({
			s3Key: { $ne: null },
			serverId: toObjectId(serverId),
			uploadedAt: { $ne: null },
		}).exec();
	}

	async toDtos(records: readonly RecordLean[]): Promise<BackupRecordDto[]> {
		const users = await findUsers(records.map((record) => record.createdBy));
		return records.map((record) => this.toDto(record, users));
	}

	toDto(
		record: RecordLean | BackupRecordFields,
		users: Map<string, { id: string; name: string }> = new Map()
	): BackupRecordDto {
		const user = record.createdBy ? users.get(record.createdBy) : undefined;
		const remote = record.s3Key && record.uploadedAt;
		return {
			createdAt: iso(record.createdAt) ?? new Date(0).toISOString(),
			createdBy: user ? { id: user.id, name: user.name } : null,
			error: record.error ?? null,
			id: record.backupId,
			localVerifiedAt: iso(record.localVerifiedAt),
			location: record.location,
			name: record.name,
			remote: remote
				? {
						expiresAt: iso(record.expiresAt),
						uploadedAt: iso(record.uploadedAt) ?? new Date(0).toISOString(),
					}
				: null,
			scheduleId: record.scheduleId ?? null,
			sha256: record.sha256 ?? null,
			sizeBytes: record.sizeBytes,
			status: record.status,
		};
	}

	private publish(
		serverId: string,
		record: RecordLean | null,
		deleted = false
	) {
		if (record) {
			this.deps.bus.publish(serverId, {
				deleted,
				record: this.toDto(record),
				type: "backupRecord",
			});
		}
	}

	/**
	 * Mirror one agent backup (list entry or `backup` event) into its record.
	 * Returns the updated record.
	 */
	async mirror(
		serverId: string,
		backup: Backup,
		now = new Date(),
		extra: Partial<
			Pick<BackupRecordFields, "createdBy" | "offsiteRequested">
		> = {}
	): Promise<RecordLean | null> {
		const filter = { backupId: backup.id, serverId: toObjectId(serverId) };
		const existing = await BackupRecord.findOne(filter)
			.lean<RecordLean>()
			.exec();
		const remote = Boolean(existing?.s3Key && existing.uploadedAt);
		const busy =
			existing?.status === "uploading" || existing?.status === "fetching";
		const set: Record<string, unknown> = {
			localVerifiedAt: now,
			location: locationOf(true, remote),
			name: backup.name,
			scheduleId: backup.scheduleId ?? existing?.scheduleId ?? null,
			sha256: backup.sha256 ?? existing?.sha256 ?? null,
			sizeBytes: backup.sizeBytes,
		};
		// While a copy is in flight `updatedAt` keeps the time it went busy, so
		// the sweep can recover a copy a restart interrupted.
		if (!busy) {
			set.status = backup.status;
			set.error = backup.error ?? null;
			set.updatedAt = now;
		}
		if (extra.offsiteRequested !== undefined) {
			set.offsiteRequested = extra.offsiteRequested;
		}
		const updated = await BackupRecord.findOneAndUpdate(
			filter,
			{
				$set: set,
				$setOnInsert: {
					createdAt: new Date(backup.createdAt || now.getTime()),
					createdBy: extra.createdBy ?? null,
				},
			},
			{ returnDocument: "after", upsert: true }
		)
			.lean<RecordLean>()
			.exec();
		return updated;
	}

	/**
	 * `GET /backups`: with the agent online its list is mirrored first (local
	 * copies that disappeared lose `local`), then every record is returned.
	 */
	async list(server: Server): Promise<BackupsResponse> {
		const serverId = server._id.toString();
		const online = this.deps.hub.isConnected(serverId);
		if (online) {
			try {
				const { backups } = await this.deps.hub.call(
					serverId,
					"backup.list",
					{}
				);
				const now = new Date();
				for (const backup of backups) {
					await this.mirror(serverId, backup, now);
				}
				await this.forgetMissingLocal(
					serverId,
					backups.map((backup) => backup.id)
				);
			} catch (error) {
				if (!(error instanceof RpcError && error.code === "agent_offline")) {
					throw error;
				}
			}
		}
		const records = await this.records(serverId);
		const slotsUsed = records.filter((r) => r.s3Key && r.uploadedAt).length;
		return {
			agentOnline: online && this.deps.hub.isConnected(serverId),
			backups: await this.toDtos(records),
			offsite: this.summary(server, slotsUsed),
		};
	}

	/** Local copies the agent no longer lists: keep the remote copy, drop the rest. */
	private async forgetMissingLocal(
		serverId: string,
		present: readonly string[]
	): Promise<void> {
		const id = toObjectId(serverId);
		const gone = { backupId: { $nin: [...present] }, serverId: id };
		await BackupRecord.deleteMany({
			...gone,
			s3Key: null,
			status: { $nin: ["uploading", "fetching"] },
		}).exec();
		await BackupRecord.updateMany(
			{ ...gone, localVerifiedAt: { $ne: null }, s3Key: { $ne: null } },
			{ $set: { localVerifiedAt: null, location: "remote" } }
		).exec();
	}

	/** Mirror a `backup` event; a ready backup with a pending offsite request is uploaded. */
	async onBackupEvent(serverId: string, backup: Backup): Promise<void> {
		const record = await this.mirror(serverId, backup);
		this.publish(serverId, record);
		if (
			backup.status === "ready" &&
			record?.offsiteRequested &&
			!(record.s3Key && record.uploadedAt)
		) {
			this.upload(serverId, backup.id, { reason: "manual" }).catch((error) =>
				log.warn("offsite copy failed", {
					backupId: backup.id,
					error: errorMessage(error),
					serverId,
				})
			);
		}
	}

	/** Record a just-created local backup (POST /backups). */
	async recordCreated(
		serverId: string,
		backup: Backup,
		userId: string | null,
		offsite: boolean
	): Promise<BackupRecordDto> {
		const record = await this.mirror(serverId, backup, new Date(), {
			createdBy: userId,
			offsiteRequested: offsite,
		});
		this.publish(serverId, record);
		if (offsite && backup.status === "ready") {
			this.upload(serverId, backup.id, { reason: "manual" }).catch(
				() => undefined
			);
		}
		const users = await findUsers([userId]);
		return record
			? this.toDto(record, users)
			: this.toDto({
					backupId: backup.id,
					createdAt: new Date(backup.createdAt),
					createdBy: userId,
					error: backup.error ?? null,
					expiresAt: null,
					localVerifiedAt: new Date(),
					location: "local",
					name: backup.name,
					offsiteRequested: offsite,
					s3Key: null,
					scheduleId: backup.scheduleId ?? null,
					serverId: toObjectId(serverId),
					sha256: backup.sha256 ?? null,
					sizeBytes: backup.sizeBytes,
					status: backup.status,
					updatedAt: new Date(),
					uploadedAt: null,
					uploadId: null,
				});
	}

	/** Default of `CreateBackupInput.offsite`: on when the server can copy offsite. */
	async defaultOffsite(server: Server): Promise<boolean> {
		const summary = this.summary(
			server,
			await this.remoteCount(server._id.toString())
		);
		return summary.enabled && summary.slotsUsed < summary.slots;
	}

	/**
	 * Copy a ready local backup offsite. Manual copies need a free slot
	 * (409 `backup_slots_full`); scheduled ones (`scheduleId`) delete the
	 * schedule's oldest remote copies after the new copy completes. Runs the multipart upload in
	 * batches of UPLOAD_PARTS_PER_CALL presigned parts; aborts on failure.
	 */
	async upload(
		serverId: string,
		backupId: string,
		options: {
			reason: "manual" | "schedule";
			scheduleId?: string;
			userId?: string | null;
		} = {
			reason: "manual",
		}
	): Promise<BackupRecordDto> {
		const s3 = this.requireS3();
		const server = await GameServer.findById(serverId).exec();
		if (!server || server.status === "deleted") {
			throw notFound("Server not found");
		}
		const { retentionDays, slots } = this.limits(server);
		if (slots === 0) {
			throw conflict(
				"This plan has no offsite backup slots",
				"backup_slots_full"
			);
		}
		if (!this.deps.hub.hasFeature(serverId, "offsite-backups")) {
			throw new ApiHttpError(
				409,
				"agent_outdated",
				"Redeploy the server to update its agent",
				{ feature: "offsite-backups" }
			);
		}
		const key = `${serverId}:${backupId}`;
		if (this.uploading.has(key)) {
			throw conflict("This backup is already being copied", "busy");
		}
		this.uploading.add(key);
		try {
			const { backups } = await this.deps.hub.call(serverId, "backup.list", {});
			const local = backups.find((backup) => backup.id === backupId);
			if (local?.status !== "ready") {
				throw notFound("No ready local backup with this id");
			}
			const existing = await this.mirror(serverId, local);
			if (existing?.s3Key && existing.uploadedAt) {
				return this.toDto(existing);
			}
			// Rotate only after the new copy is complete: a failed upload must
			// never cost the schedule its last offsite copy.
			const victims = await this.planRoom(
				server,
				slots,
				options.scheduleId ?? null
			);
			const dto = await this.runUpload(
				s3,
				server,
				local,
				retentionDays,
				options
			);
			for (const record of victims) {
				await this.deleteRemote(serverId, record).catch((error) =>
					log.warn("offsite rotation failed", { error: errorMessage(error) })
				);
			}
			return dto;
		} finally {
			this.uploading.delete(key);
		}
	}

	/**
	 * The remote copies to delete once a new copy completes (nothing is
	 * deleted here): none while a slot is free; with every slot used, a
	 * scheduled copy replaces the schedule's oldest copies (it holds one
	 * slot over the limit while it uploads), a manual one is refused.
	 */
	private async planRoom(
		server: GameServerDoc,
		slots: number,
		scheduleId: string | null
	): Promise<RecordLean[]> {
		const remote = await BackupRecord.find({
			s3Key: { $ne: null },
			serverId: server._id,
			uploadedAt: { $ne: null },
		})
			.sort({ uploadedAt: 1 })
			.lean<RecordLean[]>()
			.exec();
		if (remote.length < slots) {
			return [];
		}
		if (!scheduleId) {
			throw slotsFull(slots);
		}
		const own = remote.filter((record) => record.scheduleId === scheduleId);
		const excess = remote.length - slots + 1;
		if (own.length < excess) {
			throw slotsFull(slots);
		}
		return own.slice(0, excess);
	}

	private async runUpload(
		s3: S3Client,
		server: GameServerDoc,
		local: Backup,
		retentionDays: number,
		options: { scheduleId?: string; userId?: string | null }
	): Promise<BackupRecordDto> {
		const serverId = server._id.toString();
		const { config } = s3;
		const objectKey = backupObjectKey(config, serverId, local.id);
		const plan = planMultipartParts(local.sizeBytes);
		const uploadId = await s3.createMultipartUpload(objectKey);
		const filter = { backupId: local.id, serverId: server._id };
		this.publish(
			serverId,
			await BackupRecord.findOneAndUpdate(
				filter,
				{
					$set: {
						error: null,
						s3Key: objectKey,
						status: "uploading",
						updatedAt: new Date(),
						uploadId,
					},
				},
				{ returnDocument: "after" }
			)
				.lean<RecordLean>()
				.exec()
		);
		try {
			const etags: { etag: string; partNumber: number }[] = [];
			for (
				let first = 1;
				first <= plan.partCount;
				first += UPLOAD_PARTS_PER_CALL
			) {
				const last = Math.min(
					plan.partCount,
					first + UPLOAD_PARTS_PER_CALL - 1
				);
				const parts: { partNumber: number; url: string }[] = [];
				for (let partNumber = first; partNumber <= last; partNumber += 1) {
					parts.push({
						partNumber,
						url: await s3.presignUploadPart(
							objectKey,
							uploadId,
							partNumber,
							UPLOAD_PART_URL_TTL_SECONDS
						),
					});
				}
				const result = await this.deps.hub.call(
					serverId,
					"backup.upload",
					{ id: local.id, partSizeBytes: plan.partSizeBytes, parts },
					{ timeoutMs: rpcTimeoutFor("backup.upload") }
				);
				if (result.sizeBytes !== local.sizeBytes) {
					throw new Error("The backup changed size while it was uploaded");
				}
				const wanted = new Set(parts.map((part) => part.partNumber));
				const got = result.parts.filter((part) => wanted.has(part.partNumber));
				if (got.length !== parts.length) {
					throw new Error("The agent did not upload every part");
				}
				etags.push(...got);
			}
			await s3.completeMultipartUpload(objectKey, uploadId, etags);
		} catch (error) {
			await s3.abortMultipartUpload(objectKey, uploadId).catch((abortError) =>
				log.warn("multipart abort failed", {
					error: errorMessage(abortError),
				})
			);
			const message = errorMessage(error).slice(0, ERROR_MAX_CHARS);
			const failed = await BackupRecord.findOneAndUpdate(
				filter,
				{
					$set: {
						error: `Offsite copy failed: ${message}`,
						s3Key: null,
						status: "ready",
						updatedAt: new Date(),
						uploadId: null,
					},
				},
				{ returnDocument: "after" }
			)
				.lean<RecordLean>()
				.exec();
			this.publish(serverId, failed);
			await logActivity({
				message: `Offsite copy of backup "${local.name}" failed: ${message}`,
				metadata: { backupId: local.id, offsite: true },
				serverId,
				type: "backup.failed",
			});
			throw error instanceof ApiHttpError || error instanceof RpcError
				? error
				: new ApiHttpError(
						502,
						"offsite_failed",
						`Offsite copy failed: ${message}`
					);
		}
		const now = new Date();
		const done = await BackupRecord.findOneAndUpdate(
			filter,
			{
				$set: {
					error: null,
					expiresAt:
						retentionDays > 0
							? new Date(now.getTime() + retentionDays * DAY_MS)
							: null,
					location: "both",
					offsiteRequested: false,
					scheduleId: local.scheduleId ?? options.scheduleId ?? null,
					sha256: local.sha256 ?? null,
					status: "ready",
					updatedAt: now,
					uploadedAt: now,
					uploadId: null,
				},
			},
			{ returnDocument: "after" }
		)
			.lean<RecordLean>()
			.exec();
		this.publish(serverId, done);
		await logActivity({
			message: `Backup "${local.name}" copied offsite`,
			metadata: { backupId: local.id, sizeBytes: local.sizeBytes },
			serverId,
			type: "backup.offsite",
			userId: options.userId ?? null,
		});
		if (!done) {
			throw notFound("Backup record disappeared");
		}
		return this.toDto(done);
	}

	/** Delete the schedule's remote copies beyond `keepLast` (newest kept). */
	async rotateSchedule(
		serverId: string,
		scheduleId: string,
		keepLast: number
	): Promise<number> {
		const own = await BackupRecord.find({
			s3Key: { $ne: null },
			scheduleId,
			serverId: toObjectId(serverId),
			uploadedAt: { $ne: null },
		})
			.sort({ uploadedAt: -1 })
			.lean<RecordLean[]>()
			.exec();
		let removed = 0;
		for (const record of own.slice(keepLast)) {
			await this.deleteRemote(serverId, record);
			removed += 1;
		}
		return removed;
	}

	private async deleteRemote(
		serverId: string,
		record: RecordLean
	): Promise<void> {
		const s3 = this.requireS3();
		if (record.s3Key) {
			await s3.deleteObject(record.s3Key);
		}
		if (record.localVerifiedAt && record.location !== "remote") {
			const updated = await BackupRecord.findOneAndUpdate(
				{ _id: record._id },
				{
					$set: {
						expiresAt: null,
						location: "local",
						s3Key: null,
						updatedAt: new Date(),
						uploadedAt: null,
					},
				},
				{ returnDocument: "after" }
			)
				.lean<RecordLean>()
				.exec();
			this.publish(serverId, updated);
			return;
		}
		await BackupRecord.deleteOne({ _id: record._id }).exec();
		this.publish(serverId, record, true);
	}

	private async findRecord(serverId: string, backupId: string) {
		return await BackupRecord.findOne({
			backupId,
			serverId: toObjectId(serverId),
		})
			.lean<RecordLean>()
			.exec();
	}

	/** `DELETE /backups/:backupId?scope=`. */
	async delete(
		server: Server,
		backupId: string,
		scope: DeleteBackupScope
	): Promise<void> {
		const serverId = server._id.toString();
		const record = await this.findRecord(serverId, backupId);
		const wantsLocal = scope !== "remote";
		const wantsRemote = scope !== "local";
		const hasRemote = Boolean(record?.s3Key && record.uploadedAt);
		if (wantsLocal && (record === null || record.location !== "remote")) {
			// The agent owns the local copy (errors such as offline surface as-is).
			await this.deps.hub.call(serverId, "backup.delete", { id: backupId });
		}
		if (wantsRemote && hasRemote && record) {
			await this.deleteRemote(serverId, {
				...record,
				localVerifiedAt: wantsLocal ? null : record.localVerifiedAt,
				location: wantsLocal ? "remote" : record.location,
			});
			return;
		}
		if (!record) {
			return;
		}
		if (wantsLocal && hasRemote) {
			const updated = await BackupRecord.findOneAndUpdate(
				{ _id: record._id },
				{
					$set: {
						localVerifiedAt: null,
						location: "remote",
						updatedAt: new Date(),
					},
				},
				{ returnDocument: "after" }
			)
				.lean<RecordLean>()
				.exec();
			this.publish(serverId, updated);
			return;
		}
		if (wantsLocal) {
			await BackupRecord.deleteOne({ _id: record._id }).exec();
			this.publish(serverId, record, true);
		}
	}

	/** Presigned GET of a remote copy (download 302). */
	async downloadUrl(serverId: string, backupId: string): Promise<string> {
		const s3 = this.requireS3();
		const record = await this.findRecord(serverId, backupId);
		if (!(record?.s3Key && record.uploadedAt)) {
			throw notFound("This backup has no offsite copy");
		}
		const safeName =
			record.name.replace(/[^\w .-]+/g, "_").slice(0, 80) || "backup";
		return await s3.presign("GET", record.s3Key, DOWNLOAD_URL_TTL_SECONDS, {
			"response-content-disposition": `attachment; filename="${safeName}.tar.gz"`,
		});
	}

	/**
	 * Restore: a local copy is restored directly; a remote-only one is
	 * fetched onto the VM first (`backup.fetch` with a presigned GET).
	 */
	async restore(server: Server, backupId: string): Promise<void> {
		const serverId = server._id.toString();
		const record = await this.findRecord(serverId, backupId);
		if (!this.deps.hub.isConnected(serverId)) {
			throw agentOffline();
		}
		if (record && record.location === "remote") {
			await this.fetchRemote(serverId, record);
		}
		await this.deps.hub.call(
			serverId,
			"backup.restore",
			{ id: backupId },
			{ timeoutMs: rpcTimeoutFor("backup.restore") }
		);
	}

	private async fetchRemote(
		serverId: string,
		record: RecordLean
	): Promise<void> {
		const s3 = this.requireS3();
		if (!record.s3Key) {
			throw notFound("This backup has no offsite copy");
		}
		const url = await s3.presign("GET", record.s3Key, FETCH_URL_TTL_SECONDS);
		if (!isAllowedBackupUrl(url, s3.config)) {
			throw new ApiHttpError(
				500,
				"internal",
				"Refusing a non-bucket backup URL"
			);
		}
		const filter = { _id: record._id };
		this.publish(
			serverId,
			await BackupRecord.findOneAndUpdate(
				filter,
				{ $set: { status: "fetching", updatedAt: new Date() } },
				{ returnDocument: "after" }
			)
				.lean<RecordLean>()
				.exec()
		);
		try {
			const backup = await this.deps.hub.call(
				serverId,
				"backup.fetch",
				{
					createdAt: new Date(record.createdAt).getTime(),
					id: record.backupId,
					name: record.name,
					...(record.scheduleId ? { scheduleId: record.scheduleId } : {}),
					...(record.sha256 ? { sha256: record.sha256 } : {}),
					sizeBytes: record.sizeBytes,
					url,
				},
				{ timeoutMs: rpcTimeoutFor("backup.fetch") }
			);
			const updated = await BackupRecord.findOneAndUpdate(
				filter,
				{
					$set: {
						error: null,
						localVerifiedAt: new Date(),
						location: "both",
						sha256: backup.sha256 ?? record.sha256,
						status: "ready",
						updatedAt: new Date(),
					},
				},
				{ returnDocument: "after" }
			)
				.lean<RecordLean>()
				.exec();
			this.publish(serverId, updated);
		} catch (error) {
			if (error instanceof RpcError && error.code === "already_exists") {
				// The server already has the backup: the record is local again.
				this.publish(
					serverId,
					await BackupRecord.findOneAndUpdate(
						filter,
						{
							$set: {
								error: null,
								localVerifiedAt: new Date(),
								location: "both",
								status: "ready",
								updatedAt: new Date(),
							},
						},
						{ returnDocument: "after" }
					)
						.lean<RecordLean>()
						.exec()
				);
				return;
			}
			const updated = await BackupRecord.findOneAndUpdate(
				filter,
				{
					$set: {
						error: `Download to the server failed: ${errorMessage(error).slice(0, ERROR_MAX_CHARS)}`,
						status: "ready",
						updatedAt: new Date(),
					},
				},
				{ returnDocument: "after" }
			)
				.lean<RecordLean>()
				.exec();
			this.publish(serverId, updated);
			throw error;
		}
	}

	start(): void {
		if (this.timer || !this.s3) {
			return;
		}
		this.timer = setInterval(() => {
			this.maybeSweep().catch((error) =>
				log.warn("backup sweep failed", { error: errorMessage(error) })
			);
		}, SWEEP_CHECK_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/** Run the sweep once a day at BACKUP_SWEEP_UTC_HOUR. */
	async maybeSweep(now = new Date()): Promise<boolean> {
		const day = now.toISOString().slice(0, 10);
		if (
			now.getUTCHours() !== BACKUP_SWEEP_UTC_HOUR ||
			this.lastSweepDay === day
		) {
			return false;
		}
		this.lastSweepDay = day;
		await this.sweep(now);
		return true;
	}

	/**
	 * Nightly sweep under a platform lock: expired remote copies, copies of
	 * servers deleted over DELETED_SERVER_BACKUP_GRACE_DAYS ago, and multipart
	 * uploads older than STALE_MULTIPART_UPLOAD_HOURS that no record tracks.
	 */
	async sweep(
		now = new Date()
	): Promise<{ aborted: number; expired: number; orphaned: number }> {
		const result = { aborted: 0, expired: 0, orphaned: 0 };
		const { s3 } = this;
		if (!s3) {
			return result;
		}
		if (
			!(await acquirePlatformLock(
				SWEEP_LOCK,
				this.instanceId,
				SWEEP_LEASE_MS,
				now
			))
		) {
			return result;
		}
		try {
			const expired = await BackupRecord.find({
				expiresAt: { $lte: now },
				s3Key: { $ne: null },
			})
				.lean<RecordLean[]>()
				.exec();
			for (const record of expired) {
				await this.deleteRemote(record.serverId.toString(), record).catch(
					(error) =>
						log.warn("expiring backup failed", { error: errorMessage(error) })
				);
				result.expired += 1;
			}
			const cutoff = new Date(
				now.getTime() - DELETED_SERVER_BACKUP_GRACE_DAYS * DAY_MS
			);
			const deleted = await GameServer.find({
				deletedAt: { $lte: cutoff },
				status: "deleted",
			})
				.select({ _id: 1 })
				.lean()
				.exec();
			for (const server of deleted) {
				const records = await BackupRecord.find({ serverId: server._id })
					.lean<RecordLean[]>()
					.exec();
				for (const record of records) {
					if (record.s3Key) {
						await s3.deleteObject(record.s3Key).catch(() => undefined);
						result.orphaned += 1;
					}
				}
				await BackupRecord.deleteMany({ serverId: server._id }).exec();
			}
			const staleBefore =
				now.getTime() - STALE_MULTIPART_UPLOAD_HOURS * HOUR_MS;
			// Copies interrupted by a restart: back to ready (their upload is aborted below).
			await BackupRecord.updateMany(
				{
					status: { $in: ["uploading", "fetching"] },
					updatedAt: { $lte: new Date(staleBefore) },
				},
				{ $set: { status: "ready", uploadId: null } }
			).exec();
			const uploads = await s3.listMultipartUploads(s3.config.prefix);
			for (const upload of uploads) {
				if (upload.initiated.getTime() > staleBefore) {
					continue;
				}
				const tracked = await BackupRecord.exists({
					status: "uploading",
					uploadId: upload.uploadId,
				}).exec();
				if (!tracked) {
					await s3
						.abortMultipartUpload(upload.key, upload.uploadId)
						.catch(() => undefined);
					result.aborted += 1;
				}
			}
			log.info("backup sweep finished", result);
		} finally {
			await releasePlatformLock(SWEEP_LOCK, this.instanceId).catch(
				() => undefined
			);
		}
		return result;
	}
}
