import { toObjectId } from "@alchemy/db/ids";
import { GameServer } from "@alchemy/db/models/game-server.model";
import {
	NotificationChannel,
	type NotificationChannelFields,
} from "@alchemy/db/models/notification-channel.model";
import { NotificationOutbox } from "@alchemy/db/models/notification-outbox.model";
import { crashCauseSuffix } from "@alchemy/shared/crashes";
import {
	maskNotificationTarget,
	NOTIFICATION_EVENT_INFO,
	NOTIFICATION_MAX_FAILURES,
	type NotificationEvent,
	type NotificationSeverity,
} from "@alchemy/shared/notifications";
import { DISK_FULL_PERCENT } from "@alchemy/shared/protocol";
import type { Types } from "mongoose";

import type { EmailTransport } from "../lib/email";
import { createLogger, errorMessage } from "../lib/logger";
import { assertPublicUrl, type HostResolver } from "../lib/public-host";
import { type PlatformSecret, SecretBox } from "../lib/secret-box";
import { countFailedNotification } from "../observability/counters";
import { type ActivityInput, onActivity } from "../services/activity";
import { findUser } from "../services/users";
import { DeliveryError, type DeliveryTarget, deliver } from "./deliver";
import { buildPayload, channelDisabledEmail } from "./render";

const log = createLogger("notifications");

/** Delivery loop interval (an emit also kicks it immediately). */
export const NOTIFIER_INTERVAL_MS = 5000;
/** Attempts per outbox entry before it is given up. */
export const NOTIFICATION_MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const DELIVERY_LEASE_MS = 2 * 60_000;
const MAX_DELIVERIES_PER_TICK = 50;
/** Deliveries in flight at once (at most one per channel). */
const DELIVERY_CONCURRENCY = 4;
/**
 * A channel whose attempt failed or took at least this long gets no more
 * attempts in the same pass, so one slow destination cannot hold up the
 * other tenants' notifications.
 */
const SLOW_DELIVERY_MS = 2000;
/** Floor for rate-limit retries (`Retry-After: 0` would retry every pass). */
const MIN_RATE_LIMIT_DELAY_MS = BACKOFF_BASE_MS;
/** `server.crash_loop`: this many crashes within the window (the agent then gives up). */
export const CRASH_LOOP_CRASHES = 4;
export const CRASH_LOOP_WINDOW_MS = 10 * 60_000;
const ERROR_MAX_CHARS = 500;

/** Outbox retry delay after `attempts` failed attempts. */
export function notificationBackoffMs(attempts: number): number {
	return Math.min(
		BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
		BACKOFF_MAX_MS
	);
}

/** Job reasons that are internal re-applies, not a real wake / hibernation. */
const SILENT_JOB_REASONS = new Set([
	"auto_wake_changed",
	"plan_change",
	"waker_replaced",
]);

export interface ActivityNotification {
	data: Record<string, unknown>;
	event: NotificationEvent;
	message: string;
	severity?: NotificationSeverity;
}

type ActivityEntry = ActivityInput & { createdAt: Date };

function metadataOf(entry: ActivityEntry): Record<string, unknown> {
	return entry.metadata ?? {};
}

type ActivityMapper = (
	entry: ActivityEntry,
	metadata: Record<string, unknown>
) => ActivityNotification | null;

function jobNotification(
	event: "server.woke" | "server.hibernated",
	message: string
): ActivityMapper {
	return (_entry, metadata) => {
		const reason = typeof metadata.reason === "string" ? metadata.reason : "";
		return SILENT_JOB_REASONS.has(reason) ? null : { data: {}, event, message };
	};
}

function diskNotification(
	entry: ActivityEntry,
	metadata: Record<string, unknown>
): ActivityNotification | null {
	const level = typeof metadata.level === "number" ? metadata.level : null;
	const previousLevel =
		typeof metadata.previousLevel === "number" ? metadata.previousLevel : null;
	if (level !== null && previousLevel !== null && level < previousLevel) {
		// Usage is easing (e.g. 98% -> 95%); only rising levels alert.
		return null;
	}
	return {
		data: { level, usedPct: metadata.usedPct ?? null },
		event: "disk.low",
		message: entry.message,
		severity:
			level !== null && level >= DISK_FULL_PERCENT ? "critical" : "warning",
	};
}

