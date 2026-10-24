import type { UserSummary } from "@alchemy/db/dto";
import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import mongoose, { type Types } from "mongoose";

/** Better Auth's `user` collection (MongoDB adapter: `_id` ObjectId). */
interface UserRow {
	_id: Types.ObjectId;
	createdAt?: Date;
	email?: string;
	emailVerified?: boolean;
	image?: string | null;
	name?: string;
	updatedAt?: Date;
}

function users() {
	return mongoose.connection.collection<UserRow>("user");
}

function summary(row: UserRow): UserSummary {
	return {
		email: row.email ?? "",
		id: row._id.toString(),
		image: row.image ?? null,
		name: row.name || row.email || "Unknown user",
	};
}

/** Users by id (unknown / malformed ids are absent from the map). */
export async function findUsers(
	ids: Iterable<string | null | undefined>
): Promise<Map<string, UserSummary>> {
	const unique = [
		...new Set(
			[...ids].filter((id): id is string => Boolean(id && isObjectIdString(id)))
		),
	];
	if (unique.length === 0) {
		return new Map();
	}
	const rows = await users()
		.find(
			{ _id: { $in: unique.map((id) => toObjectId(id)) } },
			{ projection: { email: 1, image: 1, name: 1 } }
		)
		.toArray();
	return new Map(rows.map((row) => [row._id.toString(), summary(row)]));
}

export async function findUser(id: string): Promise<UserSummary | null> {
	return (await findUsers([id])).get(id) ?? null;
}

/** Case-insensitive lookup by email. */
export async function findUserByEmail(
	email: string
): Promise<UserSummary | null> {
	const row = await users().findOne(
		{ email: email.trim().toLowerCase() },
		{ collation: { locale: "en", strength: 2 } }
	);
	return row ? summary(row) : null;
}

/** Session-shaped user for API key requests (v4 F3); null when unknown. */
export async function findSessionUser(id: string): Promise<{
	createdAt: Date;
	email: string;
	emailVerified: boolean;
	id: string;
	image: string | null;
	name: string;
	updatedAt: Date;
} | null> {
	if (!isObjectIdString(id)) {
		return null;
	}
	const row = await users().findOne({ _id: toObjectId(id) });
	if (!row) {
		return null;
	}
	return {
		createdAt: row.createdAt ?? new Date(0),
		email: row.email ?? "",
		emailVerified: Boolean(row.emailVerified),
		id: row._id.toString(),
		image: row.image ?? null,
		name: row.name || row.email || "Unknown user",
		updatedAt: row.updatedAt ?? new Date(0),
	};
}
