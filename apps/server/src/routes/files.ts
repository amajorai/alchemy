import { FILE_CHUNK_BYTES } from "@alchemy/shared/protocol";
import { Hono } from "hono";
import { z } from "zod";

import {
	ApiHttpError,
	badRequest,
	rpcErrorToHttp,
	tooManyRequests,
} from "../lib/errors";
import { extendRequestTimeout } from "../lib/request-timeout";
import { readJson, readQuery } from "../lib/validate";
import { logActivity } from "../services/activity";
import { loadOwnedServer } from "../services/ownership";
import { requireUser } from "../services/session";
import { RpcError, rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";
import {
	joinUploadPath,
	sanitizeUploadName,
	UploadPathError,
} from "./upload-paths";

export const MAX_UPLOAD_BYTES = 2 * 1024 ** 3;
/** Multipart framing overhead allowance on top of the file bytes. */
const MULTIPART_OVERHEAD = 1024 * 1024;

const COPY_DELETE_TIMEOUT_MS = 5 * 60_000;
const MODE_PATTERN = /^[0-7]{3,4}$/;
const HTTP_URL = /^https?:\/\//i;
const NON_PRINTABLE_OR_QUOTE = /[^\x20-\x7e]|["\\]/g;

const PathSchema = z.string().max(4096);
const pathQuery = z.object({ path: PathSchema.default("") });
const requiredPathQuery = z.object({ path: PathSchema.min(1) });

function contentDisposition(filename: string): string {
	const fallback = filename.replace(NON_PRINTABLE_OR_QUOTE, "_");
	return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function createFileRoutes(deps: AppDeps) {
	const { hub } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	const owned = async (c: {
		req: { param: (name: "id") => string };
		var: { user: { id: string } };
	}) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		return { server, serverId: server._id.toString() };
	};
	const limitWrites = (userId: string, cost = 1) => {
		const wait = deps.limits.files.take(userId, cost);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
	};
	const activity = (
		serverId: string,
		userId: string,
		type: string,
		message: string,
		metadata?: Record<string, unknown>
	) => logActivity({ message, metadata, serverId, type, userId });

	app.get("/:id/files", async (c) => {
		const { serverId } = await owned(c);
		const { path } = readQuery(c, pathQuery);
		return c.json(await hub.call(serverId, "fs.list", { path }));
	});

	app.get("/:id/files/content", async (c) => {
		const { serverId } = await owned(c);
		const { path } = readQuery(c, requiredPathQuery);
		return c.json(await hub.call(serverId, "fs.readText", { path }));
	});

	app.put("/:id/files/content", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({
				content: z.string().max(5 * 1024 * 1024),
				path: PathSchema.min(1),
			})
		);
		limitWrites(c.var.user.id);
		await hub.call(serverId, "fs.writeText", body);
		await activity(
			serverId,
			c.var.user.id,
			"files.write",
			`Edited ${body.path}`,
			{ path: body.path, size: body.content.length }
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/mkdir", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(c, z.object({ path: PathSchema.min(1) }));
		limitWrites(c.var.user.id);
		await hub.call(serverId, "fs.mkdir", body);
		await activity(
			serverId,
			c.var.user.id,
			"files.mkdir",
			`Created folder ${body.path}`,
			body
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/rename", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({ from: PathSchema.min(1), to: PathSchema.min(1) })
		);
		limitWrites(c.var.user.id);
		await hub.call(serverId, "fs.rename", body);
		await activity(
			serverId,
			c.var.user.id,
			"files.rename",
			`Renamed ${body.from} to ${body.to}`,
			body
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/copy", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({ from: PathSchema.min(1), to: PathSchema.min(1) })
		);
		limitWrites(c.var.user.id);
		extendRequestTimeout(c, COPY_DELETE_TIMEOUT_MS);
		await hub.call(serverId, "fs.copy", body, {
			timeoutMs: COPY_DELETE_TIMEOUT_MS,
		});
		await activity(
			serverId,
			c.var.user.id,
			"files.copy",
			`Copied ${body.from} to ${body.to}`,
			body
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/delete", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({ paths: z.array(PathSchema.min(1)).min(1).max(1000) })
		);
		limitWrites(c.var.user.id);
		extendRequestTimeout(c, COPY_DELETE_TIMEOUT_MS);
		await hub.call(serverId, "fs.delete", body, {
			timeoutMs: COPY_DELETE_TIMEOUT_MS,
		});
		await activity(
			serverId,
			c.var.user.id,
			"files.delete",
			body.paths.length === 1
				? `Deleted ${body.paths[0]}`
				: `Deleted ${body.paths.length} items`,
			{ paths: body.paths.slice(0, 50) }
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/chmod", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({
				mode: z.string().regex(MODE_PATTERN),
				path: PathSchema.min(1),
			})
		);
		limitWrites(c.var.user.id);
		await hub.call(serverId, "fs.chmod", body);
		await activity(
			serverId,
			c.var.user.id,
			"files.chmod",
			`Changed mode of ${body.path} to ${body.mode}`,
			body
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/compress", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({
				destination: PathSchema.min(1),
				paths: z.array(PathSchema.min(1)).min(1).max(1000),
			})
		);
		limitWrites(c.var.user.id);
		extendRequestTimeout(c, rpcTimeoutFor("fs.compress"));
		await hub.call(serverId, "fs.compress", body);
		await activity(
			serverId,
			c.var.user.id,
			"files.compress",
			`Compressed ${body.paths.length} item(s) into ${body.destination}`,
			{
				destination: body.destination,
			}
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/extract", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({ destination: PathSchema, path: PathSchema.min(1) })
		);
		limitWrites(c.var.user.id);
		extendRequestTimeout(c, rpcTimeoutFor("fs.extract"));
		await hub.call(serverId, "fs.extract", body);
		await activity(
			serverId,
			c.var.user.id,
			"files.extract",
			`Extracted ${body.path} into ${body.destination || "/"}`,
			body
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/pull", async (c) => {
		const { serverId } = await owned(c);
		const body = await readJson(
			c,
			z.object({
				path: PathSchema.min(1),
				url: z
					.string()
					.url()
					.refine((u) => HTTP_URL.test(u), "Only http(s) URLs are allowed"),
			})
		);
		limitWrites(c.var.user.id);
		extendRequestTimeout(c, rpcTimeoutFor("fs.pull"));
		await hub.call(serverId, "fs.pull", body);
		await activity(
			serverId,
			c.var.user.id,
			"files.pull",
			`Downloaded ${body.url} to ${body.path}`,
			body
		);
		return c.json({ ok: true });
	});

	app.post("/:id/files/upload", async (c) => {
		const { serverId } = await owned(c);
		const userId = c.var.user.id;
		const { path: dir } = readQuery(c, pathQuery);
		const declared = Number(c.req.header("content-length") ?? "0");
		if (declared > MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD) {
			throw new ApiHttpError(
				413,
				"too_large",
				"Uploads are limited to 2 GiB per request"
			);
		}
		if (
			!(c.req.header("content-type") ?? "")
				.toLowerCase()
				.startsWith("multipart/form-data")
		) {
			throw badRequest('Expected multipart/form-data with a "files" field');
		}
		limitWrites(userId, 2);
		if (!hub.isConnected(serverId)) {
			throw rpcErrorToHttp(
				new RpcError("agent_offline", "Agent is not connected")
			);
		}
		const { files, total } = await collectUploads(c.req.raw, dir);
		const uploaded: string[] = [];
		for (const { file, target } of files) {
			await uploadFile(deps, serverId, target, file);
			uploaded.push(target);
		}
		await activity(
			serverId,
			userId,
			"files.upload",
			uploaded.length === 1
				? `Uploaded ${uploaded[0]}`
				: `Uploaded ${uploaded.length} files to ${dir || "/"}`,
			{ bytes: total, files: uploaded.slice(0, 50) }
		);
		return c.json({ ok: true, uploaded });
	});

	app.get("/:id/files/download", async (c) => {
		const { serverId } = await owned(c);
		const { path } = readQuery(c, requiredPathQuery);
		const stat = await hub.call(serverId, "fs.stat", { path });
		if (stat.type !== "file") {
			throw badRequest(
				"Only regular files can be downloaded (compress folders first)"
			);
		}
		const { size } = stat;
		let offset = 0;
		const stream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					if (offset >= size) {
						controller.close();
						return;
					}
					const chunk = await hub.call(serverId, "fs.readChunk", {
						length: Math.min(FILE_CHUNK_BYTES, size - offset),
						offset,
						path,
					});
					const bytes = Buffer.from(chunk.data, "base64");
					offset += bytes.byteLength;
					if (bytes.byteLength > 0) {
						controller.enqueue(new Uint8Array(bytes));
					}
					if (chunk.eof || bytes.byteLength === 0) {
						controller.close();
					}
				} catch (error) {
					controller.error(error);
				}
			},
		});
		return new Response(stream, {
			headers: {
				"Cache-Control": "no-store",
				"Content-Disposition": contentDisposition(stat.name),
				// Bun answers streamed bodies with chunked encoding and drops Content-Length;
				// X-File-Size carries the size for download progress.
				"Content-Length": String(size),
				"Content-Type": "application/octet-stream",
				"X-Content-Type-Options": "nosniff",
				"X-File-Size": String(size),
			},
		});
	});

	return app;
}

