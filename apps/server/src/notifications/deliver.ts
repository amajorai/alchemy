import type { LookupAddress } from "node:dns";

import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
	computeWebhookSignature,
	DELIVERY_HEADER,
	EVENT_HEADER,
	formatSignatureHeader,
	NOTIFICATION_DELIVERY_TIMEOUT_MS,
	type NotificationKind,
	type NotificationPayload,
	SIGNATURE_HEADER,
	slackMessageFromPayload,
} from "@alchemy/shared/notifications";

import type { EmailTransport } from "../lib/email";
import {
	assertPublicUrl,
	type HostResolver,
	isPrivateAddress,
	resolveHost,
} from "../lib/public-host";
import { discordBody, notificationEmail, panelUrl } from "./render";

const USER_AGENT = "AlchemyGameCloud-Notifications/1";
const DEFAULT_RETRY_AFTER_MS = 30_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;
const HTTP_TOO_MANY_REQUESTS = 429;

/**
 * A failed delivery; `retryAfterMs` set for rate limits (not counted as a
 * channel failure). `permanent` (v6 F1): the destination is gone for good
 * (a deleted Slack webhook), so the channel is disabled at once.
 */
export class DeliveryError extends Error {
	readonly permanent: boolean;
	readonly retryAfterMs: number | null;
	constructor(
		message: string,
		retryAfterMs: number | null = null,
		options: { permanent?: boolean } = {}
	) {
		super(message);
		this.name = "DeliveryError";
		this.permanent = options.permanent === true;
		this.retryAfterMs = retryAfterMs;
	}
}

export interface DeliveryDeps {
	/**
	 * v5 e2e seam (NOTIFY_ALLOW_PRIVATE_HOSTS, refused in production):
	 * webhooks may target private / loopback hosts (a local sink).
	 */
	allowPrivateHosts?: boolean;
	/**
	 * Email transport; null in development logs the message instead, and
	 * fails the delivery elsewhere.
	 */
	email: EmailTransport | null;
	/**
	 * Test seam. Production leaves it unset and posts through a connection
	 * pinned to addresses that passed the private-address check.
	 */
	fetch?: typeof fetch;
	/** Dev fallback for email channels without a transport. */
	logEmail?: (to: string, subject: string) => void;
	/** DNS resolution for the private-address check (tests inject one). */
	resolveHost?: HostResolver;
	webUrl: string;
}

export interface DeliveryTarget {
	kind: NotificationKind;
	/** Webhook signing secret (webhook kind only). */
	secret: string | null;
	/** Decrypted destination (URL or email address). */
	target: string;
}

interface PostResult {
	/** The first bytes of the response body (only read when asked for). */
	body: string;
	retryAfter: string | null;
	status: number;
}

/** Response bytes kept for Slack's status words (`ok`, `no_service`, …). */
const RESPONSE_PEEK_BYTES = 256;

/** Raised by the pinned lookup; its message is ours and safe to show. */
class BlockedDestinationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BlockedDestinationError";
	}
}

function parseRetryAfter(header: string | null): number {
	const seconds = header ? Number(header) : Number.NaN;
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
	}
	return DEFAULT_RETRY_AFTER_MS;
}

/**
 * Only our own messages reach the channel's `lastError` / the test
 * response; transport errors (refused, reset, TLS) stay generic so the
 * endpoint cannot be used to probe ports or services.
 */
function requestFailure(error: unknown): string {
	if (error instanceof Error && error.name === "TimeoutError") {
		return `Request failed: timed out after ${NOTIFICATION_DELIVERY_TIMEOUT_MS / 1000}s`;
	}
	if (error instanceof Error && error.name === "BlockedDestinationError") {
		return error.message;
	}
	return "Request failed";
}

type LookupCallback = (
	error: Error | null,
	address: string | LookupAddress[],
	family?: number
) => void;

/**
 * DNS lookup for the actual connection: re-resolves the host and refuses
 * the connection unless every address is public, so a host that rebinds
 * between `assertPublicUrl` and the connect cannot reach an internal one.
 */
