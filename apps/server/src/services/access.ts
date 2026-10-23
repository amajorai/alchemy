import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	GameServer,
	type GameServerDoc,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import {
	ServerMember,
	type ServerMemberFields,
} from "@alchemy/db/models/server-member.model";
import {
	accessFor,
	hasPermission,
	OWNER_ACCESS,
	PERMISSION_LABELS,
	type Permission,
	type ServerAccess,
} from "@alchemy/shared/permissions";

import { forbidden, notFound } from "../lib/errors";

export interface ServerContext {
	access: ServerAccess;
	server: GameServerDoc;
	serverId: string;
}

/** A permission, or "owner" for owner-only routes (members, invites). */
export type AccessRequirement = Permission | "owner";

/**
 * Effective access of `userId` on a server: the owner holds everything, a
 * member holds their (normalized) grants, anyone else holds nothing (null).
 * Deleted servers grant nothing.
 */
export function accessForUser(
	server: Pick<GameServerFields, "status" | "userId">,
	membership: Pick<ServerMemberFields, "permissions" | "userId"> | null,
	userId: string
): ServerAccess | null {
	if (server.status === "deleted") {
		return null;
	}
	if (server.userId === userId) {
		return OWNER_ACCESS;
	}
	if (membership && membership.userId === userId) {
		return accessFor("member", membership.permissions);
	}
	return null;
}

/** Whether `access` satisfies a requirement. */
export function satisfies(
	access: ServerAccess,
	requirement: AccessRequirement
): boolean {
	return requirement === "owner"
		? access.role === "owner"
		: hasPermission(access, requirement);
}

/** 403 message for a missing permission. */
export function missingPermissionMessage(
	requirement: AccessRequirement
): string {
	return requirement === "owner"
		? "Only the server owner can do this"
		: `You don't have the ${PERMISSION_LABELS[requirement].label} permission`;
}

/** Throw 403 unless `access` satisfies `requirement`. */
export function assertPermission(
	access: ServerAccess,
	requirement: AccessRequirement
): void {
	if (!satisfies(access, requirement)) {
		throw forbidden(missingPermissionMessage(requirement));
	}
}

/** Membership row of `userId` on a server (null for owners / strangers). */
export function findMembership(
	serverId: string,
	userId: string
): Promise<ServerMemberFields | null> {
	return ServerMember.findOne({ serverId: toObjectId(serverId), userId })
		.lean<ServerMemberFields>()
		.exec();
}

/** Current access of a user on an already loaded server document. */
export async function resolveAccess(
	server: GameServerDoc,
	userId: string
): Promise<ServerAccess | null> {
	if (server.userId === userId) {
		return accessForUser(server, null, userId);
	}
	const membership = await findMembership(server._id.toString(), userId);
	return accessForUser(server, membership, userId);
}

/**
 * Load a server the user may see (owner or member). Strangers and deleted
 * servers get 404, so server ids cannot be probed.
 */
export async function loadServerAccess(
	id: string,
	userId: string
): Promise<ServerContext> {
	if (!isObjectIdString(id)) {
		throw notFound("Server not found");
	}
	const server = await GameServer.findById(id).exec();
	if (!server) {
		throw notFound("Server not found");
	}
	const access = await resolveAccess(server, userId);
	if (!access) {
		throw notFound("Server not found");
	}
	return { access, server, serverId: server._id.toString() };
}

/**
 * `loadServerAccess` + 403 `forbidden` unless the requirement is met
 * (`null`: any owner or member).
 */
export async function requireServerPermission(
	id: string,
	userId: string,
	requirement: AccessRequirement | null
): Promise<ServerContext> {
	const context = await loadServerAccess(id, userId);
	if (requirement) {
		assertPermission(context.access, requirement);
	}
	return context;
}

/** Minimal Hono context shape of `/:id/*` routes behind `requireUser`. */
export interface ServerRouteContext {
	req: { param: (name: "id") => string };
	var: { user: { id: string } };
}

/** `requireServerPermission` for the route's `:id` and the session user. */
export function serverFor(
	c: ServerRouteContext,
	requirement: AccessRequirement | null
): Promise<ServerContext> {
	return requireServerPermission(c.req.param("id"), c.var.user.id, requirement);
}

/** Servers a user owns, newest first (uses the {userId, createdAt} index). */
export function ownedServersQuery(userId: string) {
	return GameServer.find({ status: { $ne: "deleted" }, userId }).sort({
		createdAt: -1,
	});
}

/** Servers the user owns or is a member of (newest first), each with its access. */
export async function listAccessibleServers(
	userId: string
): Promise<{ access: ServerAccess; server: GameServerDoc }[]> {
	const memberships = await ServerMember.find({ userId })
		.lean<ServerMemberFields[]>()
		.exec();
	const byServer = new Map(
		memberships.map((membership) => [
			membership.serverId.toString(),
			membership,
		])
	);
	// Two index-backed queries (v3 H8): owned servers via {userId, createdAt},
	// shared ones by _id; an $or with a sort would need an in-memory SORT.
	const [owned, shared] = await Promise.all([
		ownedServersQuery(userId).exec(),
		memberships.length > 0
			? GameServer.find({
					_id: { $in: memberships.map((membership) => membership.serverId) },
					status: { $ne: "deleted" },
				}).exec()
			: Promise.resolve([] as GameServerDoc[]),
	]);
	const seen = new Set(owned.map((server) => server._id.toString()));
	const servers = [
		...owned,
		...shared.filter((server) => !seen.has(server._id.toString())),
	].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
	const out: { access: ServerAccess; server: GameServerDoc }[] = [];
	for (const server of servers) {
		const access = accessForUser(
			server,
			byServer.get(server._id.toString()) ?? null,
			userId
		);
		if (access) {
			out.push({ access, server });
		}
	}
	return out;
}
