import { BackupRecord } from "@alchemy/db/models/backup-record.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { Schedule } from "@alchemy/db/models/schedule.model";
import { ServerInvite } from "@alchemy/db/models/server-invite.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { API_ROUTES, type ApiRoute, toHonoPath } from "@alchemy/shared/openapi";
import {
	GRANTABLE_PERMISSIONS,
	type GrantablePermission,
	IMPLIED_PERMISSIONS,
	OWNER_ONLY_PERMISSIONS,
	type Permission,
} from "@alchemy/shared/permissions";
import mongoose from "mongoose";

import { createGameServer } from "./app";

/**
 * v7 H11: shared fixtures of the registry-driven route tests
 * (`authz-matrix.test.ts` now, the v8 response-contract test next): fixed
 * ids for every path parameter, a seeded world those ids resolve in, and
 * a minimal valid body per mutating route.
 */

const oid = (hex: string) => new mongoose.Types.ObjectId(hex);

/** Fixed ids, so API keys created once keep pointing at the reseeded server. */
export const FIXTURE_IDS = {
	backupId: "b-fixture",
	domain: "play.fixture.example.com",
	invite: oid("64f000000000000000000031"),
	job: oid("64f000000000000000000021"),
	notification: oid("64f000000000000000000041"),
	/** Another server of the same owner (API keys scoped to it). */
	otherServer: oid("64f000000000000000000012"),
	owner: oid("64f000000000000000000001"),
	schedule: oid("64f000000000000000000051"),
	server: oid("64f000000000000000000011"),
	/** Membership row of {@link FIXTURE_USERS.target} (members routes). */
	targetMembership: oid("64f000000000000000000061"),
	world: "fixture-world",
} as const;

/** Users of the matrix (inserted once per test file). */
export const FIXTURE_USERS = {
	/** Member holding exactly the route's permission(s). */
	holder: oid("64f000000000000000000002"),
	/** Member holding every grantable permission except the required one(s). */
	lacking: oid("64f000000000000000000003"),
	owner: FIXTURE_IDS.owner,
	/** Signed in, no access to the server. */
	stranger: oid("64f000000000000000000004"),
	/** Another member, the subject of the members routes. */
	target: oid("64f000000000000000000005"),
} as const;

/** Values of every path parameter of `/api/servers/{id}/…` routes. */
export const PATH_PARAMS: Record<string, string> = {
	backupId: FIXTURE_IDS.backupId,
	host: FIXTURE_IDS.domain,
	id: FIXTURE_IDS.server.toString(),
	inviteId: FIXTURE_IDS.invite.toString(),
	jobId: FIXTURE_IDS.job.toString(),
	memberId: FIXTURE_IDS.targetMembership.toString(),
	name: FIXTURE_IDS.world,
	nid: FIXTURE_IDS.notification.toString(),
	packId: "fixture-pack",
	projectId: "AABBCCDD",
	scheduleId: FIXTURE_IDS.schedule.toString(),
	source: "modrinth",
};

/** Query strings routes need to get past validation. */
export const MINIMAL_QUERIES: Record<string, string> = {
	"GET /api/servers/{id}/files/content": "path=server.properties",
	"GET /api/servers/{id}/files/download": "path=server.properties",
	"GET /api/servers/{id}/files/search": "name=server.properties",
	"GET /api/servers/{id}/modpacks/search": "q=fixture",
	"GET /api/servers/{id}/mods/search": "q=fixture",
};

/** The request has no body (multipart / action routes). */
export const NO_BODY = Symbol("no body");