function vettedLookup(resolver: HostResolver) {
	return (
		hostname: string,
		options: { all?: boolean },
		callback: LookupCallback
	): void => {
		resolver(hostname).then(
			(addresses) => {
				if (addresses.length === 0) {
					callback(
						new BlockedDestinationError(`${hostname} does not resolve`),
						""
					);
					return;
				}
				if (addresses.some((address) => isPrivateAddress(address))) {
					callback(
						new BlockedDestinationError(
							`${hostname} resolves to a private address`
						),
						""
					);
					return;
				}
				const records = addresses.map((address) => ({
					address,
					family: isIP(address),
				}));
				if (options.all) {
					callback(null, records);
					return;
				}
				const [first] = records;
				callback(null, first?.address ?? "", first?.family);
			},
			(error: unknown) => {
				callback(
					new BlockedDestinationError(
						`${hostname} does not resolve${error instanceof Error && "code" in error ? ` (${String(error.code)})` : ""}`
					),
					""
				);
			}
		);
	};
}

function timeoutError(): Error {
	const error = new Error("timed out");
	error.name = "TimeoutError";
	return error;
}

/** POST over https with the vetted lookup; redirects are never followed. */
function pinnedPost(
	resolver: HostResolver,
	url: string,
	body: string,
	headers: Record<string, string>,
	peek: boolean
): Promise<PostResult> {
	return new Promise((resolve, reject) => {
		const request = httpsRequest(
			url,
			{
				headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
				lookup: vettedLookup(resolver),
				method: "POST",
			},
			(response) => {
				const retryAfter = response.headers["retry-after"];
				const status = response.statusCode ?? 0;
				const finish = (received: string) => {
					clearTimeout(deadline);
					resolve({
						body: received,
						retryAfter: typeof retryAfter === "string" ? retryAfter : null,
						status,
					});
				};
				if (!peek) {
					// The body is never echoed back; drain it so the socket closes.
					response.resume();
					finish("");
					return;
				}
				let text = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					if (text.length < RESPONSE_PEEK_BYTES) {
						text += chunk.slice(0, RESPONSE_PEEK_BYTES - text.length);
					}
				});
				response.on("end", () => finish(text));
				response.on("error", () => finish(text));
			}
		);
		const deadline = setTimeout(() => {
			request.destroy(timeoutError());
		}, NOTIFICATION_DELIVERY_TIMEOUT_MS);
		request.on("error", (error) => {
			clearTimeout(deadline);
			reject(error);
		});
		request.end(body);
	});
}

async function fetchPost(
	fetchImpl: typeof fetch,
	url: string,
	body: string,
	headers: Record<string, string>,
	peek: boolean
): Promise<PostResult> {
	const response = await fetchImpl(url, {
		body,
		headers,
		method: "POST",
		// Redirects could point at an internal address; never follow them.
		redirect: "manual",
		signal: AbortSignal.timeout(NOTIFICATION_DELIVERY_TIMEOUT_MS),
	});
	let text = "";
	if (peek) {
		text = (await response.text().catch(() => "")).slice(
			0,
			RESPONSE_PEEK_BYTES
		);
	} else {
		await response.body?.cancel().catch(() => undefined);
	}
	return {
		body: text,
		retryAfter: response.headers.get("retry-after"),
		status: response.status,
	};
}

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

/** How a destination's answer is judged (v6 F1: Slack is stricter). */
type ResponseCheck = (result: PostResult) => void;

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_GONE = 410;
const SLACK_NO_SERVICE = "no_service";
const WHITESPACE = /\s/;

/** Any 2xx is a delivery (Discord answers 204, webhooks vary). */
const acceptAny2xx: ResponseCheck = (result) => {
	if (result.status >= HTTP_OK_MIN && result.status <= HTTP_OK_MAX) {
		return;
	}
	throw httpFailure(result);
};

/**
 * v6 F1: a Slack incoming webhook answers 200 `ok`; anything else failed.
 * A deleted webhook (404 `no_service`) or a removed channel or app (410)
 * never recovers, so those disable the channel at once.
 */
