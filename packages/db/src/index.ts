import mongoose, { type Model } from "mongoose";

import type { DatabaseConfig } from "./config";
import {
	ActivityLog,
	OBSOLETE_ACTIVITY_LOG_INDEXES,
} from "./models/activity-log.model";
import {
	CrashIncident,
	OBSOLETE_CRASH_INCIDENT_INDEXES,
} from "./models/crash-incident.model";
import {
	GameServer,
	OBSOLETE_GAME_SERVER_INDEXES,
} from "./models/game-server.model";
import {
	InstalledModRecord,
	OBSOLETE_INSTALLED_MOD_INDEXES,
} from "./models/installed-mod.model";
// v4/v5 models: imported so `syncIndexes` builds their indexes.
import "./models/account-deletion.model";
import "./models/backup-record.model";
import "./models/fleet-rollout.model";
import "./models/platform-status-sample.model";
import "./models/provisioner-slot.model";
import "./models/sftp-credential.model";
import "./models/trial-account.model";
import "./models/trial-claim.model";
import "./models/usage-minimum.model";
import "./models/waitlist-entry.model";
import "./models/ws-ticket.model";
import {
	OBSOLETE_PROVISION_JOB_INDEXES,
	ProvisionJob,
} from "./models/provision-job.model";
import { ServerMetric } from "./models/server-metric.model";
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

/**
 * Indexes a schema replaced, per model (v3 H8: compound keys that were
 * alphabetised by the formatter, plus the pre-plan usage bucket index).
 * `syncIndexes` drops them after the replacements are built.
 */
export const OBSOLETE_INDEXES: readonly {
	indexes: readonly string[];
	// biome-ignore lint/suspicious/noExplicitAny: models of different schemas
	model: Model<any>;
}[] = [
	{ indexes: OBSOLETE_ACTIVITY_LOG_INDEXES, model: ActivityLog },
	{ indexes: OBSOLETE_CRASH_INCIDENT_INDEXES, model: CrashIncident },
	{ indexes: OBSOLETE_GAME_SERVER_INDEXES, model: GameServer },
	{ indexes: OBSOLETE_INSTALLED_MOD_INDEXES, model: InstalledModRecord },
	{ indexes: OBSOLETE_PROVISION_JOB_INDEXES, model: ProvisionJob },
	{ indexes: OBSOLETE_USAGE_RECORD_INDEXES, model: UsageRecord },
];

/**
 * TTL indexes on Better Auth collections (v3 H14). The adapter writes these
 * collections directly, so the indexes are created on the raw collections.
 */
const AUTH_TTL_INDEXES = [
	{ collection: "session", name: "expiresAt_ttl" },
	{ collection: "verification", name: "expiresAt_ttl" },
] as const;

/**
 * v6 L8: lookups by user on Better Auth collections (the sessions list and
 * the `twoFactor` plugin's per-user row), created on the raw collections
 * like the TTL indexes above.
 */
const AUTH_USER_INDEXES = [
	{ collection: "session", name: "userId_1" },
	{ collection: "twoFactor", name: "userId_1" },
] as const;

const IGNORED_DROP_ERRORS = new Set(["IndexNotFound", "NamespaceNotFound"]);

/** Drop a replaced index; missing collections / indexes are fine. */
async function dropObsoleteIndex(
	collection: { dropIndex: (name: string) => Promise<unknown> },
	name: string
): Promise<void> {
	try {
		await collection.dropIndex(name);
	} catch (error) {
		const code = (error as { codeName?: unknown } | null)?.codeName;
		if (!(typeof code === "string" && IGNORED_DROP_ERRORS.has(code))) {
			throw error;
		}
	}
}

/** `expireAfterSeconds: 0` on `expiresAt` of a Better Auth collection. */
async function ensureAuthTtlIndex(collection: string, name: string) {
	await mongoose.connection
		.collection(collection)
		.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name });
}

/**
 * Ensure indexes for the game-cloud models exist (idempotent). New indexes
 * are built first, then the indexes they replace are dropped, so queries
 * always have an index to use during a rolling upgrade.
 */
export async function syncIndexes(): Promise<void> {
	await ensureMetricsCollection();
	const models = Object.values(mongoose.models);
	await Promise.all(models.map((m) => m.createIndexes()));
	await Promise.all([
		...AUTH_TTL_INDEXES.map(({ collection, name }) =>
			ensureAuthTtlIndex(collection, name)
		),
		...AUTH_USER_INDEXES.map(({ collection, name }) =>
			mongoose.connection
				.collection(collection)
				.createIndex({ userId: 1 }, { name })
		),
	]);
	await Promise.all(
		OBSOLETE_INDEXES.flatMap(({ indexes, model }) =>
			indexes.map((name) => dropObsoleteIndex(model.collection, name))
		)
	);
}

/**
 * v4 F11: create the `server_metrics` time-series collection before any
 * write could auto-create it as a plain collection.
 */
async function ensureMetricsCollection(): Promise<void> {
	try {
		await ServerMetric.createCollection();
	} catch (error) {
		const code = (error as { codeName?: unknown } | null)?.codeName;
		if (code !== "NamespaceExists") {
			throw error;
		}
	}
}

export async function closeDb(): Promise<void> {
	await mongoose.disconnect();
}

export type Database = Awaited<ReturnType<typeof createDb>>;
