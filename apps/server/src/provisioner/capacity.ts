import {
	ProvisionerSlot,
	ProvisionerState,
} from "@alchemy/db/models/provisioner-slot.model";
import {
	HETZNER_BACKOFF_BASE_MS,
	HETZNER_BACKOFF_MAX_MS,
} from "@alchemy/shared/fleet";

/** Slot leases outlive a missed heartbeat or two (refreshed every 30 s). */
export const SLOT_LEASE_MS = 10 * 60_000;
const HETZNER_STATE_ID = "hetzner";

const RETRY_AFTER = /retry-after["']?\s*[:=]\s*["']?(\d{1,6})/i;
const RATELIMIT_RESET = /ratelimit-reset["']?\s*[:=]\s*["']?(\d{1,12})/i;
/** Values above this are epoch seconds (Hetzner's RateLimit-Reset), not a delay. */
const EPOCH_SECONDS_FLOOR = 1_000_000_000;

/**
 * Global provisioner concurrency (v4 F4): take a free slot in
 * `provisioner_slots` (one lease document per slot index < `concurrency`).
 * Returns the slot index, or null when every slot is leased.
 */
export async function acquireProvisionerSlot(
	holder: string,
	concurrency: number,
	now = new Date()
): Promise<number | null> {
	for (let slot = 0; slot < concurrency; slot += 1) {
		try {
			const doc = await ProvisionerSlot.findOneAndUpdate(
				{
					_id: slot,
					$or: [
						{ lockedBy: null },
						{ lockedUntil: null },
						{ lockedUntil: { $lte: now } },
					],
				},
				{
					$set: {
						jobId: null,
						lockedBy: holder,
						lockedUntil: new Date(now.getTime() + SLOT_LEASE_MS),
					},
				},
				{ returnDocument: "after", upsert: true }
			)
				.lean()
				.exec();
			if (doc?.lockedBy === holder) {
				return slot;
			}
		} catch (error) {
			// The upsert raced a live lease on this slot; try the next one.
			if ((error as { code?: unknown } | null)?.code !== 11_000) {
				throw error;
			}
		}
	}
	return null;
}

/** Record which job runs in a slot (fleet view). */
export async function bindProvisionerSlot(
	slot: number,
	holder: string,
	jobId: string
): Promise<void> {
	await ProvisionerSlot.updateOne(
		{ _id: slot, lockedBy: holder },
		{ $set: { jobId } }
	).exec();
}

/** Refresh the leases of `holder`'s slots. */
export async function renewProvisionerSlots(
	holder: string,
	slots: readonly number[],
	now = new Date()
): Promise<void> {
	if (slots.length === 0) {
		return;
	}
	await ProvisionerSlot.updateMany(
		{ _id: { $in: [...slots] }, lockedBy: holder },
		{ $set: { lockedUntil: new Date(now.getTime() + SLOT_LEASE_MS) } }
	).exec();
}

export async function releaseProvisionerSlot(
	slot: number,
	holder: string
): Promise<void> {
	await ProvisionerSlot.updateOne(
		{ _id: slot, lockedBy: holder },
		{ $set: { jobId: null, lockedBy: null, lockedUntil: null } }
	).exec();
}

/** Leased slots right now (fleet view). */
export function countLeasedSlots(now = new Date()): Promise<number> {
	return ProvisionerSlot.countDocuments({
		lockedBy: { $ne: null },
		lockedUntil: { $gt: now },
	}).exec();
}

/**
 * Delay requested by a Hetzner 429 in a job's error output: `Retry-After`
 * seconds, else `RateLimit-Reset` (a delay, or epoch seconds); null when
 * neither is present.
 */
export function rateLimitDelayMs(
	message: string,
	now = Date.now()
): number | null {
	const retry = RETRY_AFTER.exec(message)?.[1];
	if (retry) {
		return Number(retry) * 1000;
	}
	const reset = RATELIMIT_RESET.exec(message)?.[1];
	if (!reset) {
		return null;
	}
	const value = Number(reset);
	return value >= EPOCH_SECONDS_FLOOR
		? Math.max(0, value * 1000 - now)
		: value * 1000;
}

/** Exponential platform backoff after `attempts` consecutive 429s. */
export function hetznerBackoffMs(attempts: number): number {
	return Math.min(
		HETZNER_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts),
		HETZNER_BACKOFF_MAX_MS
	);
}

/** A job hit Hetzner's rate limit: no job is claimed platform-wide until the backoff passes. */
export async function recordHetznerRateLimit(
	message: string,
	now = new Date()
): Promise<Date> {
	const state = await ProvisionerState.findOneAndUpdate(
		{ _id: HETZNER_STATE_ID },
		{ $inc: { backoffAttempts: 1 } },
		{ returnDocument: "after", upsert: true }
	)
		.lean()
		.exec();
	const attempts = Math.max(0, (state?.backoffAttempts ?? 1) - 1);
	const requested = rateLimitDelayMs(message, now.getTime());
	const delay = Math.min(
		requested ?? hetznerBackoffMs(attempts),
		HETZNER_BACKOFF_MAX_MS
	);
	const until = new Date(now.getTime() + delay);
	await ProvisionerState.updateOne(
		{
			_id: HETZNER_STATE_ID,
			$or: [{ backoffUntil: null }, { backoffUntil: { $lt: until } }],
		},
		{ $set: { backoffUntil: until } }
	).exec();
	return until;
}

/** A provider call succeeded: reset the consecutive-429 counter. */
export async function clearHetznerBackoff(): Promise<void> {
	await ProvisionerState.updateOne(
		{ _id: HETZNER_STATE_ID, backoffAttempts: { $gt: 0 } },
		{ $set: { backoffAttempts: 0 } }
	).exec();
}

/** End of the platform-wide Hetzner backoff, or null when none is active. */
export async function hetznerBackoffUntil(
	now = new Date()
): Promise<Date | null> {
	const state = await ProvisionerState.findById(HETZNER_STATE_ID).lean().exec();
	const until = state?.backoffUntil ? new Date(state.backoffUntil) : null;
	return until && until > now ? until : null;
}
