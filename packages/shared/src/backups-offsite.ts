import { z } from "zod";

/**
 * Offsite backups (v4 F2). Local backups (`backup.create`) live on the
 * game's Volume; with an S3-compatible bucket configured (Hetzner Object
 * Storage, Cloudflare R2, MinIO, AWS) the control plane copies them
 * offsite:
 *
 *   1. control plane: CreateMultipartUpload (signed request, SigV4) for
 *      `backupObjectKey(...)`, then presigns one UploadPart PUT URL per part
 *      ({@link planMultipartParts}, {@link UPLOAD_PART_URL_TTL_SECONDS});
 *   2. agent (feature "offsite-backups"): `backup.upload {id, partSizeBytes,
 *      parts}` PUTs byte ranges of the local archive to those URLs, at most
 *      {@link UPLOAD_PARTS_PER_CALL} parts per call (the control plane
 *      calls again for the next batch) and returns each part's ETag;
 *   3. control plane: CompleteMultipartUpload with the ETags (AbortMultipartUpload
 *      on any failure) and upserts the `BackupRecord`.
 *
 * Restore of a remote-only backup: `backup.fetch {url}` with a presigned
 * GET (the control plane checks {@link isAllowedBackupUrl}) downloads it
 * into the local backups dir, then `backup.restore {id}` as usual.
 * Download: `GET /backups/:backupId/download` answers 302 to a presigned
 * GET ({@link DOWNLOAD_URL_TTL_SECONDS}, `response-content-disposition`
 * attachment).
 *
 * The control plane signs with `aws4fetch` (`AwsClient.sign(url, { method,
 * aws: { signQuery: true } })` with `X-Amz-Expires` set on the URL), or any
 * SigV4 implementation; agents never see the bucket credentials.
 *
 * Every variable is optional: without a complete `BACKUP_S3_*` set offsite
 * backups are disabled (`CatalogFeatures.offsiteBackups = false`, the UI
 * hides the offsite options and every offsite route answers 409
 * `offsite_disabled`).
 */

/** S3 minimum part size (except the last part). */
export const S3_MIN_PART_BYTES = 5 * 1024 * 1024;
/** S3 maximum part size. */
export const S3_MAX_PART_BYTES = 5 * 1024 * 1024 * 1024;
/** S3 maximum number of parts per upload. */
export const S3_MAX_PARTS = 10_000;
/** Default part size; grows for huge archives so the part count stays <= MAX_UPLOAD_PARTS. */
export const DEFAULT_UPLOAD_PART_BYTES = 64 * 1024 * 1024;
/** Our own cap on parts per upload (keeps the RPC count small). */
export const MAX_UPLOAD_PARTS = 1000;
/** Max parts the control plane passes in one `backup.upload` call. */
export const UPLOAD_PARTS_PER_CALL = 100;
/** Parts the agent uploads concurrently within one call. */
export const UPLOAD_PART_CONCURRENCY = 4;
/** Lifetime of presigned UploadPart URLs (a batch must finish within it). */
export const UPLOAD_PART_URL_TTL_SECONDS = 6 * 60 * 60;
/** Lifetime of the presigned GET handed to `backup.fetch`. */
export const FETCH_URL_TTL_SECONDS = 2 * 60 * 60;
/** Lifetime of the presigned GET behind the download 302. */
export const DOWNLOAD_URL_TTL_SECONDS = 15 * 60;
/** Remote copies of a deleted server's backups are kept this long, then swept. */
export const DELETED_SERVER_BACKUP_GRACE_DAYS = 7;
/** Default object key prefix inside the bucket. */
export const DEFAULT_BACKUP_S3_PREFIX = "game-backups/";
/** The nightly sweep (expiry, orphaned multipart uploads) runs at this UTC hour. */
export const BACKUP_SWEEP_UTC_HOUR = 3;
/** Multipart uploads older than this with no record are aborted by the sweep. */
export const STALE_MULTIPART_UPLOAD_HOURS = 24;

// ---------------------------------------------------------------------------
// Configuration (API server env)
// ---------------------------------------------------------------------------

const optionalTrimmed = z
	.string()
	.trim()
	.optional()
	.transform((value) => (value ? value : undefined));

