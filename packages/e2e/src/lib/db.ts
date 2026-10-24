import { type Db, MongoClient } from "mongodb";
import { z } from "zod";

import { MAIL_SINK_URL } from "../stack/config";

const StackInfoSchema = z.object({ databaseUrl: z.string() });

/**
 * Direct database access for fixtures that must seed state no API can
 * produce (e.g. an account that accepted an older terms version). Use
 * sparingly: specs should drive the product through the UI and the API.
 */
export async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
	const response = await fetch(`${MAIL_SINK_URL}/stack`);
	const { databaseUrl } = StackInfoSchema.parse(await response.json());
	const client = await MongoClient.connect(databaseUrl);
	try {
		return await fn(client.db());
	} finally {
		await client.close();
	}
}

/** Set fields on the Better Auth user document with `email`. */
export async function updateUser(
	email: string,
	fields: Record<string, unknown>
): Promise<void> {
	await withDb(async (db) => {
		const result = await db
			.collection("user")
			.updateOne({ email }, { $set: fields });
		if (result.matchedCount !== 1) {
			throw new Error(`no user ${email} in the e2e database`);
		}
	});
}
