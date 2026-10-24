import { isIP } from "node:net";

import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import {
	acquirePlatformLock,
	releasePlatformLock,
} from "@alchemy/db/models/platform-lock.model";
import {
	TrialAccount,
	type TrialAccountFields,
} from "@alchemy/db/models/trial-account.model";
import { TrialClaim } from "@alchemy/db/models/trial-claim.model";
import type { ServerStatus } from "@alchemy/shared/api";
import {
	TRIAL,
	TRIAL_LOW_HOURS_THRESHOLD,
	type TrialStatusDto,
	trialSupportsGame,
} from "@alchemy/shared/plans";
import { TURNSTILE_ACTIONS } from "@alchemy/shared/turnstile";

import type { AppConfig } from "../config";
import { canonicalEmail } from "../lib/canonical-email";
import { ipv6Prefix64, isLoopback, normalizeIp } from "../lib/client-ip";
import type { EmailTransport } from "../lib/email";
import { ApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { AppDeps } from "../types";
import { logActivity } from "./activity";
import { queueHibernate } from "./power";
import { requestServerDeletion } from "./server-delete";
import type { TurnstileVerifier } from "./turnstile";
import { findUser } from "./users";

const log = createLogger("trial");

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Metering tick (per running minute). */
export const TRIAL_TICK_MS = MINUTE_MS;
/** The inactivity sweep runs at most this often. */
const SWEEP_INTERVAL_MS = 60 * MINUTE_MS;
const TRIAL_SWEEP_LOCK = "trial-sweep";
const SWEEP_LEASE_MS = 30 * MINUTE_MS;

/** Statuses in which a VM exists (charged against the free hours). */
const RUNNING: ReadonlySet<ServerStatus> = new Set([
	"provisioning",
	"installing",
	"active",
	"waking",
	"unreachable",
	"hibernating",
]);

export const FREE_MINUTES_TOTAL = TRIAL.freeHours * 60;

/** A failed exhaustion hibernate is retried at most this often per server. */
export const EXHAUSTED_RETRY_MS = 15 * MINUTE_MS;

const PENDING_PREFIX = "pending:";
const PENDING_MARKER = /^pending:/;
/** A create holds its trial reservation at most this long. */
const PENDING_CLAIM_MS = 5 * MINUTE_MS;
const pendingStamp = (ms: number) => String(ms).padStart(15, "0");

export const trialExhausted = () =>
	new ApiHttpError(
		402,
		"trial_exhausted",
		"Your free hours are used up. Upgrade the plan to keep using this server."
	);

/**
 * Why a trial cannot start. Beyond the account status reasons: the game or
 * plan does not qualify, the (canonical) email address already started a
 * trial on another account, or the network used up its trials.
 */
export type TrialUnavailableReason =
	| NonNullable<TrialStatusDto["reason"]>
	| "game"
	| "plan";

export const trialUnavailable = (
	reason: TrialUnavailableReason,
	message: string
) => new ApiHttpError(403, "trial_unavailable", message, { reason });

/** Trials one network (IPv4 address / IPv6 /64) may start per window. */
export const TRIAL_MAX_PER_NETWORK = 2;
export const TRIAL_NETWORK_WINDOW_MS = 30 * DAY_MS;

/**
 * The network a trial is counted against: the IPv4 address, or the IPv6
 * /64 (one customer's allocation). Null when unknown or loopback (local
 * development), which skips the per-network cap.
 */
export function trialNetworkPrefix(remoteIp: string): string | null {
	const ip = normalizeIp(remoteIp);
	if (!ip || isLoopback(ip)) {
		return null;
	}
	const prefix = ipv6Prefix64(ip);
	if (prefix) {
		return `${prefix}::/64`;
	}
	return isIP(ip) === 4 ? ip : null;
}

const emailUsed = () =>
	trialUnavailable(
		"email_used",
		"A free trial was already started with this email address"
	);

const networkLimit = () =>
	trialUnavailable(
		"network_limit",
		"Free trials from this network are used up for now"
	);

const isDuplicateKey = (error: unknown): boolean =>
	(error as { code?: number } | null)?.code === 11_000;

/** Whether a trial server's owner has no free minutes left (DTO snapshot). */
export function isTrialExhausted(
	server: Pick<GameServerDoc, "trial">
): boolean {
	return (
		server.trial?.active === true &&
		(server.trial.freeMinutesRemaining ?? 0) <= 0
	);
}

/**
 * Wake gate (v4 F10): 402 `trial_exhausted` when a trial server's owner has
 * no free minutes left. Used by every way of waking.
 */
export async function assertTrialCanRun(
	server: Pick<GameServerDoc, "trial" | "userId">
): Promise<void> {
	if (!server.trial?.active) {
		return;
	}
	const account = await TrialAccount.findOne({ userId: server.userId })
		.lean<TrialAccountFields>()
		.exec();
	const remaining = account?.freeMinutesRemaining ?? FREE_MINUTES_TOTAL;
	if (remaining <= 0) {
		throw trialExhausted();
	}
}

export interface TrialServiceDeps {
	billing: AppDeps["billing"];
	bus: AppDeps["bus"];
	config: Pick<AppConfig, "publicWebUrl" | "trialEnabled">;
	email: EmailTransport | null;
	queue: AppDeps["queue"];
	store: AppDeps["store"];
	turnstile: TurnstileVerifier;
}

/**
 * Free sleeping tier (v4 F10): balances, create rules, per-minute metering
 * (compare-and-set on `trial.meteredThrough`, so instances never charge a
 * minute twice), exhaustion and the inactivity deletion sweep.
 */
export class TrialService {
	private readonly deps: TrialServiceDeps;
	private timer: ReturnType<typeof setInterval> | null = null;
	private lastSweep = 0;
	/** Last exhaustion-hibernate retry per server (ms; see retryExhaustedHibernate). */
	private readonly exhaustedRetries = new Map<string, number>();
	private ticking = false;
	readonly instanceId =
		`trial:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
	lastTickAt: Date | null = null;

	constructor(deps: TrialServiceDeps) {
		this.deps = deps;
	}

	get intervalMs(): number {
		return TRIAL_TICK_MS;
	}

	/** The user's balance (created with the full allowance on first use). */
	async account(userId: string): Promise<TrialAccountFields> {
		const doc = await TrialAccount.findOneAndUpdate(
			{ userId },
			{
				$setOnInsert: {
					freeMinutesRemaining: FREE_MINUTES_TOTAL,
					lowHoursNotifiedAt: null,
					trialServerId: null,
					userId,
				},
			},
			{ returnDocument: "after", upsert: true }
		)
			.lean<TrialAccountFields>()
			.exec();
		if (!doc) {
			throw new Error("trial account upsert returned nothing");
		}
		return doc;
	}

	/** The user's live trial server id (a deleted one frees the slot). */
	private async liveTrialServer(userId: string): Promise<string | null> {
		const server = await GameServer.findOne({
			status: { $nin: ["deleted", "deleting"] },
			"trial.active": true,
			userId,
		})
			.select({ _id: 1 })
			.lean()
			.exec();
		return server ? server._id.toString() : null;
	}

	async status(user: {
		email?: string | null;
		emailVerified?: boolean | null;
		id: string;
	}): Promise<TrialStatusDto> {
		const account = await this.account(user.id);
		const serverId = await this.liveTrialServer(user.id);
		const hours = Math.max(0, account.freeMinutesRemaining) / 60;
		let reason: TrialStatusDto["reason"] = null;
		if (!this.deps.config.trialEnabled) {
			reason = "disabled";
		} else if (!user.emailVerified) {
			reason = "email_unverified";
		} else if (serverId) {
			reason = "already_has_trial";
		} else if (account.freeMinutesRemaining <= 0) {
			reason = "hours_exhausted";
		} else if (await this.emailClaimedElsewhere(user)) {
			reason = "email_used";
		}
		return {
			eligible: reason === null,
			freeHoursRemaining: Math.floor(hours * 10) / 10,
			freeHoursTotal: TRIAL.freeHours,
			reason,
			serverId,
		};
	}

	/** Create rules of a trial server (403 `trial_unavailable` / `email_unverified`, 400 `turnstile_failed`). */
	async assertCanCreate(
		user: { email?: string | null; emailVerified?: boolean | null; id: string },
		input: { gameId: string; planId: string; turnstileToken?: string },
		remoteIp: string
	): Promise<void> {
		if (!this.deps.config.trialEnabled) {
			throw trialUnavailable(
				"disabled",
				"Free trials are not offered right now"
			);
		}
		if (!user.emailVerified) {
			throw new ApiHttpError(
				403,
				"email_unverified",
				"Verify your email address to start a free trial"
			);
		}
		if (input.planId !== TRIAL.planId) {
			throw trialUnavailable(
				"plan",
				`Free trials run on the ${TRIAL.planId} plan`
			);
		}
		if (!trialSupportsGame(input.gameId)) {
			throw trialUnavailable(
				"game",
				"This game is not available as a free trial"
			);
		}
		const status = await this.status(user);
		if (status.reason === "already_has_trial") {
			throw trialUnavailable(
				"already_has_trial",
				"You already have a free trial server"
			);
		}
		if (status.reason === "hours_exhausted") {
			throw trialUnavailable("hours_exhausted", "Your free hours are used up");
		}
		await this.assertClaimable(user, remoteIp);
		await this.deps.turnstile.assert(
			input.turnstileToken,
			TURNSTILE_ACTIONS.createServer,
			remoteIp
		);
	}

	/** Whether the user's canonical email already started a trial on another account. */
	private async emailClaimedElsewhere(user: {
		email?: string | null;
		id: string;
	}): Promise<boolean> {
		if (!user.email) {
			return false;
		}
		const claimed = await TrialClaim.findOne({
			canonicalEmail: canonicalEmail(user.email),
		})
			.select({ userId: 1 })
			.lean()
			.exec();
		return Boolean(claimed && claimed.userId !== user.id);
	}

	/**
	 * Abuse limits (checked again, race-safe, by {@link claim}): the
	 * canonical email may have started a trial only on this account, and the
	 * network at most TRIAL_MAX_PER_NETWORK trials of other accounts within
	 * TRIAL_NETWORK_WINDOW_MS.
	 */
	private async assertClaimable(
		user: { email?: string | null; id: string },
		remoteIp: string,
		now = new Date()
	): Promise<void> {
		if (await this.emailClaimedElsewhere(user)) {
			throw emailUsed();
		}
		const ipPrefix = trialNetworkPrefix(remoteIp);
		if (!ipPrefix) {
			return;
		}
		const recent = await TrialClaim.countDocuments({
			createdAt: { $gte: new Date(now.getTime() - TRIAL_NETWORK_WINDOW_MS) },
			ipPrefix,
			userId: { $ne: user.id },
		}).exec();
		if (recent >= TRIAL_MAX_PER_NETWORK) {
			throw networkLimit();
		}
	}

	/**
	 * Record the trial against the canonical email (unique index, so two
	 * accounts of one inbox racing each other start one trial). Returns
	 * whether a new claim was inserted (removed again if the create fails).
	 */
	private async recordClaim(
		user: { email?: string | null; id: string },
		remoteIp: string
	): Promise<string | null> {
		if (!user.email) {
			return null;
		}
		const email = canonicalEmail(user.email);
		try {
			const created = await TrialClaim.create({
				canonicalEmail: email,
				createdAt: new Date(),
				ipPrefix: trialNetworkPrefix(remoteIp),
				userId: user.id,
			});
			return created._id.toString();
		} catch (error) {
			if (!isDuplicateKey(error)) {
				throw error;
			}
		}
		const existing = await TrialClaim.findOne({ canonicalEmail: email })
			.select({ userId: 1 })
			.lean()
			.exec();
		if (existing && existing.userId !== user.id) {
			throw emailUsed();
		}
		return null;
	}

	/** Initial `GameServer.trial` of a new trial server. */
	async initialTrial(userId: string, now = new Date()) {
		const account = await this.account(userId);
		return {
			active: true,
			deletionWarnedAt: null,
			freeMinutesRemaining: Math.max(0, account.freeMinutesRemaining),
			lastActiveAt: now,
			meteredThrough: null,
			upgradePlanId: null,
		};
	}

	/**
	 * Reserve the user's single trial slot before the server is inserted
	 * (concurrent creates race on it). Returns the release function for a
	 * failed insert; 403 `trial_unavailable` when the slot is taken.
	 */
	async claim(
		user: { email?: string | null; id: string },
		remoteIp = ""
	): Promise<() => Promise<void>> {
		const userId = user.id;
		await this.account(userId);
		const claimId = await this.recordClaim(user, remoteIp);
		const dropClaim = async () => {
			if (claimId) {
				await TrialClaim.deleteOne({ _id: claimId }).exec();
			}
		};
		const now = Date.now();
		const marker = `${PENDING_PREFIX}${pendingStamp(now)}:${Math.random().toString(36).slice(2, 10)}`;
		const live = await this.liveTrialServer(userId);
		const free: Record<string, unknown>[] = [
			{ trialServerId: null },
			// A reservation whose create crashed.
			{
				trialServerId: {
					$lt: `${PENDING_PREFIX}${pendingStamp(now - PENDING_CLAIM_MS)}`,
					$regex: PENDING_MARKER,
				},
			},
		];
		if (!live) {
			// A recorded server that no longer exists.
			free.push({ trialServerId: { $not: PENDING_MARKER } });
		}
		const claimed = await TrialAccount.findOneAndUpdate(
			{ $or: free, userId },
			{ $set: { trialServerId: marker } },
			{ returnDocument: "after" }
		)
			.lean<TrialAccountFields>()
			.exec();
		if (!claimed || claimed.trialServerId !== marker) {
			await dropClaim();
			throw trialUnavailable(
				"already_has_trial",
				"You already have a free trial server"
			);
		}
		return async () => {
			await TrialAccount.updateOne(
				{ trialServerId: marker, userId },
				{ $set: { trialServerId: null } }
			).exec();
			await dropClaim();
		};
	}

	async attach(userId: string, serverId: string): Promise<void> {
		await TrialAccount.updateOne(
			{ userId },
			{ $set: { trialServerId: serverId } }
		).exec();
	}

	/** End the trial of a server (plan upgrade): it is billed normally from now on. */
	async endTrial(
		server: GameServerDoc,
		/** Extra fields set in the same update (a paid upgrade's billing mode). */
		extra: Record<string, unknown> = {}
	): Promise<GameServerDoc> {
		const serverId = server._id.toString();
		const updated = await this.deps.store.update(serverId, {
			// v5 B2: the paid server starts without the Static IP add-on (it
			// had no Floating IP as a trial); the owner may add it later.
			$set: {
				...extra,
				"autoWake.enabled": false,
				staticIp: false,
				trial: null,
			},
		});
		await TrialAccount.updateOne(
			{ trialServerId: serverId },
			{ $set: { trialServerId: null } }
		).exec();
		await logActivity({
			message: "Free trial ended: the server is now on a paid plan",
			serverId,
			type: "trial.ended",
		});
		return updated ?? server;
	}

	start(): void {
		if (this.timer) {
			return;
		}
		this.timer = setInterval(() => {
			this.tick().catch((error) =>
				log.error("trial tick failed", { error: errorMessage(error) })
			);
		}, TRIAL_TICK_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	async tick(now = new Date()): Promise<void> {
		if (this.ticking) {
			return;
		}
		this.ticking = true;
		try {
			await this.meter(now);
			if (now.getTime() - this.lastSweep >= SWEEP_INTERVAL_MS) {
				this.lastSweep = now.getTime();
				await this.sweepInactive(now);
			}
			this.lastTickAt = new Date();
		} finally {
			this.ticking = false;
		}
	}

	/** Charge every running trial server's elapsed minutes to its owner. */
	async meter(now = new Date()): Promise<number> {
		const servers = await GameServer.find({ "trial.active": true })
			.select({
				"hetzner.serverId": 1,
				status: 1,
				trial: 1,
				userId: 1,
				wakeCapacity: 1,
			})
			.exec();
		let charged = 0;
		for (const server of servers) {
			try {
				await this.retryExhaustedHibernate(server, now);
				charged += await this.meterServer(server, now);
			} catch (error) {
				log.warn("trial metering failed", {
					error: errorMessage(error),
					serverId: server._id.toString(),
				});
			}
		}
		return charged;
	}

	/**
	 * A trial server whose exhaustion hibernate failed for good sits in
	 * `error` with its VM still up, and is no longer metered (so
	 * `afterCharge` never retries). Queue the hibernate again, at most every
	 * EXHAUSTED_RETRY_MS per server and never behind a pending hibernate.
	 */
	private async retryExhaustedHibernate(
		server: Pick<GameServerDoc, "_id" | "hetzner" | "status" | "userId">,
		now: Date
	): Promise<void> {
		const serverId = server._id.toString();
		if (server.status !== "error" || !server.hetzner?.serverId) {
			this.exhaustedRetries.delete(serverId);
			return;
		}
		const last = this.exhaustedRetries.get(serverId);
		if (last !== undefined && now.getTime() - last < EXHAUSTED_RETRY_MS) {
			return;
		}
		const account = await TrialAccount.findOne({ userId: server.userId })
			.select({ freeMinutesRemaining: 1 })
			.lean<Pick<TrialAccountFields, "freeMinutesRemaining">>()
			.exec();
		if ((account?.freeMinutesRemaining ?? FREE_MINUTES_TOTAL) > 0) {
			return;
		}
		if (await this.deps.queue.hasPendingJob(serverId, ["hibernate"])) {
			return;
		}
		this.exhaustedRetries.set(serverId, now.getTime());
		const fresh = await this.deps.store.findById(serverId);
		if (fresh?.status !== "error") {
			return;
		}
		await queueHibernate(this.deps, fresh, null, {
			message: "Hibernating: free trial hours used up",
			reason: "trial_exhausted",
		}).catch((error) =>
			log.warn("trial hibernate retry failed", {
				error: errorMessage(error),
				serverId,
			})
		);
	}

	private async meterServer(server: GameServerDoc, now: Date): Promise<number> {
		const { trial } = server;
		if (!trial) {
			return 0;
		}
		const previous = trial.meteredThrough
			? new Date(trial.meteredThrough)
			: null;
		// v5 B3: a wake waiting for capacity has no VM and is not charged.
		if (!RUNNING.has(server.status) || server.wakeCapacity) {
			// Hibernated time is free: forget the anchor so it is not charged later.
			if (previous) {
				await GameServer.updateOne(
					{ _id: server._id, "trial.meteredThrough": previous },
					{ $set: { "trial.meteredThrough": null } }
				).exec();
			}
			return 0;
		}
		if (!previous) {
			await GameServer.updateOne(
				{ _id: server._id, "trial.meteredThrough": null },
				{
					$set: {
						"trial.deletionWarnedAt": null,
						"trial.lastActiveAt": now,
						"trial.meteredThrough": now,
					},
				}
			).exec();
			return 0;
		}
		const minutes = Math.floor(
			(now.getTime() - previous.getTime()) / MINUTE_MS
		);
		if (minutes < 1) {
			return 0;
		}
		const through = new Date(previous.getTime() + minutes * MINUTE_MS);
		// Compare-and-set: only the instance that advances the anchor charges.
		const advanced = await GameServer.updateOne(
			{ _id: server._id, "trial.meteredThrough": previous },
			{
				$set: {
					"trial.deletionWarnedAt": null,
					"trial.lastActiveAt": now,
					"trial.meteredThrough": through,
				},
			}
		).exec();
		if (advanced.modifiedCount !== 1) {
			return 0;
		}
		const account = await TrialAccount.findOneAndUpdate(
			{ userId: server.userId },
			[
				{
					$set: {
						freeMinutesRemaining: {
							$max: [0, { $subtract: ["$freeMinutesRemaining", minutes] }],
						},
					},
				},
			],
			{ returnDocument: "after", updatePipeline: true }
		)
			.lean<TrialAccountFields>()
			.exec();
		const remaining = account?.freeMinutesRemaining ?? 0;
		await this.snapshot(server.userId, remaining);
		await this.afterCharge(server, account, remaining);
		return minutes;
	}

	/** Copy the balance onto the user's trial servers (shown in their DTOs). */
	private async snapshot(userId: string, remaining: number): Promise<void> {
		const servers = await GameServer.find({ "trial.active": true, userId })
			.select({ _id: 1, trial: 1 })
			.lean()
			.exec();
		for (const server of servers) {
			if (server.trial?.freeMinutesRemaining !== remaining) {
				await this.deps.store.update(server._id.toString(), {
					$set: { "trial.freeMinutesRemaining": remaining },
				});
			}
		}
	}

	private async afterCharge(
		server: GameServerDoc,
		account: TrialAccountFields | null,
		remaining: number
	): Promise<void> {
		const serverId = server._id.toString();
		const lowMinutes = TRIAL_LOW_HOURS_THRESHOLD * 60;
		if (remaining <= 0) {
			const fresh = await this.deps.store.findById(serverId);
			if (fresh && fresh.desiredState === "running") {
				await queueHibernate(this.deps, fresh, null, {
					message: "Hibernating: free trial hours used up",
					reason: "trial_exhausted",
				}).catch((error) =>
					log.warn("trial hibernate failed", {
						error: errorMessage(error),
						serverId,
					})
				);
				await logActivity({
					message:
						"Your free trial hours are used up; the server hibernated. Upgrade the plan to keep playing.",
					metadata: { freeHoursRemaining: 0 },
					serverId,
					type: "trial.hours_low",
				});
			}
			return;
		}
		if (remaining <= lowMinutes && account && !account.lowHoursNotifiedAt) {
			const claimed = await TrialAccount.updateOne(
				{ lowHoursNotifiedAt: null, userId: server.userId },
				{ $set: { lowHoursNotifiedAt: new Date() } }
			).exec();
			if (claimed.modifiedCount === 1) {
				const hours = Math.floor((remaining / 60) * 10) / 10;
				await logActivity({
					message: `Only ${hours} free trial hours left`,
					metadata: { freeHoursRemaining: hours },
					serverId,
					type: "trial.hours_low",
				});
			}
		}
	}

	/**
	 * Warn about and delete trial servers unused for TRIAL.inactiveDeleteDays
	 * (hibernated, no running minute). Runs under a platform lock.
	 */
	async sweepInactive(
		now = new Date()
	): Promise<{ deleted: number; warned: number }> {
		const result = { deleted: 0, warned: 0 };
		if (
			!(await acquirePlatformLock(
				TRIAL_SWEEP_LOCK,
				this.instanceId,
				SWEEP_LEASE_MS,
				now
			))
		) {
			return result;
		}
		try {
			const warnBefore = new Date(
				now.getTime() -
					(TRIAL.inactiveDeleteDays - TRIAL.deletionWarningDays) * DAY_MS
			);
			const deleteBefore = new Date(
				now.getTime() - TRIAL.inactiveDeleteDays * DAY_MS
			);
			const idle = await GameServer.find({
				status: { $in: ["hibernated", "suspended", "error"] },
				"trial.active": true,
				"trial.lastActiveAt": { $lte: warnBefore },
			}).exec();
			for (const server of idle) {
				const lastActive = new Date(server.trial?.lastActiveAt ?? now);
				if (lastActive <= deleteBefore) {
					await requestServerDeletion(
						this.deps,
						server,
						null,
						`Free trial server deleted after ${TRIAL.inactiveDeleteDays} days without use`
					);
					result.deleted += 1;
				} else if (!server.trial?.deletionWarnedAt) {
					await this.warn(
						server,
						new Date(lastActive.getTime() + TRIAL.inactiveDeleteDays * DAY_MS),
						now
					);
					result.warned += 1;
				}
			}
		} finally {
			await releasePlatformLock(TRIAL_SWEEP_LOCK, this.instanceId).catch(
				() => undefined
			);
		}
		return result;
	}

	private async warn(
		server: GameServerDoc,
		deletionAt: Date,
		now: Date
	): Promise<void> {
		const serverId = server._id.toString();
		const claimed = await GameServer.updateOne(
			{ _id: server._id, "trial.deletionWarnedAt": null },
			{ $set: { "trial.deletionWarnedAt": now } }
		).exec();
		if (claimed.modifiedCount !== 1) {
			return;
		}
		const day = deletionAt.toISOString().slice(0, 10);
		const message = `"${server.name}" will be deleted on ${day} because it has not been used. Wake it once to keep it.`;
		await logActivity({
			message,
			metadata: { deletionAt: deletionAt.toISOString() },
			serverId,
			type: "server.deletion_scheduled",
		});
		const owner = await findUser(server.userId);
		if (owner?.email && this.deps.email) {
			const link = `${this.deps.config.publicWebUrl}/servers/${serverId}`;
			await this.deps.email.send({
				html: `<p>${escapeHtml(message)}</p><p><a href="${link}">Open the server</a></p>`,
				subject: `Your free server "${server.name}" will be deleted on ${day}`,
				text: `${message}\n\n${link}`,
				to: owner.email,
			});
		}
	}
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}
