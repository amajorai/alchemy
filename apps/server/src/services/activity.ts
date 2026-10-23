import { toObjectId } from "@alchemy/db/ids";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";

import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("activity");

export interface ActivityInput {
	message: string;
	metadata?: Record<string, unknown>;
	serverId: string;
	type: string;
	userId?: string | null;
}

/** Append an activity entry. Never throws (activity is best-effort). */
export async function logActivity(input: ActivityInput): Promise<void> {
	try {
		await ActivityLog.create({
			message: input.message.slice(0, 2000),
			metadata: input.metadata ?? {},
			serverId: toObjectId(input.serverId),
			type: input.type,
			userId: input.userId ?? null,
		});
	} catch (error) {
		log.warn("failed to write activity", {
			error: errorMessage(error),
			serverId: input.serverId,
			type: input.type,
		});
	}
}

export interface ActivityDto {
	createdAt: string;
	id: string;
	message: string;
	metadata: Record<string, unknown>;
	type: string;
	userId: string | null;
}

export async function listActivity(
	serverId: string,
	limit = 100
): Promise<ActivityDto[]> {
	const rows = await ActivityLog.find({ serverId: toObjectId(serverId) })
		.sort({ createdAt: -1 })
		.limit(Math.min(Math.max(limit, 1), 500))
		.lean()
		.exec();
	return rows.map((row) => ({
		createdAt: new Date(row.createdAt).toISOString(),
		id: row._id.toString(),
		message: row.message,
		metadata: row.metadata ?? {},
		type: row.type,
		userId: row.userId ?? null,
	}));
}