/** A minimal valid body for every POST / PUT / PATCH server route. */
export const MINIMAL_BODIES: Record<string, unknown> = {
	"PATCH /api/servers/{id}": { name: "Renamed" },
	"PATCH /api/servers/{id}/members/{memberId}": {
		permissions: ["console.read"],
	},
	"PATCH /api/servers/{id}/notifications/{nid}": { name: "Renamed" },
	"PATCH /api/servers/{id}/schedules/{scheduleId}": { name: "Renamed" },
	"POST /api/servers/{id}/ai": {
		messages: [
			{ id: "m1", parts: [{ text: "hi", type: "text" }], role: "user" },
		],
	},
	"POST /api/servers/{id}/backups": { name: "Fixture" },
	"POST /api/servers/{id}/backups/{backupId}/offsite": NO_BODY,
	"POST /api/servers/{id}/backups/{backupId}/restore": NO_BODY,
	"POST /api/servers/{id}/checkout": NO_BODY,
	"POST /api/servers/{id}/command": { command: "list" },
	"POST /api/servers/{id}/domains": { host: "new.fixture.example.com" },
	"POST /api/servers/{id}/domains/{host}/verify": NO_BODY,
	"POST /api/servers/{id}/eula": { accept: true },
	"POST /api/servers/{id}/files/chmod": { mode: "644", path: "a.txt" },
	"POST /api/servers/{id}/files/compress": {
		destination: "a.zip",
		paths: ["a.txt"],
	},
	"POST /api/servers/{id}/files/copy": { from: "a.txt", to: "b.txt" },
	"POST /api/servers/{id}/files/delete": { paths: ["a.txt"] },
	"POST /api/servers/{id}/files/extract": { destination: "", path: "a.zip" },
	"POST /api/servers/{id}/files/mkdir": { path: "dir" },
	"POST /api/servers/{id}/files/pull": {
		path: "plugins",
		url: "https://example.com/a.jar",
	},
	"POST /api/servers/{id}/files/rename": { from: "a.txt", to: "b.txt" },
	"POST /api/servers/{id}/files/upload": NO_BODY,
	"POST /api/servers/{id}/hibernate": NO_BODY,
	"POST /api/servers/{id}/members/invites": {
		email: "invitee@example.test",
		permissions: ["console.read"],
	},
	"POST /api/servers/{id}/modpacks/install": {
		packId: "fixture-pack",
		source: "modrinth",
	},
	"POST /api/servers/{id}/modpacks/preflight": {
		packId: "fixture-pack",
		source: "modrinth",
	},
	"POST /api/servers/{id}/mods/install": { projectId: "AABBCCDD" },
	"POST /api/servers/{id}/mods/remove": { fileName: "fixture.jar" },
	"POST /api/servers/{id}/notifications": {
		events: ["server.crashed"],
		kind: "webhook",
		target: "https://hooks.example.com/fixture",
	},
	"POST /api/servers/{id}/notifications/{nid}/test": NO_BODY,
	"POST /api/servers/{id}/plan": { planId: "blaze" },
	"POST /api/servers/{id}/players/action": { action: "kick", name: "Steve" },
	"POST /api/servers/{id}/power": { action: "restart" },
	"POST /api/servers/{id}/redeploy": NO_BODY,
	"POST /api/servers/{id}/reinstall": { wipeData: false },
	"POST /api/servers/{id}/schedules": {
		cron: "0 4 * * *",
		name: "Fixture",
		// A wait step needs no permission beyond `schedules`.
		steps: [{ seconds: 1, type: "wait" }],
	},
	"POST /api/servers/{id}/schedules/{scheduleId}/run": NO_BODY,
	"POST /api/servers/{id}/version": { type: "PAPER", version: "1.21.1" },
	"POST /api/servers/{id}/wake": NO_BODY,
	"POST /api/servers/{id}/worlds/activate": { name: FIXTURE_IDS.world },
	"POST /api/servers/{id}/worlds/download": { name: FIXTURE_IDS.world },
	"POST /api/servers/{id}/worlds/import": {
		name: "imported",
		path: "upload.zip",
	},
	"POST /api/servers/{id}/worlds/reset": {},
	"PUT /api/servers/{id}/files/content": { content: "x", path: "a.txt" },
};

const SERVER_PREFIX = "/api/servers/{id}";
const HONO_PARAM = /:(\w+)/g;

export const routeKey = (route: Pick<ApiRoute, "method" | "path">): string =>
	`${route.method} ${route.path}`;

/** Registry routes under `/api/servers/{id}` that answer HTTP (no WebSocket). */
export function serverRoutes(
	routes: readonly ApiRoute[] = API_ROUTES
): ApiRoute[] {
	return routes.filter(
		(route) =>
			(route.path === SERVER_PREFIX ||
				route.path.startsWith(`${SERVER_PREFIX}/`)) &&
			route.responseKind !== "websocket"
	);
}

/** Concrete request path of a route (Hono path, fixture ids, minimal query). */
export function fixturePath(route: ApiRoute): string {
	const path = toHonoPath(route.path).replace(HONO_PARAM, (_, name: string) => {
		const value = PATH_PARAMS[name];
		if (value === undefined) {
			throw new Error(`No fixture value for path parameter :${name}`);
		}
		return encodeURIComponent(value);
	});
	const query = MINIMAL_QUERIES[routeKey(route)];
	return query ? `${path}?${query}` : path;
}

/** The body to send (undefined: none). */
export function fixtureBody(route: ApiRoute): unknown {
	const body = MINIMAL_BODIES[routeKey(route)];
	return body === NO_BODY ? undefined : body;
}

/** Permissions a route requires (none for `owner` / `member`). */
export function requiredPermissions(route: ApiRoute): Permission[] {
	const { access } = route;
	if (!access || access === "owner" || access === "member") {
		return [];
	}
	return typeof access === "string" ? [access] : [...access];
}