/**
 * v7 P1: the crash incident behind a `power.crashed` entry: payload data
 * (`incidentId`, `signatures`) and the " (likely cause: …)" suffix.
 */
export function crashDetails(metadata: Record<string, unknown>): {
	data: Record<string, unknown>;
	suffix: string;
} {
	const signatures = Array.isArray(metadata.signatures)
		? metadata.signatures.filter((id): id is string => typeof id === "string")
		: [];
	const incidentId =
		typeof metadata.incidentId === "string" ? metadata.incidentId : null;
	return {
		data: incidentId ? { incidentId, signatures } : {},
		suffix: crashCauseSuffix(signatures),
	};
}

/** Activity type -> notification (v3 F1). */
const ACTIVITY_NOTIFICATIONS: Record<string, ActivityMapper> = {
	"backup.failed": (entry, metadata) => ({
		data: {
			backupId: metadata.backupId ?? null,
			// v4 F2: the offsite copy failed (the local backup may be fine).
			...(metadata.offsite === true ? { offsite: true } : {}),
		},
		event: "backup.failed",
		message: entry.message,
	}),
	"billing.suspended": (entry, metadata) =>
		metadata.paymentFailed === true
			? {
					data: {},
					event: "billing.payment_failed",
					message: `${entry.message}. Update the payment method to bring the server back.`,
				}
			: null,
	"metrics.memory_high": (entry, metadata) => ({
		data: {
			minutesAbove: metadata.minutesAbove ?? null,
			suggestedPlanId: metadata.suggestedPlanId ?? null,
		},
		event: "metrics.memory_high",
		message: entry.message,
	}),
	"power.crashed": (entry, metadata) => {
		const crash = crashDetails(metadata);
		return {
			data: crash.data,
			event: "server.crashed",
			message: `${entry.message}${crash.suffix}`,
		};
	},
	"provision.hibernate.succeeded": jobNotification(
		"server.hibernated",
		"The server is hibernating (scaled to zero)."
	),
	"provision.wake.succeeded": jobNotification(
		"server.woke",
		"The server woke up and is starting."
	),
	"schedule.disabled": (entry, metadata) => ({
		data: {
			reason: metadata.reason ?? null,
			scheduleId: metadata.scheduleId ?? null,
		},
		event: "schedule.failed",
		message: entry.message,
	}),
	"schedule.run": (entry, metadata) =>
		metadata.status === "failed"
			? {
					data: { scheduleId: metadata.scheduleId ?? null },
					event: "schedule.failed",
					message: entry.message,
				}
			: null,
	"schedules.disabled_on_revoke": (entry, metadata) => ({
		data: {
			reason: "creator_lost_permission",
			scheduleIds: Array.isArray(metadata.scheduleIds)
				? metadata.scheduleIds
				: [],
		},
		event: "schedule.failed",
		message: entry.message,
	}),
	"server.deletion_scheduled": (entry, metadata) => ({
		data: { deletionAt: metadata.deletionAt ?? null },
		event: "server.deletion_scheduled",
		message: entry.message,
	}),
	"server.disk_low": diskNotification,
	// v5 B3: the wake waits for Hetzner capacity (once per wake).
	"server.wake_failed_capacity": (entry, metadata) => ({
		data: { attempts: metadata.attempts ?? null },
		event: "server.wake_failed_capacity",
		message: entry.message,
		severity: "critical",
	}),
	"trial.hours_low": (entry, metadata) => ({
		data: { freeHoursRemaining: metadata.freeHoursRemaining ?? null },
		event: "trial.hours_low",
		message: entry.message,
		severity: metadata.freeHoursRemaining === 0 ? "critical" : "warning",
	}),
};

/**
 * Map an activity entry to a notification event (v3 F1), or null. Every
 * lifecycle path already writes activity, so this is the single place
 * that decides what is worth notifying.
 */
export function notificationForActivity(
	entry: ActivityEntry
): ActivityNotification | null {
	if (!Object.hasOwn(ACTIVITY_NOTIFICATIONS, entry.type)) {
		return null;
	}
	return ACTIVITY_NOTIFICATIONS[entry.type]?.(entry, metadataOf(entry)) ?? null;
}

