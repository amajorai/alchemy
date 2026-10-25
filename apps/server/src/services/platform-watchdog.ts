import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
	acquirePlatformLock,
	releasePlatformLock,
} from "@alchemy/db/models/platform-lock.model";
import { PlatformStatusSample } from "@alchemy/db/models/platform-status-sample.model";
import type { HealthReadyDto } from "@alchemy/shared/api";
import { escapeSlackText } from "@alchemy/shared/notifications";
import {
	PLATFORM_ALERT_CHECK_INTERVAL_MS,
	PLATFORM_ALERT_REPEAT_MS,
	type PlatformAlert,
	type PlatformAlertKind,
	platformAlertsFromHealth,
	platformStatusFromHealth,
} from "@alchemy/shared/observability";
import mongoose from "mongoose";

import type { AppConfig } from "../config";
import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("watchdog");

/** `platform_locks` lease: one instance evaluates and alerts per tick. */
export const WATCHDOG_LOCK = "platform_watchdog";
/** `platform_meta` document holding the open alerts (restarts do not re-alert). */
export const WATCHDOG_META_ID = "watchdog";
const PLATFORM_META_COLLECTION = "platform_meta";
const LEASE_INTERVALS = 3;
const WEBHOOK_TIMEOUT_MS = 10_000;

const SLACK_WEBHOOK = /^https:\/\/hooks\.slack\.com\//;
const DISCORD_WEBHOOK =
	/^https:\/\/(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks\//;

const SEVERITY_COLORS = {
	critical: 0xe5_48_4d,
	ok: 0x30_a4_6c,
	warning: 0xf5_a5_24,
};

/** An alert the watchdog has announced and not yet resolved. */
export interface OpenAlert {
	alert: PlatformAlert;
	/** Last time it was sent (open or repeat). */
	lastSentAt: string;
	openedAt: string;
}

interface WatchdogMeta {
	_id: string;
	open?: Record<string, OpenAlert>;
	updatedAt?: Date;
}

/** What one evaluation sent. */
export interface WatchdogNotice {
	alert: PlatformAlert;
	phase: "opened" | "repeat" | "resolved";
}

/** Pure: the notices implied by the open set and the current alerts. */
export function diffAlerts(
	open: Readonly<Record<string, OpenAlert>>,
	current: readonly PlatformAlert[],
	now: Date,
	repeatMs = PLATFORM_ALERT_REPEAT_MS
): { next: Record<string, OpenAlert>; notices: WatchdogNotice[] } {
	const at = now.toISOString();
	const next: Record<string, OpenAlert> = {};
	const notices: WatchdogNotice[] = [];
	for (const alert of current) {
		const previous = open[alert.key];
		if (!previous) {
			next[alert.key] = { alert, lastSentAt: at, openedAt: at };
			notices.push({ alert, phase: "opened" });
			continue;
		}
		const due =
			now.getTime() - new Date(previous.lastSentAt).getTime() >= repeatMs;
		next[alert.key] = {
			alert,
			lastSentAt: due ? at : previous.lastSentAt,
			openedAt: previous.openedAt,
		};
		if (due) {
			notices.push({ alert, phase: "repeat" });
		}
	}
	for (const [key, previous] of Object.entries(open)) {
		if (!current.some((alert) => alert.key === key)) {
			notices.push({ alert: previous.alert, phase: "resolved" });
		}
	}
	return { next, notices };
}

const PHASE_LABEL: Record<WatchdogNotice["phase"], string> = {
	opened: "ALERT",
	repeat: "STILL FIRING",
	resolved: "RESOLVED",
};

function noticeTitle(notice: WatchdogNotice): string {
	return `[Alchemy ${PHASE_LABEL[notice.phase]}] ${notice.alert.kind}: ${notice.alert.message}`;
}

/** Body for the ops webhook: Slack, Discord, or a generic `{ text }`. */
export function opsWebhookBody(
	url: string,
	notice: WatchdogNotice
): Record<string, unknown> {
	const title = noticeTitle(notice);
	if (SLACK_WEBHOOK.test(url)) {
		const text = escapeSlackText(title);
		return {
			blocks: [{ text: { text, type: "mrkdwn" }, type: "section" }],
			text,
		};
	}
	if (DISCORD_WEBHOOK.test(url)) {
		const color =
			notice.phase === "resolved"
				? SEVERITY_COLORS.ok
				: SEVERITY_COLORS[notice.alert.severity];
		return {
			allowed_mentions: { parse: [] },
			embeds: [
				{
					color,
					description: notice.alert.message,
					footer: { text: `key ${notice.alert.key}` },
					title: `${PHASE_LABEL[notice.phase]}: ${notice.alert.kind}`,
				},
			],
			username: "Alchemy watchdog",
		};
	}
	return { alert: notice.alert, phase: notice.phase, text: title };
}

/** v7 L5: a one-off operator alert outside the readiness-driven alert set. */
export interface OpsEvent {
	/** Dedupe / correlation key, e.g. `host_key_mismatch:<serverId>`. */
	key: string;
	message: string;
	title: string;
}

/** Ops webhook body of a one-off event (Slack, Discord or generic `{ text }`). */
export function opsEventBody(
	url: string,
	event: OpsEvent
): Record<string, unknown> {
	const title = `[Alchemy ALERT] ${event.title}`;
	if (SLACK_WEBHOOK.test(url)) {
		const text = escapeSlackText(`${title}: ${event.message}`);
		return {
			blocks: [{ text: { text, type: "mrkdwn" }, type: "section" }],
			text,
		};
	}
	if (DISCORD_WEBHOOK.test(url)) {
		return {
			allowed_mentions: { parse: [] },
			embeds: [
				{
					color: SEVERITY_COLORS.critical,
					description: event.message,
					footer: { text: `key ${event.key}` },
					title,
				},
			],
			username: "Alchemy watchdog",
		};
	}
	return { key: event.key, text: `${title}: ${event.message}` };
}

/**
 * v7 L5: send a one-off alert through the watchdog's channels (mail to
 * ADMIN_EMAILS and OPS_ALERT_WEBHOOK_URL). Failures are logged, never thrown.
 */
export async function sendOpsEvent(
	deps: Pick<WatchdogDeps, "emailOperators" | "fetch"> & {
		config: Pick<AppConfig, "opsAlertWebhookUrl">;
	},
	event: OpsEvent
): Promise<void> {
	log.warn("ops alert", { key: event.key, title: event.title });
	await deps
		.emailOperators(`[Alchemy ALERT] ${event.title}`, event.message)
		.catch((error) =>
			log.warn("alert email failed", { error: errorMessage(error) })
		);
	const url = deps.config.opsAlertWebhookUrl;
	if (!url) {
		return;
	}
	try {
		const response = await (deps.fetch ?? fetch)(url, {
			body: JSON.stringify(opsEventBody(url, event)),
			headers: { "Content-Type": "application/json" },
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
		});
		await response.body?.cancel().catch(() => undefined);
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}
	} catch (error) {
		log.warn("ops alert webhook failed", { error: errorMessage(error) });
	}
}

