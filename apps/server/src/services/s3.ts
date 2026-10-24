import {
	type BackupS3Config,
	bucketHost,
	objectUrl,
} from "@alchemy/shared/backups-offsite";
import { AwsClient } from "aws4fetch";

import { createLogger } from "../lib/logger";

const log = createLogger("s3");

const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_ID = /<UploadId>([^<]+)<\/UploadId>/;
const ERROR_CODE = /<Code>([^<]+)<\/Code>/;
const ERROR_MESSAGE = /<Message>([^<]*)<\/Message>/;
const UPLOAD_ENTRY = /<Upload>([\s\S]*?)<\/Upload>/g;
const KEY = /<Key>([^<]+)<\/Key>/;
const INITIATED = /<Initiated>([^<]+)<\/Initiated>/;
const TRUNCATED = /<IsTruncated>true<\/IsTruncated>/;
const NEXT_KEY_MARKER = /<NextKeyMarker>([^<]*)<\/NextKeyMarker>/;
const NEXT_UPLOAD_MARKER = /<NextUploadIdMarker>([^<]*)<\/NextUploadIdMarker>/;
const MAX_LIST_PAGES = 20;

const XML_ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&apos;": "'",
	"&gt;": ">",
	"&lt;": "<",
	"&quot;": '"',
};
const XML_ENTITY = /&(?:amp|apos|gt|lt|quot);/g;

function decodeXml(text: string): string {
	return text.replace(XML_ENTITY, (entity) => XML_ENTITIES[entity] ?? entity);
}

function escapeXmlText(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

/** An S3 error response (status + `<Code>`). */
export class S3Error extends Error {
	readonly code: string;
	readonly status: number;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "S3Error";
		this.status = status;
		this.code = code;
	}
}

export interface MultipartUploadEntry {
	initiated: Date;
	key: string;
	uploadId: string;
}

/**
 * Minimal S3 client for offsite backups (v4 F2): SigV4 signed requests and
 * presigned URLs with `aws4fetch`. Works with Hetzner Object Storage, R2,
 * MinIO (path-style) and AWS.
 */
export class S3Client {
	readonly config: BackupS3Config;
	private readonly aws: AwsClient;
	private readonly fetchImpl: typeof fetch;

	constructor(config: BackupS3Config, fetchImpl: typeof fetch = fetch) {
		this.config = config;
		this.fetchImpl = fetchImpl;
		this.aws = new AwsClient({
			accessKeyId: config.accessKeyId,
			region: config.region,
			retries: 0,
			secretAccessKey: config.secretAccessKey,
			service: "s3",
		});
	}

	/** Bucket root URL (`/` of the bucket host, or `/<bucket>/` path-style). */
	private bucketUrl(): URL {
		const { protocol } = new URL(this.config.endpoint);
		const host = bucketHost(this.config);
		return new URL(
			this.config.forcePathStyle
				? `${protocol}//${host}/${this.config.bucket}/`
				: `${protocol}//${host}/`
		);
	}

	private objectUrl(key: string, query: Record<string, string> = {}): URL {
		const url = new URL(objectUrl(this.config, key));
		for (const [name, value] of Object.entries(query)) {
			url.searchParams.set(name, value);
		}
		return url;
	}

	/** A presigned URL (`X-Amz-Expires` seconds) for `method` on `key`. */
	async presign(
		method: "GET" | "PUT",
		key: string,
		expiresSeconds: number,
		query: Record<string, string> = {}
	): Promise<string> {
		const url = this.objectUrl(key, query);
		url.searchParams.set("X-Amz-Expires", String(Math.floor(expiresSeconds)));
		const signed = await this.aws.sign(url.toString(), {
			aws: { signQuery: true },
			method,
		});
		return signed.url;
	}

