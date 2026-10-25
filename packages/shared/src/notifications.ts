import { z } from "zod";

/**
 * Event notifications (v3 F1). Each server has up to
 * {@link MAX_NOTIFICATION_CHANNELS_PER_SERVER} channels; a channel delivers
 * the events it subscribes to through Discord, Slack, a signed webhook or
 * email. The control plane writes every notification to an outbox and
 * delivers it with retries; a channel is disabled after
 * {@link NOTIFICATION_MAX_FAILURES} consecutive failures.
 *
 *   GET    /api/servers/:id/notifications                 -> NotificationChannelsResponse [settings]
 *   POST   /api/servers/:id/notifications NotificationChannelInput -> CreateNotificationChannelResponse [settings]
 *   PATCH  /api/servers/:id/notifications/:nid UpdateNotificationChannelInput -> NotificationChannelDto [settings]
 *   DELETE /api/servers/:id/notifications/:nid            -> { ok }                    [settings]
 *   POST   /api/servers/:id/notifications/:nid/test       -> NotificationTestResponse [settings]
 *
 * Webhook deliveries are signed: `X-Alchemy-Signature: t=<unix seconds>,v1=<hex>`
 * where `<hex>` is `hex(hmac_sha256(signingSecret, "<t>.<raw body>"))`
 * (see {@link computeWebhookSignature} / {@link verifyWebhookSignature}).
 */

export const NOTIFICATION_EVENTS = [
	/** The game process exited unexpectedly (state `crashed`). */
	"server.crashed",
	/** The agent gave up restarting after repeated crashes. */
	"server.crash_loop",
	/** The server woke from hibernation (manual, schedule or a player joining). */
	"server.woke",
	/** The server hibernated (manual, idle, schedule or billing). */
	"server.hibernated",
	"backup.failed",
	"schedule.failed",
	/** Disk usage crossed a `DISK_LEVELS` threshold (agent `disk` event). */
	"disk.low",
	"billing.payment_failed",
	/**
	 * v4 F10: the server will be deleted for inactivity (trial servers after
	 * `TRIAL.inactiveDeleteDays`); sent `TRIAL.deletionWarningDays` before.
	 */
	"server.deletion_scheduled",
	/** v4 F10: the owner's free trial hours dropped below `TRIAL_LOW_HOURS_THRESHOLD` or ran out. */
	"trial.hours_low",
	/** v4 F11: memory stayed above `MEMORY_PRESSURE_PERCENT` (at most once a day). */
	"metrics.memory_high",
	/**
	 * v5 B3: a wake is waiting because Hetzner has no capacity for the
	 * server type in its location (retries after 5, 15 and 60 minutes; no
	 * running minutes are billed meanwhile).
	 */
	"server.wake_failed_capacity",
] as const;
export const NotificationEventSchema = z.enum(NOTIFICATION_EVENTS);
export type NotificationEvent = z.infer<typeof NotificationEventSchema>;

export const NotificationSeveritySchema = z.enum([
	"info",
	"warning",
	"critical",
]);
export type NotificationSeverity = z.infer<typeof NotificationSeveritySchema>;

/** UI copy and default severity per event (`disk.low` at 98% is `critical`). */
export const NOTIFICATION_EVENT_INFO: Record<
	NotificationEvent,
	{ description: string; label: string; severity: NotificationSeverity }
> = {
	"backup.failed": {
		description: "A manual or scheduled backup could not be created.",
		label: "Backup failed",
		severity: "warning",
	},
	"billing.payment_failed": {
		description: "A payment for this server failed.",
		label: "Payment failed",
		severity: "critical",
	},
	"disk.low": {
		description: "Disk usage reached 85%, 95% or 98%.",
		label: "Disk almost full",
		severity: "warning",
	},
	"metrics.memory_high": {
		description:
			"Memory use stayed above 90% for hours; a bigger plan may help.",
		label: "Memory pressure",
		severity: "warning",
	},
	"schedule.failed": {
		description: "A scheduled task failed or was disabled.",
		label: "Schedule failed",
		severity: "warning",
	},
	"server.crash_loop": {
		description: "The server keeps crashing and was not restarted again.",
		label: "Crash loop",
		severity: "critical",
	},
	"server.crashed": {
		description: "The game stopped unexpectedly and is being restarted.",
		label: "Server crashed",
		severity: "critical",
	},
	"server.deletion_scheduled": {
		description:
			"The server will be deleted soon because it has not been used.",
		label: "Deletion scheduled",
		severity: "critical",
	},
	"server.hibernated": {
		description: "The server went to sleep.",
		label: "Hibernated",
		severity: "info",
	},
	"server.wake_failed_capacity": {
		description:
			"The server could not wake because the data center is out of capacity; retrying.",
		label: "Wake delayed (capacity)",
		severity: "critical",
	},
	"server.woke": {
		description: "The server woke up.",
		label: "Woke up",
		severity: "info",
	},
	"trial.hours_low": {
		description: "Your free trial hours are running out or used up.",
		label: "Free hours low",
		severity: "warning",
	},
};