export interface WatchdogDeps {
	config: Pick<
		AppConfig,
		| "alchemyState"
		| "opsAlertWebhookUrl"
		| "provisionerDriver"
		| "wakerLocations"
	>;
	/** Mail to ADMIN_EMAILS (`CapacityGauge.emailOperators`). */
	emailOperators: (subject: string, text: string) => Promise<void>;
	fetch?: typeof fetch;
	readiness: () => Promise<HealthReadyDto>;
}

/**
 * The alerts the platform cares about: the state backup only matters when
 * the provisioner keeps Alchemy state on the control VM (`ALCHEMY_STATE=
 * local` with the alchemy driver), as the H13 boot warning did.
 */
export function relevantAlerts(
	health: HealthReadyDto,
	config: WatchdogDeps["config"],
	now: Date
): PlatformAlert[] {
	const backedUpState =
		config.provisionerDriver === "alchemy" &&
		config.alchemyState.kind === "local";
	return platformAlertsFromHealth(health, {
		expectedWakerLocations: config.wakerLocations,
		now,
	}).filter((alert) => backedUpState || alert.kind !== "state_backup_stale");
}

function metaCollection() {
	return mongoose.connection.collection<WatchdogMeta>(PLATFORM_META_COLLECTION);
}

/** The open alerts (persisted by the watchdog), for `/internal/metrics`. */
export async function openPlatformAlerts(): Promise<OpenAlert[]> {
	const meta = await metaCollection().findOne({ _id: WATCHDOG_META_ID });
	return Object.values(meta?.open ?? {});
}

/** Record the public status of one tick (L12 uptime history). */
export async function recordStatusSample(
	health: HealthReadyDto,
	now: Date
): Promise<void> {
	const status = platformStatusFromHealth(health, { now });
	await PlatformStatusSample.create({
		at: now,
		components: Object.fromEntries(
			status.components.map((component) => [component.id, component.status])
		),
		status: status.status,
	});
}

/**
 * v6 OBS-2/OBS-3: every minute one API instance (a `platform_locks`
 * lease) checks its readiness report, alerts operators on open, every
 * `PLATFORM_ALERT_REPEAT_MS` while open, and on resolve, and records a
 * status sample. The open set lives in `platform_meta` so a restart or a
 * lease change does not re-alert. When Mongo itself is unreachable the
 * lease cannot be taken: every instance then alerts `mongo_down` from
 * memory (mail and webhook do not need the database).
 */
export class PlatformWatchdog {
	readonly holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
	readonly intervalMs: number;
	lastTickAt: Date | null = null;
	private readonly deps: WatchdogDeps;
	private timer: ReturnType<typeof setInterval> | null = null;
	private running = false;
	/** Alerts sent while the database was unreachable (per instance). */
	private offlineOpen: Record<string, OpenAlert> = {};