/** `BACKUP_S3_*` on the API server. All optional; see {@link parseBackupS3Config}. */
export const BackupS3EnvSchema = z.object({
	BACKUP_S3_ACCESS_KEY_ID: optionalTrimmed,
	BACKUP_S3_BUCKET: optionalTrimmed,
	/** e.g. https://fsn1.your-objectstorage.com, https://<account>.r2.cloudflarestorage.com, http://127.0.0.1:9000 */
	BACKUP_S3_ENDPOINT: optionalTrimmed,
	/** "1": path-style URLs (`<endpoint>/<bucket>/<key>`, MinIO); default virtual-hosted (`<bucket>.<host>`). */
	BACKUP_S3_FORCE_PATH_STYLE: z.enum(["0", "1"]).optional(),
	/** Key prefix, default {@link DEFAULT_BACKUP_S3_PREFIX}; must end with "/". */
	BACKUP_S3_PREFIX: optionalTrimmed,
	/** SigV4 region: Hetzner "fsn1"/"nbg1"/"hel1", R2 "auto", MinIO/AWS "us-east-1". Default "auto". */
	BACKUP_S3_REGION: optionalTrimmed,
	BACKUP_S3_SECRET_ACCESS_KEY: optionalTrimmed,
});
export type BackupS3Env = z.input<typeof BackupS3EnvSchema>;

export interface BackupS3Config {
	readonly accessKeyId: string;
	readonly bucket: string;
	/** Normalized endpoint origin (no trailing slash). */
	readonly endpoint: string;
	readonly forcePathStyle: boolean;
	readonly prefix: string;
	readonly region: string;
	readonly secretAccessKey: string;
}

const REQUIRED_BACKUP_S3_KEYS = [
	"BACKUP_S3_ENDPOINT",
	"BACKUP_S3_BUCKET",
	"BACKUP_S3_ACCESS_KEY_ID",
	"BACKUP_S3_SECRET_ACCESS_KEY",
] as const;
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const TRAILING_SLASHES = /\/+$/;

/**
 * The offsite backup config, or null when none of the required variables
 * is set (feature disabled). Throws when only some are set, the endpoint
 * is not an http(s) origin, or the bucket name is invalid, so a typo fails
 * the boot instead of silently disabling backups.
 */
export function parseBackupS3Config(
	env: Record<string, string | undefined>
): BackupS3Config | null {
	const parsed = BackupS3EnvSchema.parse(env);
	const present = REQUIRED_BACKUP_S3_KEYS.filter((key) => parsed[key]);
	if (present.length === 0) {
		return null;
	}
	if (present.length < REQUIRED_BACKUP_S3_KEYS.length) {
		const missing = REQUIRED_BACKUP_S3_KEYS.filter((key) => !parsed[key]);
		throw new Error(
			`Offsite backups are partially configured; missing ${missing.join(", ")}`
		);
	}
	const endpointUrl = new URL(parsed.BACKUP_S3_ENDPOINT as string);
	if (endpointUrl.protocol !== "https:" && endpointUrl.protocol !== "http:") {
		throw new Error("BACKUP_S3_ENDPOINT must be an http(s) URL");
	}
	const bucket = parsed.BACKUP_S3_BUCKET as string;
	if (!BUCKET_NAME.test(bucket)) {
		throw new Error(`Invalid BACKUP_S3_BUCKET "${bucket}"`);
	}
	const prefix = parsed.BACKUP_S3_PREFIX ?? DEFAULT_BACKUP_S3_PREFIX;
	return {
		accessKeyId: parsed.BACKUP_S3_ACCESS_KEY_ID as string,
		bucket,
		endpoint: endpointUrl.origin.replace(TRAILING_SLASHES, ""),
		forcePathStyle: parsed.BACKUP_S3_FORCE_PATH_STYLE === "1",
		prefix: prefix.endsWith("/") ? prefix : `${prefix}/`,
		region: parsed.BACKUP_S3_REGION ?? "auto",
		secretAccessKey: parsed.BACKUP_S3_SECRET_ACCESS_KEY as string,
	};
}

/** Object key of a backup: `<prefix><serverId>/<backupId>.tar.gz`. */
export function backupObjectKey(
	config: Pick<BackupS3Config, "prefix">,
	serverId: string,
	backupId: string
): string {
	return `${config.prefix}${serverId}/${backupId}.tar.gz`;
}

/** Host that serves the bucket's objects (virtual-hosted or path-style). */
export function bucketHost(
	config: Pick<BackupS3Config, "bucket" | "endpoint" | "forcePathStyle">
): string {
	const { host } = new URL(config.endpoint);
	return config.forcePathStyle ? host : `${config.bucket}.${host}`;
}

