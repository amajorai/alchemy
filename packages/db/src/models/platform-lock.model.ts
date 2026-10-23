import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * A named lease shared by every API instance (v3 H11), e.g. `"usage"`: only
 * the holder of an unexpired lease runs the guarded loop (Polar usage
 * reporting). `_id` is the lock name.
 */
export interface PlatformLockFields {
	_id: string;
	lockedBy: string | null;
	lockedUntil: Date | null;
}

const platformLockSchema = new Schema<PlatformLockFields>(
	{
		_id: { required: true, type: String },
		lockedBy: { default: null, type: String },
		lockedUntil: { default: null, type: Date },
	},
	{ collection: "platform_locks", versionKey: false }
);

export const PlatformLock: Model<PlatformLockFields> =
	(mongoose.models.PlatformLock as Model<PlatformLockFields> | undefined) ??
	mongoose.model<PlatformLockFields>("PlatformLock", platformLockSchema);

/**
 * Take (or renew) the lease `name` for `holder` until `now + leaseMs`.
 * Returns false while another holder's lease is unexpired.
 */
export async function acquirePlatformLock(
	name: string,
	holder: string,
	leaseMs: number,
	now = new Date()
): Promise<boolean> {
	try {
		const doc = await PlatformLock.findOneAndUpdate(
			{
				_id: name,
				$or: [
					{ lockedBy: holder },
					{ lockedUntil: null },
					{ lockedUntil: { $lte: now } },
				],
			},
			{
				$set: {
					lockedBy: holder,
					lockedUntil: new Date(now.getTime() + leaseMs),
				},
			},
			{ returnDocument: "after", upsert: true }
		)
			.lean()
			.exec();
		return doc?.lockedBy === holder;
	} catch (error) {
		// The upsert raced another holder that owns an unexpired lease.
		if ((error as { code?: unknown } | null)?.code === 11_000) {
			return false;
		}
		throw error;
	}
}

/** Release the lease if `holder` still owns it. */
export async function releasePlatformLock(
	name: string,
	holder: string
): Promise<void> {
	await PlatformLock.updateOne(
		{ _id: name, lockedBy: holder },
		{ $set: { lockedBy: null, lockedUntil: null } }
	).exec();
}