/** Parse the multipart body into sanitized upload targets. */
async function collectUploads(request: Request, dir: string) {
	let form: Awaited<ReturnType<Request["formData"]>>;
	try {
		form = await request.formData();
	} catch {
		throw badRequest("Malformed multipart body");
	}
	const files: { file: File; target: string }[] = [];
	let total = 0;
	for (const [, value] of form.entries()) {
		if (typeof value === "string") {
			continue;
		}
		files.push({ file: value, target: safeTarget(dir, value.name) });
		total += value.size;
	}
	if (files.length === 0) {
		throw badRequest('No files in the "files" field');
	}
	if (total > MAX_UPLOAD_BYTES) {
		throw new ApiHttpError(
			413,
			"too_large",
			"Uploads are limited to 2 GiB per request"
		);
	}
	return { files, total };
}

function safeTarget(dir: string, name: string): string {
	try {
		return joinUploadPath(dir, sanitizeUploadName(name));
	} catch (error) {
		if (error instanceof UploadPathError) {
			throw badRequest(error.message);
		}
		throw error;
	}
}

/** Stream one file to the agent in FILE_CHUNK_BYTES base64 chunks. */
async function uploadFile(
	deps: AppDeps,
	serverId: string,
	path: string,
	file: File
): Promise<void> {
	const { hub } = deps;
	const { uploadId } = await hub.call(serverId, "fs.uploadBegin", {
		path,
		size: file.size,
	});
	try {
		const reader = file.stream().getReader();
		let offset = 0;
		let pending = new Uint8Array(0);
		const send = async (bytes: Uint8Array) => {
			await hub.call(serverId, "fs.uploadChunk", {
				data: Buffer.from(
					bytes.buffer,
					bytes.byteOffset,
					bytes.byteLength
				).toString("base64"),
				offset,
				uploadId,
			});
			offset += bytes.byteLength;
		};
		for (;;) {
			const { done, value } = await reader.read();
			if (value && value.byteLength > 0) {
				const merged = new Uint8Array(pending.byteLength + value.byteLength);
				merged.set(pending, 0);
				merged.set(value, pending.byteLength);
				pending = merged;
				while (pending.byteLength >= FILE_CHUNK_BYTES) {
					await send(pending.subarray(0, FILE_CHUNK_BYTES));
					pending = pending.slice(FILE_CHUNK_BYTES);
				}
			}
			if (done) {
				break;
			}
		}
		if (pending.byteLength > 0) {
			await send(pending);
		}
		await hub.call(serverId, "fs.uploadEnd", { uploadId });
	} catch (error) {
		await hub
			.call(serverId, "fs.uploadAbort", { uploadId })
			.catch(() => undefined);
		throw error;
	}
}