	constructor(
		deps: WatchdogDeps,
		intervalMs = PLATFORM_ALERT_CHECK_INTERVAL_MS
	) {
		this.deps = deps;
		this.intervalMs = intervalMs;
	}

	start(): void {
		if (this.timer) {
			return;
		}
		this.timer = setInterval(() => {
			this.tick().catch((error) =>
				log.error("watchdog tick failed", { error: errorMessage(error) })
			);
		}, this.intervalMs);
		this.timer.unref?.();
	}

	async stop(): Promise<void> {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		await releasePlatformLock(WATCHDOG_LOCK, this.holder).catch(
			() => undefined
		);
	}

	/** v7 L5: a one-off alert through the same mail and webhook channels. */
	alert(event: OpsEvent): Promise<void> {
		return sendOpsEvent(this.deps, event);
	}

	/** One evaluation; null when another instance holds the lease. */
	async tick(now = new Date()): Promise<WatchdogNotice[] | null> {
		if (this.running) {
			return null;
		}
		this.running = true;
		try {
			const notices = await this.evaluate(now);
			this.lastTickAt = now;
			return notices;
		} finally {
			this.running = false;
		}
	}

	private async evaluate(now: Date): Promise<WatchdogNotice[] | null> {
		let leased: boolean;
		try {
			leased = await acquirePlatformLock(
				WATCHDOG_LOCK,
				this.holder,
				this.intervalMs * LEASE_INTERVALS,
				now
			);
		} catch {
			return await this.evaluateOffline(now);
		}
		if (!leased) {
			return null;
		}
		const health = await this.deps.readiness();
		// A draining instance (SIGTERM, up to PROVISIONER_DRAIN_MS) reports
		// not-ready by design: no sample, no diff (it would resolve every
		// open alert), and the lease goes straight to a live instance.
		if (health.draining) {
			await releasePlatformLock(WATCHDOG_LOCK, this.holder).catch(
				() => undefined
			);
			return null;
		}
		if (!health.mongo.ok) {
			return await this.evaluateOffline(now, health);
		}
		await recordStatusSample(health, now).catch((error) =>
			log.warn("status sample failed", { error: errorMessage(error) })
		);
		const meta = await metaCollection().findOne({ _id: WATCHDOG_META_ID });
		// Alerts sent while Mongo was down count as open (no duplicate mail).
		const open = { ...this.offlineOpen, ...(meta?.open ?? {}) };
		this.offlineOpen = {};
		const { next, notices } = diffAlerts(
			open,
			relevantAlerts(health, this.deps.config, now),
			now
		);
		await metaCollection().updateOne(
			{ _id: WATCHDOG_META_ID },
			{ $set: { open: next, updatedAt: now } },
			{ upsert: true }
		);
		await this.send(notices);
		return notices;
	}

	private async evaluateOffline(
		now: Date,
		known?: HealthReadyDto
	): Promise<WatchdogNotice[]> {
		const health = known ?? (await this.deps.readiness());
		if (health.draining) {
			return [];
		}
		const { next, notices } = diffAlerts(
			this.offlineOpen,
			relevantAlerts(health, this.deps.config, now),
			now
		);
		this.offlineOpen = next;
		await this.send(notices);
		return notices;
	}

	private async send(notices: readonly WatchdogNotice[]): Promise<void> {
		for (const notice of notices) {
			const title = noticeTitle(notice);
			log[notice.phase === "resolved" ? "info" : "warn"]("platform alert", {
				key: notice.alert.key,
				kind: notice.alert.kind,
				phase: notice.phase,
			});
			await this.deps
				.emailOperators(
					title,
					`${notice.alert.message}\n\nAlert: ${notice.alert.key} (${notice.alert.severity})\nPhase: ${notice.phase}\n\nCheck /health/ready and the API logs.`
				)
				.catch((error) =>
					log.warn("alert email failed", { error: errorMessage(error) })
				);
			await this.postWebhook(notice).catch((error) =>
				log.warn("ops alert webhook failed", { error: errorMessage(error) })
			);
		}
	}

	private async postWebhook(notice: WatchdogNotice): Promise<void> {
		const url = this.deps.config.opsAlertWebhookUrl;
		if (!url) {
			return;
		}
		const response = await (this.deps.fetch ?? fetch)(url, {
			body: JSON.stringify(opsWebhookBody(url, notice)),
			headers: { "Content-Type": "application/json" },
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
		});
		await response.body?.cancel().catch(() => undefined);
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}
	}
}

/** Open alerts counted per kind (`alchemy_platform_alerts_open`). */
export function openAlertCounts(
	open: readonly OpenAlert[]
): Map<PlatformAlertKind, number> {
	const counts = new Map<PlatformAlertKind, number>();
	for (const entry of open) {
		counts.set(entry.alert.kind, (counts.get(entry.alert.kind) ?? 0) + 1);
	}
	return counts;
}