/** Discord embed colours (24-bit RGB) per severity. */
export const NOTIFICATION_SEVERITY_COLORS: Record<
	NotificationSeverity,
	number
> = {
	critical: 0xef_44_44,
	info: 0x3b_82_f6,
	warning: 0xf5_9e_0b,
};

export const NOTIFICATION_KINDS = [
	"discord",
	"slack",
	"webhook",
	"email",
] as const;
export const NotificationKindSchema = z.enum(NOTIFICATION_KINDS);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

/**
 * Kinds the control plane delivers. New channels must use one of these.
 * v6 (F1/V4-D5): `slack` ships, delivered to a Slack incoming webhook as
 * `{ text, blocks }` built by {@link slackMessageFromPayload}.
 */
export const DELIVERABLE_NOTIFICATION_KINDS = [
	"discord",
	"slack",
	"webhook",
	"email",
] as const satisfies readonly NotificationKind[];
export type DeliverableNotificationKind =
	(typeof DELIVERABLE_NOTIFICATION_KINDS)[number];

export const MAX_NOTIFICATION_CHANNELS_PER_SERVER = 10;
/** Consecutive failed deliveries after which a channel is disabled (and the owner emailed). */
export const NOTIFICATION_MAX_FAILURES = 10;
/** Per-attempt HTTP timeout for Discord / Slack / webhook deliveries. */
export const NOTIFICATION_DELIVERY_TIMEOUT_MS = 10_000;
/** Max length of a channel target (URL or email address). */
export const NOTIFICATION_TARGET_MAX_CHARS = 2048;

const DISCORD_WEBHOOK_URL =
	/^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{1,25}\/[\w-]{1,128}$/;
const SLACK_WEBHOOK_URL =
	/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]{1,256}$/;
const EMAIL_ADDRESS = z.email();

function isHttpsUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "https:" && url.hostname.length > 0;
	} catch {
		return false;
	}
}

/**
 * Whether `target` is valid for `kind`: a Discord webhook URL, a Slack
 * incoming-webhook URL, any https URL (webhook) or an email address.
 */
export function isValidNotificationTarget(
	kind: NotificationKind,
	target: string
): boolean {
	if (target.length === 0 || target.length > NOTIFICATION_TARGET_MAX_CHARS) {
		return false;
	}
	switch (kind) {
		case "discord":
			return DISCORD_WEBHOOK_URL.test(target);
		case "slack":
			return SLACK_WEBHOOK_URL.test(target);
		case "webhook":
			return isHttpsUrl(target);
		case "email":
			return EMAIL_ADDRESS.safeParse(target).success;
		default:
			return false;
	}
}

const MASK = "••••";

/**
 * Display form of a stored target (DTOs never carry the secret part):
 * webhook URLs keep only the origin, emails keep the first character of
 * the local part and the domain.
 */
export function maskNotificationTarget(
	kind: NotificationKind,
	target: string
): string {
	if (kind === "email") {
		const at = target.lastIndexOf("@");
		return at > 0 ? `${target[0]}${MASK}${target.slice(at)}` : MASK;
	}
	try {
		return `${new URL(target).origin}/${MASK}`;
	} catch {
		return MASK;
	}
}

const EventsSchema = z
	.array(NotificationEventSchema)
	.min(1)
	.max(NOTIFICATION_EVENTS.length * 2)
	.transform((events) => [...new Set(events)]);

