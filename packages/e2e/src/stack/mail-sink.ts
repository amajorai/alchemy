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
 * with `GET /messages?to=<address>`. `GET /` is a small HTML inbox for people
 * (the dev stack's "mail client": verification and invite links are
 * clickable). `GET /ready` reports whether the whole stack is up
 * (Playwright's `webServer.url`); `GET /hooks` lists webhook deliveries;
 * `GET /stack` hands workers the per-run details they need (the database URL
 * for fixtures and the dev seed).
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
const LINK = /https?:\/\/[^\s"<>]+/g;
const HTML_ESCAPES: Record<string, string> = {
	"'": "&#39;",
	'"': "&quot;",
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
};
const HTML_SPECIAL = /["&'<>]/g;

/** Escape text for HTML element content and quoted attribute values. */
export function escapeHtml(text: string): string {
	return text.replace(HTML_SPECIAL, (char) => HTML_ESCAPES[char] ?? char);
}

/** Plain-text body as escaped HTML with its http(s) links made clickable. */
function linkify(text: string): string {
	let out = "";
	let last = 0;
	for (const match of text.matchAll(LINK)) {
		const index = match.index ?? 0;
		out += escapeHtml(text.slice(last, index));
		const url = escapeHtml(match[0]);
		out += `<a href="${url}" rel="noopener noreferrer">${url}</a>`;
		last = index + match[0].length;
	}
	return out + escapeHtml(text.slice(last));
}

const INBOX_STYLE = [
	":root{color-scheme:dark}",
	"body{margin:0;background:#000;color:#ededed;font:14px/1.5 ui-sans-serif,system-ui,sans-serif}",
	"main{max-width:56rem;margin:0 auto;padding:1.5rem 1rem}",
	"h1{font-size:1.25rem;margin:0 0 .25rem}",
	"p.meta,p.empty{color:#a1a1a1;margin:0 0 1rem}",
	"article{border:1px solid #333;border-radius:8px;padding:1rem;margin:0 0 1rem}",
	"h2{font-size:1rem;margin:0 0 .25rem}",
	"pre{white-space:pre-wrap;word-break:break-word;margin:.75rem 0 0;font:13px/1.5 ui-monospace,monospace}",
	"a{color:#fff}",
	"form{display:flex;gap:.5rem;margin:0 0 1rem}",
	"input{flex:1;background:#0a0a0a;color:#ededed;border:1px solid #333;border-radius:6px;padding:.4rem .6rem}",
	"button{background:#ededed;color:#000;border:0;border-radius:6px;padding:.4rem .8rem;font-weight:600}",
].join("");

/**
 * The HTML inbox (`GET /`, optional `?to=`): newest first, every value
 * escaped; the HTML part of an email is never rendered (only its text).
 */
export function inboxHtml(
	messages: readonly SinkMessage[],
	to?: string | null
): string {
	const filter = to?.trim().toLowerCase() || null;
	const shown = (
		filter
			? messages.filter((message) => message.to.toLowerCase() === filter)
			: messages
	)
		.slice()
		.reverse();
	const items = shown.map(
		(message) =>
			`<article><h2>${escapeHtml(message.subject)}</h2><p class="meta">To ${escapeHtml(message.to)} · <time datetime="${escapeHtml(message.receivedAt)}">${escapeHtml(message.receivedAt)}</time></p><pre>${linkify(message.text ?? "(no text part)")}</pre></article>`
	);
	return [
		"<!doctype html>",
		'<html lang="en"><head><meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		"<title>Dev inbox</title>",
		`<style>${INBOX_STYLE}</style></head><body><main>`,
		"<h1>Dev inbox</h1>",
		`<p class="meta">${shown.length} of ${messages.length} emails the API sent (newest first). Reload to refresh.</p>`,
		'<form method="get" action="/"><label for="to" class="meta">Recipient</label>',
		`<input id="to" name="to" type="email" value="${escapeHtml(filter ?? "")}" placeholder="all recipients">`,
		'<button type="submit">Filter</button></form>',
		items.length > 0 ? items.join("") : '<p class="empty">No emails yet.</p>',
		"</main></body></html>",
	].join("");
}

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

export interface SinkOptions {
	/** Webhook deliveries of the stack's HTTPS receiver (`GET /hooks`). */
	hooks: () => unknown[];
	info: StackInfo;
	isReady: () => boolean;
}

export function startMailSink(
	port: number,
	{ hooks, info, isReady }: SinkOptions
): Promise<MailSink> {
	const messages: SinkMessage[] = [];

	/** GET routes: path -> [status, body]. */
	const reads: Record<string, (url: URL) => [number, unknown]> = {
		"/hooks": () => [200, hooks()],
		"/messages": (url) => {
			const to = url.searchParams.get("to")?.toLowerCase();
			return [
				200,
				to ? messages.filter((m) => m.to.toLowerCase() === to) : messages,
			];
		},
		"/ready": () => [isReady() ? 200 : 503, { ready: isReady() }],
		"/stack": () => [200, info],
	};

	const handle = async (
		request: IncomingMessage,
		response: ServerResponse
	): Promise<void> => {
		const url = new URL(request.url ?? "/", "http://sink");
		if (request.method === "GET" && url.pathname === "/") {
			response.writeHead(200, {
				"Cache-Control": "no-store",
				"Content-Security-Policy":
					"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
				"Content-Type": "text/html; charset=utf-8",
			});
			response.end(inboxHtml(messages, url.searchParams.get("to")));
			return;
		}
		const read = request.method === "GET" ? reads[url.pathname] : undefined;
		if (read) {
			const [status, body] = read(url);
			json(response, status, body);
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