const OWNER_ONLY = new Set<string>(OWNER_ONLY_PERMISSIONS);

/** Whether a member can hold the route's access at all. */
export function memberCanHold(route: ApiRoute): boolean {
	if (route.access === "owner") {
		return false;
	}
	return requiredPermissions(route).every(
		(permission) => !OWNER_ONLY.has(permission)
	);
}

/** Grants of a member holding exactly what the route needs. */
export function holderGrants(route: ApiRoute): GrantablePermission[] {
	const required = requiredPermissions(route);
	return required.length > 0
		? (required as GrantablePermission[])
		: // "member": any access; one unrelated grant.
			["schedules"];
}

/**
 * Grants of a member lacking `missing`: every grantable permission except
 * it and the ones that imply it (they would grant it back on normalization).
 */
export function grantsWithout(missing: Permission): GrantablePermission[] {
	return GRANTABLE_PERMISSIONS.filter(
		(permission) =>
			permission !== missing &&
			!(IMPLIED_PERMISSIONS[permission] ?? []).includes(
				missing as GrantablePermission
			)
	);
}

/**
 * Reset the world a route runs in: the server (and another server of the
 * same owner), the holder / lacking / target memberships with `grants`,
 * and one of every sub-resource the path parameters name.
 */
export async function seedRouteWorld(grants: {
	holder: readonly string[];
	lacking: readonly string[];
}): Promise<void> {
	const owner = FIXTURE_USERS.owner.toString();
	await Promise.all([
		GameServer.deleteMany({
			_id: { $in: [FIXTURE_IDS.server, FIXTURE_IDS.otherServer] },
		}),
		ServerMember.deleteMany({}),
		ServerInvite.deleteMany({}),
		Schedule.deleteMany({}),
		NotificationChannel.deleteMany({}),
		ProvisionJob.deleteMany({}),
		BackupRecord.deleteMany({}),
	]);
	await createGameServer(owner, {
		_id: FIXTURE_IDS.server,
		customDomains: [
			{
				host: FIXTURE_IDS.domain,
				status: "pending",
				verifyToken: "fixture-token",
			},
		],
		slug: "fixture-server",
		status: "active",
	});
	await createGameServer(owner, {
		_id: FIXTURE_IDS.otherServer,
		slug: "fixture-other",
		status: "active",
	});
	const membership = (
		userId: mongoose.Types.ObjectId,
		permissions: readonly string[],
		id?: mongoose.Types.ObjectId
	) =>
		ServerMember.create({
			...(id ? { _id: id } : {}),
			invitedBy: owner,
			permissions: [...permissions],
			serverId: FIXTURE_IDS.server,
			userId: userId.toString(),
		});
	await Promise.all([
		membership(FIXTURE_USERS.holder, grants.holder),
		membership(FIXTURE_USERS.lacking, grants.lacking),
		membership(
			FIXTURE_USERS.target,
			["console.read"],
			FIXTURE_IDS.targetMembership
		),
		ServerInvite.create({
			_id: FIXTURE_IDS.invite,
			email: "pending@example.test",
			expiresAt: new Date(Date.now() + 86_400_000),
			invitedBy: owner,
			permissions: ["console.read"],
			serverId: FIXTURE_IDS.server,
			tokenHash: "fixture-invite-hash",
		}),
		Schedule.create({
			_id: FIXTURE_IDS.schedule,
			cron: "0 4 * * *",
			enabled: true,
			name: "Fixture",
			nextRunAt: new Date(Date.now() + 86_400_000),
			serverId: FIXTURE_IDS.server,
			// A wait step needs no permission beyond `schedules`.
			steps: [{ seconds: 1, type: "wait" }],
			timezone: "UTC",
			userId: owner,
		}),
		ProvisionJob.create({
			_id: FIXTURE_IDS.job,
			action: "deploy",
			serverId: FIXTURE_IDS.server,
			status: "succeeded",
		}),
		BackupRecord.create({
			backupId: FIXTURE_IDS.backupId,
			name: "Fixture",
			serverId: FIXTURE_IDS.server,
		}),
	]);
}

/** A notification channel (needs the app's notifier to seal its target). */
export async function seedNotificationChannel(
	seal: (value: string) => string
): Promise<void> {
	await NotificationChannel.create({
		_id: FIXTURE_IDS.notification,
		createdBy: FIXTURE_USERS.owner.toString(),
		events: ["server.crashed"],
		kind: "webhook",
		ownerId: FIXTURE_USERS.owner.toString(),
		secret: seal("fixture-signing-secret"),
		serverId: FIXTURE_IDS.server,
		target: seal("https://hooks.example.com/fixture"),
	});
}