const ChannelNameSchema = z.string().trim().min(1).max(64);

/** POST /api/servers/:id/notifications. */
export const NotificationChannelInputSchema = z
	.object({
		enabled: z.boolean().default(true),
		events: EventsSchema,
		kind: z.enum(DELIVERABLE_NOTIFICATION_KINDS),
		/** Optional label shown in the list ("#alerts", "Ops pager"). */
		name: ChannelNameSchema.optional(),
		target: z.string().trim().max(NOTIFICATION_TARGET_MAX_CHARS),
	})
	.superRefine((input, ctx) => {
		if (!isValidNotificationTarget(input.kind, input.target)) {
			ctx.addIssue({
				code: "custom",
				message: `Not a valid ${input.kind} target`,
				path: ["target"],
			});
		}
	});
export type NotificationChannelInput = z.input<
	typeof NotificationChannelInputSchema
>;

/**
 * PATCH /api/servers/:id/notifications/:nid. A new `target` is validated
 * by the server against the stored channel's kind with
 * {@link isValidNotificationTarget}. Re-enabling resets `failCount`.
 */
export const UpdateNotificationChannelInputSchema = z.object({
	enabled: z.boolean().optional(),
	events: EventsSchema.optional(),
	name: ChannelNameSchema.nullable().optional(),
	target: z
		.string()
		.trim()
		.min(1)
		.max(NOTIFICATION_TARGET_MAX_CHARS)
		.optional(),
});
export type UpdateNotificationChannelInput = z.input<
	typeof UpdateNotificationChannelInputSchema
>;

// ---------------------------------------------------------------------------
// Webhook payload + signature
// ---------------------------------------------------------------------------

export const SIGNATURE_HEADER = "X-Alchemy-Signature";
/** Event name of a webhook delivery (also in the body). */
export const EVENT_HEADER = "X-Alchemy-Event";
/** Outbox id of a webhook delivery; identical across retries (idempotency key). */
export const DELIVERY_HEADER = "X-Alchemy-Delivery";
export const SIGNATURE_SCHEME = "v1";
/** Receivers should reject signatures whose timestamp is further off than this. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;
/** Prefix of generated webhook signing secrets (shown once on create). */
export const WEBHOOK_SECRET_PREFIX = "whsec_";

/** Body of a webhook delivery (Discord / Slack / email render the same fields). */
export const NotificationPayloadSchema = z.object({
	/** Event-specific details (e.g. `{ usedPct, level }` for `disk.low`). */
	data: z.record(z.string(), z.unknown()),
	event: NotificationEventSchema,
	/** Delivery id (= `X-Alchemy-Delivery`). */
	id: z.string(),
	message: z.string(),
	/** ISO time the event happened. */
	occurredAt: z.string(),
	server: z.object({ id: z.string(), name: z.string() }),
	severity: NotificationSeveritySchema,
	/** True for `POST …/:nid/test` deliveries. */
	test: z.boolean(),
	title: z.string(),
	version: z.literal(1),
});
export type NotificationPayload = z.infer<typeof NotificationPayloadSchema>;

/** The string that is signed: `"<timestamp>.<raw body>"`. */
export function signaturePayload(timestamp: number, body: string): string {
	return `${timestamp}.${body}`;
}

/** `t=<timestamp>,v1=<hex>`. */
export function formatSignatureHeader(
	timestamp: number,
	signatureHex: string
): string {
	return `t=${timestamp},${SIGNATURE_SCHEME}=${signatureHex}`;
}

const HEX_SIGNATURE = /^[a-f0-9]{64}$/;
const UNIX_SECONDS = /^\d{1,12}$/;

/**
 * Parse an `X-Alchemy-Signature` header. Several `v1=` entries are allowed
 * (secret rotation); unknown schemes are ignored. Null when malformed.
 */