export const acceptSlack: ResponseCheck = (result) => {
	if (result.status === HTTP_OK) {
		return;
	}
	const word = result.body.trim().split(WHITESPACE)[0] ?? "";
	if (
		result.status === HTTP_GONE ||
		(result.status === HTTP_NOT_FOUND && word === SLACK_NO_SERVICE)
	) {
		throw new DeliveryError(
			`Slack rejected the webhook for good (HTTP ${result.status}${word ? ` ${word}` : ""}); create a new one`,
			null,
			{ permanent: true }
		);
	}
	throw httpFailure(result);
};

function httpFailure(result: PostResult): DeliveryError {
	if (result.status === HTTP_TOO_MANY_REQUESTS) {
		return new DeliveryError(
			"Rate limited (429)",
			parseRetryAfter(result.retryAfter)
		);
	}
	// The response body is not echoed: it would turn the channel's error
	// into an oracle for whatever answers at the destination.
	return new DeliveryError(`HTTP ${result.status}`);
}

async function postJson(
	deps: DeliveryDeps,
	url: string,
	body: string,
	headers: Record<string, string>,
	check: ResponseCheck = acceptAny2xx
): Promise<void> {
	const peek = check !== acceptAny2xx;
	const resolver = deps.resolveHost ?? resolveHost;
	if (!deps.allowPrivateHosts) {
		try {
			await assertPublicUrl(url, resolver);
		} catch (error) {
			throw new DeliveryError(
				error instanceof Error ? error.message : "Destination is not reachable"
			);
		}
	}
	const allHeaders = {
		"Content-Type": "application/json",
		"User-Agent": USER_AGENT,
		...headers,
	};
	let result: PostResult;
	try {
		const plainFetch =
			deps.fetch ?? (deps.allowPrivateHosts ? globalThis.fetch : undefined);
		result = plainFetch
			? await fetchPost(plainFetch, url, body, allHeaders, peek)
			: await pinnedPost(resolver, url, body, allHeaders, peek);
	} catch (error) {
		throw new DeliveryError(requestFailure(error));
	}
	check(result);
}

/** Deliver one payload to one channel. Throws `DeliveryError` on failure. */
export async function deliver(
	deps: DeliveryDeps,
	channel: DeliveryTarget,
	payload: NotificationPayload
): Promise<void> {
	switch (channel.kind) {
		case "discord":
			await postJson(
				deps,
				channel.target,
				JSON.stringify(discordBody(payload, deps.webUrl)),
				{}
			);
			return;
		case "slack":
			// v6 F1: Block Kit message; only HTTP 200 counts.
			await postJson(
				deps,
				channel.target,
				JSON.stringify(
					slackMessageFromPayload(payload, {
						panelUrl: panelUrl(deps.webUrl, payload.server.id),
					})
				),
				{},
				acceptSlack
			);
			return;
		case "webhook": {
			if (!channel.secret) {
				throw new DeliveryError("The channel has no signing secret");
			}
			const body = JSON.stringify(payload);
			const timestamp = Math.floor(Date.now() / 1000);
			const signature = await computeWebhookSignature(
				channel.secret,
				timestamp,
				body
			);
			await postJson(deps, channel.target, body, {
				[DELIVERY_HEADER]: payload.id,
				[EVENT_HEADER]: payload.event,
				[SIGNATURE_HEADER]: formatSignatureHeader(timestamp, signature),
			});
			return;
		}
		case "email": {
			const message = notificationEmail(channel.target, payload, deps.webUrl);
			if (!deps.email) {
				if (deps.logEmail) {
					deps.logEmail(channel.target, message.subject);
					return;
				}
				throw new DeliveryError("Email delivery is not configured");
			}
			if (!(await deps.email.send(message))) {
				throw new DeliveryError("The email provider rejected the message");
			}
			return;
		}
		default:
			throw new DeliveryError(`${channel.kind} delivery is not available yet`);
	}
}