/** Unsigned object URL (the input to presigning). Key segments are percent-encoded. */
export function objectUrl(
	config: Pick<BackupS3Config, "bucket" | "endpoint" | "forcePathStyle">,
	key: string
): string {
	const { protocol } = new URL(config.endpoint);
	const encodedKey = key.split("/").map(encodeURIComponent).join("/");
	return config.forcePathStyle
		? `${protocol}//${bucketHost(config)}/${config.bucket}/${encodedKey}`
		: `${protocol}//${bucketHost(config)}/${encodedKey}`;
}

/**
 * Whether `url` may be handed to the agent for `backup.fetch`: same scheme
 * and host as the bucket, no credentials in the URL, and (path-style)
 * inside the bucket. The bucket host is the only host on this allowlist.
 */
export function isAllowedBackupUrl(
	url: string,
	config: Pick<BackupS3Config, "bucket" | "endpoint" | "forcePathStyle">
): boolean {
	try {
		const parsed = new URL(url);
		const endpoint = new URL(config.endpoint);
		if (
			parsed.protocol !== endpoint.protocol ||
			parsed.username !== "" ||
			parsed.password !== "" ||
			parsed.host !== bucketHost(config)
		) {
			return false;
		}
		return (
			!config.forcePathStyle || parsed.pathname.startsWith(`/${config.bucket}/`)
		);
	} catch {
		return false;
	}
}

export interface MultipartPlan {
	/** Number of parts (>= 1). */
	partCount: number;
	/** Size of every part except possibly the last. */
	partSizeBytes: number;
}

/**
 * Part layout for an archive of `sizeBytes`: {@link DEFAULT_UPLOAD_PART_BYTES}
 * parts, grown (in MiB steps) so there are at most {@link MAX_UPLOAD_PARTS}.
 * Throws when the archive exceeds what S3 can hold in MAX_UPLOAD_PARTS parts.
 */
export function planMultipartParts(sizeBytes: number): MultipartPlan {
	if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
		throw new Error(`Invalid archive size ${sizeBytes}`);
	}
	const mib = 1024 * 1024;
	const minForCount = Math.ceil(sizeBytes / MAX_UPLOAD_PARTS / mib) * mib;
	const partSizeBytes = Math.max(DEFAULT_UPLOAD_PART_BYTES, minForCount);
	if (partSizeBytes > S3_MAX_PART_BYTES) {
		throw new Error(`Archive of ${sizeBytes} bytes is too large to upload`);
	}
	return {
		partCount: Math.max(1, Math.ceil(sizeBytes / partSizeBytes)),
		partSizeBytes,
	};
}

/** Byte range `[start, end)` of 1-based `partNumber`. */
export function partRange(
	partNumber: number,
	plan: MultipartPlan,
	sizeBytes: number
): { end: number; start: number } {
	const start = (partNumber - 1) * plan.partSizeBytes;
	return { end: Math.min(sizeBytes, start + plan.partSizeBytes), start };
}

// ---------------------------------------------------------------------------
// Agent RPCs (feature "offsite-backups")
// ---------------------------------------------------------------------------

const SHA256_HEX = /^[a-f0-9]{64}$/;
const BackupIdParam = z.string().min(1).max(128);

/** `backup.upload` params: upload these parts of local backup `id`. */
export const BackupUploadParamsSchema = z.object({
	id: BackupIdParam,
	/** Must equal `planMultipartParts(size).partSizeBytes` of the archive. */
	partSizeBytes: z.number().int().min(S3_MIN_PART_BYTES).max(S3_MAX_PART_BYTES),
	parts: z
		.array(
			z.object({
				partNumber: z.number().int().min(1).max(S3_MAX_PARTS),
				/** Presigned UploadPart PUT URL (https, or http only for a dev MinIO). */
				url: z.string().url().max(4096),
			})
		)
		.min(1)
		.max(UPLOAD_PARTS_PER_CALL),
});
export type BackupUploadParams = z.input<typeof BackupUploadParamsSchema>;

export const BackupUploadResultSchema = z.object({
	parts: z
		.array(
			z.object({
				/** ETag response header, quotes included, as CompleteMultipartUpload expects. */
				etag: z.string().min(1).max(256),
				partNumber: z.number().int().min(1).max(S3_MAX_PARTS),
			})
		)
		.max(UPLOAD_PARTS_PER_CALL),
	/** Size of the archive on disk (the control plane checks it against the plan). */
	sizeBytes: z.number().int().min(0),
});
export type BackupUploadResult = z.infer<typeof BackupUploadResultSchema>;

