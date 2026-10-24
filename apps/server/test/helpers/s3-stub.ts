import { createHash } from "node:crypto";

import type { BackupS3Config } from "@alchemy/shared/backups-offsite";

const PART_NUMBER = /<PartNumber>(\d+)<\/PartNumber>/g;

interface Upload {
	key: string;
	parts: Map<number, Uint8Array>;
}

/**
 * In-memory S3 (path-style, MinIO-like) for offsite backup tests:
 * multipart uploads, GET/DELETE objects, multipart listing. Checks that
 * every request is SigV4 signed (header or query) but not the signature.
 */
export class S3Stub {
	readonly objects = new Map<string, Uint8Array>();
	readonly uploads = new Map<string, Upload>();
	readonly requests: string[] = [];
	private server: ReturnType<typeof Bun.serve> | null = null;
	private seq = 0;
	readonly bucket = "test-bucket";

	start(): BackupS3Config {
		this.server = Bun.serve({
			fetch: (request) => this.handle(request),
			hostname: "127.0.0.1",
			port: 0,
		});
		return {
			accessKeyId: "AKIDTEST",
			bucket: this.bucket,
			endpoint: `http://127.0.0.1:${this.server.port}`,
			forcePathStyle: true,
			prefix: "game-backups/",
			region: "us-east-1",
			secretAccessKey: "secret-test",
		};
	}

	stop(): void {
		this.server?.stop(true);
	}

	private handle(request: Request): Promise<Response> | Response {
		const url = new URL(request.url);
		this.requests.push(`${request.method} ${url.pathname}${url.search}`);
		const signed =
			request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256") ||
			url.searchParams.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256";
		if (!signed) {
			return xmlError(403, "AccessDenied");
		}
		const prefix = `/${this.bucket}/`;
		if (url.pathname === prefix || url.pathname === `/${this.bucket}`) {
			return this.listUploads();
		}
		if (!url.pathname.startsWith(prefix)) {
			return xmlError(404, "NoSuchBucket");
		}
		const key = decodeURIComponent(url.pathname.slice(prefix.length));
		const uploadId = url.searchParams.get("uploadId");
		if (uploadId) {
			return this.multipart(request, url, uploadId);
		}
		switch (request.method) {
			case "POST":
				return url.searchParams.has("uploads")
					? this.initiate(key)
					: xmlError(501, "NotImplemented");
			case "DELETE":
				this.objects.delete(key);
				return new Response(null, { status: 204 });
			case "GET": {
				const object = this.objects.get(key);
				return object ? new Response(object) : xmlError(404, "NoSuchKey");
			}
			default:
				return xmlError(501, "NotImplemented");
		}
	}

	private listUploads(): Response {
		const uploads = [...this.uploads.entries()]
			.map(
				([id, upload]) =>
					`<Upload><Key>${upload.key}</Key><UploadId>${id}</UploadId><Initiated>2000-01-01T00:00:00.000Z</Initiated></Upload>`
			)
			.join("");
		return new Response(
			`<ListMultipartUploadsResult>${uploads}<IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`
		);
	}

	private initiate(key: string): Response {
		this.seq += 1;
		const id = `upload-${this.seq}`;
		this.uploads.set(id, { key, parts: new Map() });
		return new Response(
			`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`
		);
	}

	private async multipart(
		request: Request,
		url: URL,
		uploadId: string
	): Promise<Response> {
		const upload = this.uploads.get(uploadId);
		if (request.method === "DELETE") {
			this.uploads.delete(uploadId);
			return new Response(null, { status: 204 });
		}
		if (!upload) {
			return xmlError(404, "NoSuchUpload");
		}
		if (request.method === "PUT") {
			const body = new Uint8Array(await request.arrayBuffer());
			upload.parts.set(Number(url.searchParams.get("partNumber")), body);
			const etag = `"${createHash("md5").update(body).digest("hex")}"`;
			return new Response(null, { headers: { etag } });
		}
		const text = await request.text();
		const numbers = [...text.matchAll(PART_NUMBER)].map((m) => Number(m[1]));
		const chunks = numbers.map((n) => upload.parts.get(n) ?? new Uint8Array());
		this.objects.set(upload.key, concat(chunks));
		this.uploads.delete(uploadId);
		return new Response("<CompleteMultipartUploadResult/>");
	}
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
	const joined = new Uint8Array(
		chunks.reduce((sum, c) => sum + c.byteLength, 0)
	);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return joined;
}

function xmlError(status: number, code: string): Response {
	return new Response(`<Error><Code>${code}</Code></Error>`, { status });
}
