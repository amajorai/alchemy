import mongoose from "mongoose";

import type { DatabaseConfig } from "./config";

/** Connect mongoose (models in `./models/*`) and return the native Db for Better Auth. */
export async function createDb(env: DatabaseConfig) {
	if (mongoose.connection.readyState !== 1) {
		await mongoose.connect(env.DATABASE_URL);
	}
	return mongoose.connection.getClient().db();
}

/** Ensure indexes for the game-cloud models exist (idempotent). */
export async function syncIndexes(): Promise<void> {
	const models = Object.values(mongoose.models);
	await Promise.all(models.map((m) => m.createIndexes()));
}

export async function closeDb(): Promise<void> {
	await mongoose.disconnect();
}

export type Database = Awaited<ReturnType<typeof createDb>>;