/**
 * `backup.fetch` params: download a remote backup into the local backups
 * dir as backup `id` (metadata `name`, `createdAt`, `scheduleId`), verify
 * `sizeBytes` and `sha256`, then report it like `backup.create` does
 * (result: `Backup`). Refused with `disk_full` when the archive does not
 * fit, `already_exists` when a local backup `id` exists.
 */
export const BackupFetchParamsSchema = z.object({
	createdAt: z.number().int().min(0),
	id: BackupIdParam,
	name: z.string().min(1).max(100),
	scheduleId: z.string().min(1).max(128).optional(),
	sha256: z.string().regex(SHA256_HEX).optional(),
	sizeBytes: z.number().int().min(0),
	url: z.string().url().max(4096),
});
export type BackupFetchParams = z.input<typeof BackupFetchParamsSchema>;

// ---------------------------------------------------------------------------
// REST DTOs
// ---------------------------------------------------------------------------

export const BackupLocationSchema = z.enum(["local", "remote", "both"]);
export type BackupLocation = z.infer<typeof BackupLocationSchema>;

export const BackupRecordStatusSchema = z.enum([
	"creating",
	"ready",
	"failed",
	"restoring",
	/** Being copied offsite. */
	"uploading",
	/** Remote copy being downloaded to the VM for a restore. */
	"fetching",
]);
export type BackupRecordStatus = z.infer<typeof BackupRecordStatusSchema>;

/**
 * One backup as `GET /backups` returns it: agent-local backups merged with
 * the control plane's `BackupRecord`s (same `id`). While the agent is
 * offline (hibernated) local entries come from the last mirrored list
 * (`localVerifiedAt` is then older than the response's `agentOnline: false`).
 */
export const BackupRecordDtoSchema = z.object({
	createdAt: z.string(),
	createdBy: z.object({ id: z.string(), name: z.string() }).nullable(),
	error: z.string().nullable(),
	id: z.string(),
	/** When the agent last listed the local copy; null for remote-only backups. */
	localVerifiedAt: z.string().nullable(),
	location: BackupLocationSchema,
	name: z.string(),
	remote: z
		.object({
			/** Removed by the nightly sweep after this time; null = kept until deleted. */
			expiresAt: z.string().nullable(),
			uploadedAt: z.string(),
		})
		.nullable(),
	scheduleId: z.string().nullable(),
	/** sha256 of the archive (agents with "offsite-backups" compute it); null when unknown. */
	sha256: z.string().nullable(),
	sizeBytes: z.number(),
	status: BackupRecordStatusSchema,
});
export type BackupRecordDto = z.infer<typeof BackupRecordDtoSchema>;

export const OffsiteBackupSummarySchema = z.object({
	/** Bucket configured on the platform and the agent supports it. */
	enabled: z.boolean(),
	/** Why it is unavailable: platform not configured, agent outdated, or plan without slots. */
	reason: z
		.enum(["not_configured", "agent_outdated", "plan_no_slots"])
		.nullable(),
	retentionDays: z.number().int().min(0),
	slots: z.number().int().min(0),
	slotsUsed: z.number().int().min(0),
});
export type OffsiteBackupSummary = z.infer<typeof OffsiteBackupSummarySchema>;

/** `GET /api/servers/:id/backups` (v4; v3 clients read only `backups[].id/name/status/sizeBytes/createdAt`). */
export const BackupsResponseSchema = z.object({
	agentOnline: z.boolean(),
	backups: z.array(BackupRecordDtoSchema),
	offsite: OffsiteBackupSummarySchema,
});
export type BackupsResponse = z.infer<typeof BackupsResponseSchema>;

/** `POST /api/servers/:id/backups`. */
export const CreateBackupInputSchema = z.object({
	name: z.string().trim().min(1).max(100),
	/** Copy offsite once created (default: true when offsite is enabled for the server). */
	offsite: z.boolean().optional(),
});
export type CreateBackupInput = z.input<typeof CreateBackupInputSchema>;

export const DeleteBackupScopeSchema = z.enum(["local", "remote", "all"]);
export type DeleteBackupScope = z.infer<typeof DeleteBackupScopeSchema>;