/** Counts crashes per server; reports a crash loop once per window. */
export class CrashLoopDetector {
	private readonly crashes = new Map<string, number[]>();

	/** Record a crash; true when it completes a crash loop. */
	record(serverId: string, at: number): boolean {
		const recent = (this.crashes.get(serverId) ?? []).filter(
			(time) => at - time < CRASH_LOOP_WINDOW_MS
		);
		recent.push(at);
		if (recent.length >= CRASH_LOOP_CRASHES) {
			this.crashes.delete(serverId);
			return true;
		}
		this.crashes.set(serverId, recent);
		return false;
	}
}

export interface NotifierOptions {
	/** v5 e2e seam: webhooks may target private hosts (never in production). */
	allowPrivateHosts?: boolean;
	email: EmailTransport | null;
	fetch?: typeof fetch;
	intervalMs?: number;
	/** Development: email channels without a transport log instead of failing. */
	logEmailsWithoutTransport?: boolean;
	resolveHost?: HostResolver;
	/**
	 * Platform secret(s): derive the target encryption key. v7 L3a: the
	 * keyring (`config.platformSecrets`, current first) so targets sealed
	 * before a rotation still open and are re-sealed after a delivery.
	 */
	secret: string | readonly PlatformSecret[];
	/** Public web URL (panel links in messages). */
	webUrl: string;
	/** Instance id holding delivery leases. */
	workerId?: string;
}

type ChannelLean = NotificationChannelFields & { _id: Types.ObjectId };

/**
 * Event notifications (v3 F1): turns activity into outbox entries (one per
 * subscribed, enabled channel) and delivers them with retries, the same
 * outbox pattern as usage metering. A channel is disabled after
 * NOTIFICATION_MAX_FAILURES consecutive failed attempts and its owner is
 * emailed.
 */
export class Notifier {
	private readonly box: SecretBox;
	private readonly options: NotifierOptions;
	private readonly crashLoops = new CrashLoopDetector();
	private readonly workerId: string;
	private timer: ReturnType<typeof setInterval> | null = null;
	private unsubscribe: (() => void) | null = null;
	private delivering: Promise<number> | null = null;
	private kicked = false;
	/** Last completed delivery tick. */
	lastTickAt: Date | null = null;

