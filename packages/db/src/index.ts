import mongoose from "mongoose";

import type { DatabaseConfig } from "./config";
import {
	OBSOLETE_USAGE_RECORD_INDEXES,
	UsageRecord,
} from "./models/usage-record.model";

/** Connect mongoose (models in `./models/*`) and return the native Db for Better Auth. */
export async function createDb(env: DatabaseConfig) {
	if (mongoose.connection.readyState !== 1) {
		await mongoose.connect(env.DATABASE_URL);
	}
	return mongoose.connection.getClient().db();
}

/** Drop a replaced index; missing collections / indexes are fine. */
async function dropObsoleteIndex(
	collection: { dropIndex: (name: string) => Promise<unknown> },
	name: string
): Promise<void> {
	try {
		await collection.dropIndex(name);
	} catch (error) {
		const code = (error as { codeName?: unknown } | null)?.codeName;
		if (code !== "IndexNotFound" && code !== "NamespaceNotFound") {
			throw error;
		}
	}
}

/**
 * Ensure indexes for the game-cloud models exist (idempotent). Indexes a
 * schema replaced are dropped first.
 */
export async function syncIndexes(): Promise<void> {
	await Promise.all(
		OBSOLETE_USAGE_RECORD_INDEXES.map((name) =>
			dropObsoleteIndex(UsageRecord.collection, name)
		)
	);
	const models = Object.values(mongoose.models);
	await Promise.all(models.map((m) => m.createIndexes()));
}

export async function closeDb(): Promise<void> {
	await mongoose.disconnect();
}

export type Database = Awaited<ReturnType<typeof createDb>>;