	private async send(
		method: string,
		url: URL,
		body?: string
	): Promise<{ status: number; text: string }> {
		const signed = await this.aws.sign(url.toString(), {
			...(body === undefined
				? {}
				: { body, headers: { "content-type": "application/xml" } }),
			method,
		});
		const response = await this.fetchImpl(signed, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		const text = await response.text();
		// CompleteMultipartUpload can fail with 200 and an <Error> body.
		if (!response.ok || text.includes("<Error>")) {
			const code = ERROR_CODE.exec(text)?.[1] ?? `HTTP${response.status}`;
			const message = ERROR_MESSAGE.exec(text)?.[1] ?? response.statusText;
			throw new S3Error(
				response.ok ? 500 : response.status,
				code,
				`S3 ${method} failed: ${code} ${decodeXml(message)}`.trim()
			);
		}
		return { status: response.status, text };
	}

	async createMultipartUpload(key: string): Promise<string> {
		const { text } = await this.send(
			"POST",
			this.objectUrl(key, { uploads: "" })
		);
		const uploadId = UPLOAD_ID.exec(text)?.[1];
		if (!uploadId) {
			throw new S3Error(500, "InvalidResponse", "S3 returned no UploadId");
		}
		return decodeXml(uploadId);
	}

	/** Presigned UploadPart PUT URL. */
	presignUploadPart(
		key: string,
		uploadId: string,
		partNumber: number,
		expiresSeconds: number
	): Promise<string> {
		return this.presign("PUT", key, expiresSeconds, {
			partNumber: String(partNumber),
			uploadId,
		});
	}

	async completeMultipartUpload(
		key: string,
		uploadId: string,
		parts: readonly { etag: string; partNumber: number }[]
	): Promise<void> {
		const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
		const body = `<CompleteMultipartUpload>${sorted
			.map(
				(part) =>
					`<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXmlText(part.etag)}</ETag></Part>`
			)
			.join("")}</CompleteMultipartUpload>`;
		await this.send("POST", this.objectUrl(key, { uploadId }), body);
	}

	async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
		try {
			await this.send("DELETE", this.objectUrl(key, { uploadId }));
		} catch (error) {
			if (error instanceof S3Error && error.code === "NoSuchUpload") {
				return;
			}
			throw error;
		}
	}

	async deleteObject(key: string): Promise<void> {
		try {
			await this.send("DELETE", this.objectUrl(key));
		} catch (error) {
			if (error instanceof S3Error && error.status === 404) {
				return;
			}
			throw error;
		}
	}

	/** In-progress multipart uploads under `prefix` (paged, bounded). */
	async listMultipartUploads(prefix: string): Promise<MultipartUploadEntry[]> {
		const out: MultipartUploadEntry[] = [];
		let keyMarker = "";
		let uploadIdMarker = "";
		for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
			const url = this.bucketUrl();
			url.searchParams.set("uploads", "");
			url.searchParams.set("prefix", prefix);
			if (keyMarker) {
				url.searchParams.set("key-marker", keyMarker);
			}
			if (uploadIdMarker) {
				url.searchParams.set("upload-id-marker", uploadIdMarker);
			}
			const { text } = await this.send("GET", url);
			for (const match of text.matchAll(UPLOAD_ENTRY)) {
				const entry = match[1] ?? "";
				const key = KEY.exec(entry)?.[1];
				const uploadId = UPLOAD_ID.exec(entry)?.[1];
				const initiated = INITIATED.exec(entry)?.[1];
				if (key && uploadId && initiated) {
					out.push({
						initiated: new Date(initiated),
						key: decodeXml(key),
						uploadId: decodeXml(uploadId),
					});
				}
			}
			if (!TRUNCATED.test(text)) {
				break;
			}
			keyMarker = decodeXml(NEXT_KEY_MARKER.exec(text)?.[1] ?? "");
			uploadIdMarker = decodeXml(NEXT_UPLOAD_MARKER.exec(text)?.[1] ?? "");
			if (!(keyMarker || uploadIdMarker)) {
				log.warn("truncated multipart listing without markers");
				break;
			}
		}
		return out;
	}
}