	constructor(options: NotifierOptions) {
		this.options = options;
		this.box = new SecretBox(options.secret, "notification-target");
		this.workerId =
			options.workerId ??
			`${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
	}

	start(): void {
		this.unsubscribe ??= onActivity((entry) => {
			this.handleActivity(entry).catch((error) =>
				log.warn("notification from activity failed", {
					error: errorMessage(error),
					type: entry.type,
				})
			);
		});
		this.timer ??= setInterval(() => {
			this.kick();
		}, this.options.intervalMs ?? NOTIFIER_INTERVAL_MS);
	}

	async stop(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = null;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		await this.delivering?.catch(() => 0);
	}

	/** Encrypt a target / signing secret for storage. */
	seal(value: string): string {
		return this.box.seal(value);
	}

	/** Decrypt a stored value (null when it cannot be decrypted). */
	open(value: string | null): string | null {
		return value ? this.box.open(value) : null;
	}

	/** Refuse destinations on private / loopback addresses (SSRF). */
	async assertPublicDestination(url: string): Promise<void> {
		if (this.options.allowPrivateHosts) {
			return;
		}
		await assertPublicUrl(url, this.options.resolveHost);
	}

	/** Masked target of a stored channel for DTOs. */
	targetPreview(channel: Pick<ChannelLean, "kind" | "target">): string {
		const target = this.open(channel.target);
		return target ? maskNotificationTarget(channel.kind, target) : "••••";
	}

	/** Map activity to notifications (plus crash-loop detection). */
	async handleActivity(entry: ActivityEntry): Promise<void> {
		const notification = notificationForActivity(entry);
		if (!notification) {
			return;
		}
		await this.emit(entry.serverId, notification, entry.createdAt);
		if (
			notification.event === "server.crashed" &&
			this.crashLoops.record(entry.serverId, entry.createdAt.getTime())
		) {
			const crash = crashDetails(metadataOf(entry));
			await this.emit(
				entry.serverId,
				{
					data: {
						...crash.data,
						crashes: CRASH_LOOP_CRASHES,
						windowMinutes: CRASH_LOOP_WINDOW_MS / 60_000,
					},
					event: "server.crash_loop",
					message: `The server crashed ${CRASH_LOOP_CRASHES} times within ${CRASH_LOOP_WINDOW_MS / 60_000} minutes and is no longer restarted automatically${crash.suffix}. Check the console, then start it again.`,
				},
				entry.createdAt
			);
		}
	}

	/**
	 * Queue a notification for every enabled channel of the server that
	 * subscribes to the event. Returns the number of outbox entries.
	 */
	async emit(
		serverId: string,
		notification: ActivityNotification,
		occurredAt = new Date()
	): Promise<number> {
		const id = toObjectId(serverId);
		const channels = await NotificationChannel.find({
			enabled: true,
			events: notification.event,
			serverId: id,
		})
			.select({ _id: 1 })
			.lean()
			.exec();
		if (channels.length === 0) {
			return 0;
		}
		const server = await GameServer.findById(id)
			.select({ name: 1 })
			.lean()
			.exec();
		if (!server) {
			return 0;
		}
		const docs = channels.map((channel) => {
			const outboxId = new NotificationOutbox()._id;
			return {
				_id: outboxId,
				channelId: channel._id,
				payload: buildPayload(outboxId.toString(), {
					...notification,
					occurredAt,
					server: { id: serverId, name: server.name },
				}),
				serverId: id,
			};
		});
		await NotificationOutbox.insertMany(docs);
		this.kick();
		return docs.length;
	}

	/** Run a delivery pass soon (coalesced). */
	kick(): void {
		if (this.delivering) {
			this.kicked = true;
			return;
		}
		this.delivering = this.deliverDue()
			.catch((error) => {
				log.warn("notification delivery pass failed", {
					error: errorMessage(error),
				});
				return 0;
			})
			.finally(() => {
				this.delivering = null;
				if (this.kicked) {
					this.kicked = false;
					this.kick();
				}
			});
	}

	/** Wait for the running delivery pass (tests). */
	async settle(): Promise<void> {
		while (this.delivering) {
			await this.delivering;
		}
	}

	/**
	 * Deliver every due outbox entry (at most MAX_DELIVERIES_PER_TICK), with
	 * bounded concurrency and at most one delivery per channel in flight. A
	 * channel that failed or was slow is skipped for the rest of the pass.
	 */
	async deliverDue(now = new Date()): Promise<number> {
		const busy = new Set<string>();
		let claimed = 0;
		let delivered = 0;
		const lane = async (): Promise<void> => {
			while (claimed < MAX_DELIVERIES_PER_TICK) {
				claimed += 1;
				const entry = await this.claim(now, busy);
				if (!entry) {
					return;
				}
				const channelKey = entry.channelId.toString();
				if (busy.has(channelKey)) {
					// Another lane claimed this channel meanwhile; leave it for later.
					await this.release(entry._id);
					continue;
				}
				busy.add(channelKey);
				const started = Date.now();
				const ok = await this.attempt(entry);
				if (ok) {
					delivered += 1;
				}
				if (ok && Date.now() - started < SLOW_DELIVERY_MS) {
					busy.delete(channelKey);
				}
			}
		};
		await Promise.all(Array.from({ length: DELIVERY_CONCURRENCY }, lane));
		this.lastTickAt = new Date();
		return delivered;
	}

	/** Lease the next due entry of a channel not in `skip`. */
	private claim(now: Date, skip: ReadonlySet<string>) {
		return NotificationOutbox.findOneAndUpdate(
			{
				$or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
				...(skip.size > 0
					? { channelId: { $nin: [...skip].map((id) => toObjectId(id)) } }
					: {}),
				nextAttemptAt: { $lte: now },
				status: "pending",
			},
			{
				$set: {
					lockedBy: this.workerId,
					lockedUntil: new Date(now.getTime() + DELIVERY_LEASE_MS),
				},
			},
			{ returnDocument: "after", sort: { nextAttemptAt: 1 } }
		)
			.lean()
			.exec();
	}

	private async release(id: Types.ObjectId): Promise<void> {
		await NotificationOutbox.updateOne(
			{ _id: id, lockedBy: this.workerId },
			{ $set: { lockedBy: null, lockedUntil: null } }
		).exec();
	}

	/** Deliver a test notification right away (not via the outbox). */
	async sendTest(
		channel: ChannelLean,
		server: { id: string; name: string }
	): Promise<{ error: string | null; ok: boolean }> {
		const target = this.deliveryTarget(channel);
		if (!target) {
			return {
				error: "The stored destination cannot be read; enter it again",
				ok: false,
			};
		}
		const event = channel.events[0] ?? "server.crashed";
		const payload = buildPayload(`test-${Date.now().toString(36)}`, {
			data: {},
			event,
			message: `This is a test of the "${NOTIFICATION_EVENT_INFO[event].label}" notification. If you can read it, the channel works.`,
			occurredAt: new Date(),
			server,
			test: true,
		});
		try {
			await deliver(this.deliveryDeps(), target, payload);
			await NotificationChannel.updateOne(
				{ _id: channel._id },
				{ $set: { lastDeliveredAt: new Date(), lastError: null } }
			).exec();
			return { error: null, ok: true };
		} catch (error) {
			const message = errorMessage(error).slice(0, ERROR_MAX_CHARS);
			await NotificationChannel.updateOne(
				{ _id: channel._id },
				{ $set: { lastError: message } }
			).exec();
			return { error: message, ok: false };
		}
	}

	private deliveryDeps() {
		const { options } = this;
		return {
			allowPrivateHosts: options.allowPrivateHosts,
			email: options.email,
			fetch: options.fetch,
			logEmail: options.logEmailsWithoutTransport
				? (to: string, subject: string) =>
						log.info("notification email (no email transport)", {
							subject,
							to,
						})
				: undefined,
			resolveHost: options.resolveHost,
			webUrl: options.webUrl,
		};
	}

	private deliveryTarget(channel: ChannelLean): DeliveryTarget | null {
		const target = this.open(channel.target);
		if (!target) {
			return null;
		}
		return {
			kind: channel.kind,
			secret: this.open(channel.secret),
			target,
		};
	}

	/** One attempt of one outbox entry; true when delivered. */
	private async attempt(entry: {
		_id: Types.ObjectId;
		attempts: number;
		channelId: Types.ObjectId;
		payload: Parameters<typeof deliver>[2];
	}): Promise<boolean> {
		const channel = await NotificationChannel.findById(entry.channelId)
			.lean<ChannelLean>()
			.exec();
		if (!channel?.enabled) {
			await this.giveUp(entry._id, "The channel was disabled or deleted");
			return false;
		}
		const target = this.deliveryTarget(channel);
		if (!target) {
			await this.giveUp(entry._id, "The stored destination cannot be read");
			return false;
		}
		try {
			await deliver(this.deliveryDeps(), target, entry.payload);
		} catch (error) {
			await this.recordFailure(entry, channel, error);
			return false;
		}
		const now = new Date();
		await NotificationOutbox.updateOne(
			{ _id: entry._id },
			{
				$inc: { attempts: 1 },
				$set: {
					lastError: null,
					lockedBy: null,
					lockedUntil: null,
					sentAt: now,
					status: "sent",
				},
			}
		).exec();
		await NotificationChannel.updateOne(
			{ _id: channel._id },
			{ $set: { failCount: 0, lastDeliveredAt: now, lastError: null } }
		).exec();
		const resealed = this.resealedFields(channel);
		if (Object.keys(resealed).length > 0) {
			// Only when the owner did not change the channel meanwhile.
			await NotificationChannel.updateOne(
				{ _id: channel._id, secret: channel.secret, target: channel.target },
				{ $set: resealed }
			).exec();
		}
		return true;
	}

	/**
	 * v7 L3a: target / signing secret re-sealed with the current platform
	 * secret when a rotation left them on an older key (lazy, after a
	 * successful delivery proved the values still open).
	 */
	resealedFields(
		channel: Pick<ChannelLean, "secret" | "target">
	): Partial<Pick<ChannelLean, "secret" | "target">> {
		const fields: Partial<Pick<ChannelLean, "secret" | "target">> = {};
		const target = this.box.reseal(channel.target);
		if (target) {
			fields.target = target;
		}
		const secret = channel.secret ? this.box.reseal(channel.secret) : null;
		if (secret) {
			fields.secret = secret;
		}
		return fields;
	}

	private async giveUp(id: Types.ObjectId, reason: string): Promise<void> {
		await NotificationOutbox.updateOne(
			{ _id: id },
			{
				$set: {
					lastError: reason,
					lockedBy: null,
					lockedUntil: null,
					status: "failed",
				},
			}
		).exec();
	}

	private async recordFailure(
		entry: { _id: Types.ObjectId; attempts: number },
		channel: ChannelLean,
		error: unknown
	): Promise<void> {
		const message = errorMessage(error).slice(0, ERROR_MAX_CHARS);
		const attempts = entry.attempts + 1;
		countFailedNotification(channel.kind);
		const rateLimited =
			error instanceof DeliveryError && error.retryAfterMs !== null;
		// v6 F1: a destination that is gone for good (a deleted Slack
		// webhook) disables the channel now instead of after 10 failures.
		const permanent = error instanceof DeliveryError && error.permanent;
		// Rate limits count toward the entry's attempt cap (only the channel's
		// failCount ignores them), and never retry sooner than the floor.
		const exhausted = permanent || attempts >= NOTIFICATION_MAX_ATTEMPTS;
		const delayMs =
			rateLimited && error instanceof DeliveryError
				? Math.max(
						error.retryAfterMs ?? 0,
						MIN_RATE_LIMIT_DELAY_MS,
						notificationBackoffMs(attempts)
					)
				: notificationBackoffMs(attempts);
		await NotificationOutbox.updateOne(
			{ _id: entry._id },
			{
				$set: {
					attempts,
					lastError: message,
					lockedBy: null,
					lockedUntil: null,
					nextAttemptAt: new Date(Date.now() + delayMs),
					...(exhausted ? { status: "failed" } : {}),
				},
			}
		).exec();
		if (rateLimited) {
			// The destination is up; a rate limit is not the channel's fault.
			return;
		}
		const updated = await NotificationChannel.findOneAndUpdate(
			{ _id: channel._id },
			permanent
				? {
						$max: { failCount: NOTIFICATION_MAX_FAILURES },
						$set: { lastError: message },
					}
				: { $inc: { failCount: 1 }, $set: { lastError: message } },
			{ returnDocument: "after" }
		)
			.lean<ChannelLean>()
			.exec();
		if (updated?.enabled && updated.failCount >= NOTIFICATION_MAX_FAILURES) {
			await this.disableChannel(updated);
		}
	}

	/** Auto-disable a failing channel, drop its queue and email the owner. */
	private async disableChannel(channel: ChannelLean): Promise<void> {
		const disabled = await NotificationChannel.findOneAndUpdate(
			{ _id: channel._id, enabled: true },
			{ $set: { disabledReason: "too_many_failures", enabled: false } },
			{ returnDocument: "after" }
		)
			.lean<ChannelLean>()
			.exec();
		if (!disabled) {
			return;
		}
		await NotificationOutbox.updateMany(
			{ channelId: channel._id, status: "pending" },
			{
				$set: {
					lastError: "The channel was disabled after repeated failures",
					status: "failed",
				},
			}
		).exec();
		log.warn("notification channel disabled after repeated failures", {
			channelId: channel._id.toString(),
			failCount: disabled.failCount,
		});
		await this.emailOwner(disabled);
	}

	private async emailOwner(channel: ChannelLean): Promise<void> {
		const [owner, server] = await Promise.all([
			findUser(channel.ownerId),
			channel.serverId
				? GameServer.findById(channel.serverId)
						.select({ name: 1 })
						.lean()
						.exec()
				: Promise.resolve(null),
		]);
		if (!(owner?.email && server)) {
			return;
		}
		const message = channelDisabledEmail({
			channelLabel: `${channel.name ? `"${channel.name}" ` : ""}(${channel.kind}, ${this.targetPreview(channel)})`,
			lastError: channel.lastError,
			serverId: server._id.toString(),
			serverName: server.name,
			to: owner.email,
			webUrl: this.options.webUrl,
		});
		if (this.options.email) {
			await this.options.email.send(message);
		} else if (this.options.logEmailsWithoutTransport) {
			log.info("channel-disabled email (no email transport)", {
				subject: message.subject,
				to: owner.email,
			});
		}
	}
}