export function parseSignatureHeader(
	header: string
): { signatures: string[]; timestamp: number } | null {
	let timestamp: number | null = null;
	const signatures: string[] = [];
	for (const part of header.split(",")) {
		const separator = part.indexOf("=");
		if (separator <= 0) {
			return null;
		}
		const key = part.slice(0, separator).trim();
		const value = part.slice(separator + 1).trim();
		if (key === "t") {
			if (!UNIX_SECONDS.test(value)) {
				return null;
			}
			timestamp = Number(value);
		} else if (key === SIGNATURE_SCHEME && HEX_SIGNATURE.test(value)) {
			signatures.push(value);
		}
	}
	return timestamp !== null && signatures.length > 0
		? { signatures, timestamp }
		: null;
}

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
	return Array.from(new Uint8Array(buffer), (byte) =>
		byte.toString(16).padStart(2, "0")
	).join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i += 1) {
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ hash: "SHA-256", name: "HMAC" },
		false,
		[usage]
	);
}

/** `hex(hmac_sha256(secret, "<timestamp>.<body>"))` via Web Crypto (Bun, Node, browsers). */
export async function computeWebhookSignature(
	secret: string,
	timestamp: number,
	body: string
): Promise<string> {
	const mac = await crypto.subtle.sign(
		"HMAC",
		await hmacKey(secret, "sign"),
		encoder.encode(signaturePayload(timestamp, body))
	);
	return toHex(mac);
}

/**
 * Verify a webhook delivery: the header parses, its timestamp is within
 * `toleranceSeconds` of `nowSeconds`, and one `v1` signature matches
 * (compared in constant time by `crypto.subtle.verify`).
 */
export async function verifyWebhookSignature(input: {
	body: string;
	header: string;
	nowSeconds?: number;
	secret: string;
	toleranceSeconds?: number;
}): Promise<boolean> {
	const parsed = parseSignatureHeader(input.header);
	if (!parsed) {
		return false;
	}
	const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
	const tolerance = input.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS;
	if (Math.abs(now - parsed.timestamp) > tolerance) {
		return false;
	}
	const key = await hmacKey(input.secret, "verify");
	const data = encoder.encode(signaturePayload(parsed.timestamp, input.body));
	const results = await Promise.all(
		parsed.signatures.map((signature) =>
			crypto.subtle.verify("HMAC", key, fromHex(signature), data)
		)
	);
	return results.includes(true);
}

// ---------------------------------------------------------------------------
// Slack (v6 F1/V4-D5)
// ---------------------------------------------------------------------------

/** Slack shows at most 3000 characters in a section text block. */
export const SLACK_SECTION_MAX_CHARS = 3000;

const SLACK_SEVERITY_EMOJI: Record<NotificationSeverity, string> = {
	critical: ":red_circle:",
	info: ":large_blue_circle:",
	warning: ":large_orange_circle:",
};

/** Escape the three characters Slack mrkdwn treats as control characters. */
export function escapeSlackText(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Body POSTed to a Slack incoming webhook (`Content-Type: application/json`). */
export interface SlackMessage {
	blocks: Record<string, unknown>[];
	/** Fallback for notifications and clients without Block Kit. */
	text: string;
}

/**
 * Render a delivery for a Slack incoming webhook: a header line with the
 * severity, the message, and a context line with the server name, the
 * event and (when given) a link to the panel. All user-controlled text
 * (server name, message) is escaped so it cannot inject `<!channel>` or
 * links. A Slack answer other than HTTP 200 `ok` counts as a failed
 * delivery (same retry and auto-disable rules as the other kinds).
 */
export function slackMessageFromPayload(
	payload: NotificationPayload,
	options: { panelUrl?: string } = {}
): SlackMessage {
	const title = escapeSlackText(payload.title);
	const server = escapeSlackText(payload.server.name);
	const message = clip(
		escapeSlackText(payload.message),
		SLACK_SECTION_MAX_CHARS
	);
	const prefix = payload.test ? "[test] " : "";
	const emoji = SLACK_SEVERITY_EMOJI[payload.severity];
	const context = [`*${server}*`, `\`${payload.event}\``];
	if (options.panelUrl) {
		context.push(`<${options.panelUrl}|Open panel>`);
	}
	return {
		blocks: [
			{
				text: { text: `${emoji} *${prefix}${title}*`, type: "mrkdwn" },
				type: "section",
			},
			{ text: { text: message, type: "mrkdwn" }, type: "section" },
			{
				elements: [{ text: context.join(" · "), type: "mrkdwn" }],
				type: "context",
			},
		],
		text: `${prefix}${title} (${server}): ${message}`,
	};
}
