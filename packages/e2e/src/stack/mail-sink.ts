import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";

import { z } from "zod";

/**
 * In-memory mail sink for the API's `E2E_MAIL_SINK_URL` seam: the API POSTs
 * every email as JSON (`{ to, subject, text, html }`); specs read them back
 * with `GET /messages?to=<address>`. `GET /ready` reports whether the whole
 * stack is up (Playwright's `webServer.url`); `GET /stack` hands workers the
 * per-run details they need (the database URL for fixtures that seed state).
 */

export const SinkMessageSchema = z.object({
	html: z.string().optional(),
	subject: z.string(),
	text: z.string().optional(),
	to: z.string(),
});
export type SinkMessage = z.infer<typeof SinkMessageSchema> & {
	receivedAt: string;
};

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MESSAGES = 5000;

function readBody(request: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new Error("mail sink body too large"));
				request.destroy();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

function json(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "Content-Type": "application/json" });
	response.end(JSON.stringify(body));
}

export interface MailSink {
	close: () => Promise<void>;
	messages: SinkMessage[];
}

export interface StackInfo {
	databaseUrl: string;
}

export function startMailSink(
	port: number,
	isReady: () => boolean,
	info: StackInfo
): Promise<MailSink> {
	const messages: SinkMessage[] = [];

	const handle = async (
		request: IncomingMessage,
		response: ServerResponse
	): Promise<void> => {
		const url = new URL(request.url ?? "/", "http://sink");
		if (request.method === "GET" && url.pathname === "/ready") {
			json(response, isReady() ? 200 : 503, { ready: isReady() });
			return;
		}
		if (request.method === "GET" && url.pathname === "/stack") {
			json(response, 200, info);
			return;
		}
		if (request.method === "GET" && url.pathname === "/messages") {
			const to = url.searchParams.get("to")?.toLowerCase();
			json(
				response,
				200,
				to ? messages.filter((m) => m.to.toLowerCase() === to) : messages
			);
			return;
		}
		if (request.method === "POST" && url.pathname === "/") {
			await receive(request, response);
			return;
		}
		json(response, 404, { error: "not found" });
	};

	const receive = async (
		request: IncomingMessage,
		response: ServerResponse
	): Promise<void> => {
		const parsed = SinkMessageSchema.safeParse(
			JSON.parse(await readBody(request))
		);
		if (!parsed.success) {
			json(response, 400, { error: parsed.error.message });
			return;
		}
		messages.push({ ...parsed.data, receivedAt: new Date().toISOString() });
		if (messages.length > MAX_MESSAGES) {
			messages.shift();
		}
		json(response, 200, { ok: true });
	};

	const server: Server = createServer((request, response) => {
		handle(request, response).catch((error: unknown) => {
			json(response, 500, { error: String(error) });
		});
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => {
			resolve({
				close: () =>
					new Promise<void>((done) => {
						server.close(() => done());
						server.closeAllConnections();
					}),
				messages,
			});
		});
	});
}
