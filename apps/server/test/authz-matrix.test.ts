import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import type { CreateApiKeyResponse } from "@alchemy/shared/api-keys";
import { LEGAL_VERSION } from "@alchemy/shared/legal";
import { API_ROUTES, type ApiRoute } from "@alchemy/shared/openapi";
import { PERMISSIONS } from "@alchemy/shared/permissions";
import { AGENT_FEATURES } from "@alchemy/shared/protocol";
import mongoose from "mongoose";

import { requiresSession } from "../src/lib/route-registry";
import { Notifier } from "../src/notifications/notifier";
import { createTestApp, type TestUser } from "./helpers/app";
import { FakeAgent } from "./helpers/fake-agent";
import {
	MONGO_AVAILABLE,
	mongoTest,
	startTestMongo,
	type TestMongo,
} from "./helpers/mongo";
import {
	FIXTURE_IDS,
	FIXTURE_USERS,
	fixtureBody,
	fixturePath,
	grantsWithout,
	holderGrants,
	MINIMAL_BODIES,
	memberCanHold,
	requiredPermissions,
	routeKey,
	seedNotificationChannel,
	seedRouteWorld,
	serverRoutes,
} from "./helpers/route-fixtures";

/**
 * v7 H11: the registry (`API_ROUTES` access / auth) against what every
 * `/api/servers/{id}` route enforces, for each kind of caller:
 *
 *   anonymous                          -> 401
 *   signed-in stranger                 -> 404 (ids cannot be probed)
 *   member lacking a required grant    -> 403 forbidden
 *   API key scoped to another server   -> 404
 *   API key on a session/operator route-> 403 session_required
 *   member holding exactly the access  -> anything but 401 / 403 / 404
 *   owner session, owner API key       -> anything but 401 / 403 / 404
 *
 * 409 / 503 for an offline or outdated agent are fine: the FakeAgent
 * answers RPCs it knows and refuses the rest.
 */

/** Routes whose enforcement differs from the registry row, with the reason. */
export const EXCEPTIONS: Record<string, string> = {
	"DELETE /api/servers/{id}/members/{memberId}":
		"access `member` covers leaving (removing yourself); removing another member needs the owner. Covered by its own test below.",
};

let mongo: TestMongo | null = null;
const itMongo = mongoTest(() => mongo);

type App = ReturnType<typeof createTestApp>;

interface World {
	keys: { other: string; owner: string };
	notifier: Notifier;
	t: App;
	users: Record<keyof typeof FIXTURE_USERS, TestUser>;
}

let world: World | null = null;

async function insertUser(name: string, id: mongoose.Types.ObjectId) {
	const user: TestUser = {
		email: `${name}@matrix.test`,
		emailVerified: true,
		id: id.toString(),
		name,
	};
	await mongoose.connection.collection("user").insertOne({
		_id: id,
		createdAt: new Date(),
		email: user.email,
		emailVerified: true,
		name,
		termsAcceptedAt: new Date(),
		termsVersion: LEGAL_VERSION,
		updatedAt: new Date(),
	});
	return user;
}

beforeAll(async () => {
	mongo = await startTestMongo();
	if (!mongo) {
		return;
	}
	await createDb({ DATABASE_URL: mongo.uri });
	await syncIndexes();
	const users = {} as World["users"];
	for (const [name, id] of Object.entries(FIXTURE_USERS)) {
		users[name as keyof typeof FIXTURE_USERS] = await insertUser(name, id);
	}
	const notifier = new Notifier({
		email: null,
		fetch: (() =>
			Promise.resolve(
				new Response(null, { status: 204 })
			)) as unknown as typeof fetch,
		resolveHost: () => Promise.resolve(["93.184.216.34"]),
		secret: "s".repeat(32),
		webUrl: "https://app.test",
	});
	const t = createTestApp({
		// Never reach the network (Modrinth, CurseForge, DNS, buckets).
		fetch: (() =>
			Promise.resolve(
				new Response("{}", { status: 503 })
			)) as unknown as typeof fetch,
		notifier,
		resolver: {
			resolve4: () => Promise.resolve([]),
			resolveCname: () => Promise.resolve([]),
			resolveTxt: () => Promise.resolve([]),
		},
		s3Fetch: (() =>
			Promise.resolve(
				new Response(null, { status: 503 })
			)) as unknown as typeof fetch,
	});
	await seedRouteWorld({ holder: [], lacking: [] });
	for (const user of Object.values(users)) {
		t.login(user);
	}
	const createKey = async (serverIds: string[]) => {
		const response = await t.request(
			users.owner,
			"POST",
			"/api/account/api-keys",
			{
				name: "matrix",
				scope: { ownerKey: true, permissions: [...PERMISSIONS], serverIds },
			}
		);
		expect(response.status).toBe(201);
		return ((await response.json()) as CreateApiKeyResponse).key;
	};
	const keys = {
		other: await createKey([FIXTURE_IDS.otherServer.toString()]),
		owner: await createKey([FIXTURE_IDS.server.toString()]),
	};
	const agent = new FakeAgent(t.deps.hub, FIXTURE_IDS.server.toString(), {
		features: [...AGENT_FEATURES],
	});
	await agent.connect();
	world = { keys, notifier, t, users };
}, 300_000);

afterAll(async () => {
	if (mongo) {
		await closeDb();
		await mongo.stop();
	}
});

interface Caller {
	key?: string;
	name: string;
	user?: TestUser;
}

interface Violation {
	caller: string;
	expected: string;
	got: string;
	route: string;
}

async function call(w: World, route: ApiRoute, caller: Caller) {
	const response = await w.t.request(
		caller.user ?? null,
		route.method,
		fixturePath(route),
		fixtureBody(route),
		caller.key ? { authorization: `Bearer ${caller.key}` } : {}
	);
	let code: string | null = null;
	if (response.headers.get("content-type")?.includes("application/json")) {
		const body = (await response.json().catch(() => null)) as {
			error?: { code?: string };
		} | null;
		code = body?.error?.code ?? null;
	} else {
		await response.body?.cancel();
	}
	return { code, status: response.status };
}

async function reseed(
	w: World,
	grants: { holder: readonly string[]; lacking: readonly string[] }
) {
	await seedRouteWorld(grants);
	await seedNotificationChannel((value) => w.notifier.seal(value));
}

/** Every mismatch between a route's registry row and its behaviour. */
async function checkRoute(w: World, route: ApiRoute): Promise<Violation[]> {
	const key = routeKey(route);
	const violations: Violation[] = [];
	const expectThat = async (
		caller: Caller,
		expected: string,
		ok: (result: { code: string | null; status: number }) => boolean
	) => {
		const result = await call(w, route, caller);
		if (!ok(result)) {
			violations.push({
				caller: caller.name,
				expected,
				got: `${result.status}${result.code ? ` ${result.code}` : ""}`,
				route: key,
			});
		}
	};
	const required = requiredPermissions(route);
	const holder = memberCanHold(route) ? holderGrants(route) : [];
	const { users, keys } = w;

	// Denials share one world (they change nothing).
	const [firstMissing] = required;
	await reseed(w, {
		holder,
		lacking: firstMissing ? grantsWithout(firstMissing) : [],
	});
	await expectThat({ name: "anonymous" }, "401", (r) => r.status === 401);
	await expectThat(
		{ name: "stranger", user: users.stranger },
		"404",
		(r) => r.status === 404
	);
	await expectThat(
		{ key: keys.other, name: "key for another server" },
		"404",
		(r) => r.status === 404
	);
	if (requiresSession(route.method, fixturePath(route).split("?")[0] ?? "")) {
		await expectThat(
			{ key: keys.owner, name: "owner API key" },
			"403 session_required",
			(r) => r.status === 403 && r.code === "session_required"
		);
	}
	const lackingSets =
		route.access === "owner" || !memberCanHold(route)
			? [["owner only", [...grantsWithout("billing")]] as const]
			: required.map(
					(permission) => [permission, grantsWithout(permission)] as const
				);
	for (const [missing, lacking] of lackingSets) {
		await reseed(w, { holder, lacking });
		await expectThat(
			{ name: `member lacking ${missing}`, user: users.lacking },
			"403 forbidden",
			(r) => r.status === 403 && r.code === "forbidden"
		);
	}

	// Each allowed caller gets a fresh world (a success may change it).
	const allowed = (r: { status: number }) =>
		![401, 403, 404].includes(r.status);
	const successCallers: Caller[] = [{ name: "owner", user: users.owner }];
	if (memberCanHold(route)) {
		successCallers.push({
			name: `member holding ${holder.join("+")}`,
			user: users.holder,
		});
	}
	if (!requiresSession(route.method, route.path)) {
		successCallers.push({ key: keys.owner, name: "owner API key" });
	}
	for (const caller of successCallers) {
		if (caller.user === users.holder && key in EXCEPTIONS) {
			continue;
		}
		await reseed(w, { holder, lacking: [] });
		await expectThat(caller, "not 401/403/404", allowed);
	}
	return violations;
}

const ROUTES = serverRoutes();

describe("v7 H11: authorization matrix", () => {
	test("covers every server route, every mutating route has a body", () => {
		expect(ROUTES.length).toBeGreaterThanOrEqual(80);
		const mutating = ROUTES.filter((route) =>
			["PATCH", "POST", "PUT"].includes(route.method)
		).map(routeKey);
		expect(mutating.filter((key) => !(key in MINIMAL_BODIES))).toEqual([]);
		const known = new Set(ROUTES.map(routeKey));
		expect(
			Object.keys(MINIMAL_BODIES).filter((key) => !known.has(key))
		).toEqual([]);
		for (const route of ROUTES) {
			expect(() => fixturePath(route)).not.toThrow();
		}
	});

	test("every exception names a registry route", () => {
		const known = new Set(API_ROUTES.map(routeKey));
		expect(Object.keys(EXCEPTIONS).filter((key) => !known.has(key))).toEqual(
			[]
		);
	});

	for (const route of ROUTES) {
		itMongo(
			`${routeKey(route)} [${JSON.stringify(route.access ?? "-")}]`,
			async () => {
				expect(await checkRoute(world as World, route)).toEqual([]);
			}
		);
	}

	itMongo(
		"a registry permission the route does not enforce fails the matrix",
		async () => {
			const files = ROUTES.find(
				(route) => routeKey(route) === "GET /api/servers/{id}/files"
			) as ApiRoute;
			// The route calls serverFor(c, "files.read"); claim files.write instead.
			const violations = await checkRoute(world as World, {
				...files,
				access: "files.write",
			});
			// The member without files.write is let through (the route only needs
			// files.read): the matrix reports it.
			expect(violations).toContainEqual(
				expect.objectContaining({
					caller: "member lacking files.write",
					expected: "403 forbidden",
					route: "GET /api/servers/{id}/files",
				})
			);
			expect(violations[0]?.got.startsWith("403")).toBe(false);
		}
	);

	itMongo(
		"DELETE members/{memberId}: leave yourself, remove others as owner",
		async () => {
			const w = world as World;
			const route = API_ROUTES.find(
				(entry) =>
					routeKey(entry) === "DELETE /api/servers/{id}/members/{memberId}"
			) as ApiRoute;
			await reseed(w, { holder: ["schedules"], lacking: [] });
			// A member removing someone else: owner only.
			expect(
				(await call(w, route, { name: "holder", user: w.users.holder })).status
			).toBe(403);
			// The subject leaving: allowed.
			expect(
				(await call(w, route, { name: "target", user: w.users.target })).status
			).toBe(200);
			await reseed(w, { holder: ["schedules"], lacking: [] });
			expect(
				(await call(w, route, { name: "owner", user: w.users.owner })).status
			).toBe(200);
		}
	);
});

if (!MONGO_AVAILABLE) {
	test.skip("authorization matrix needs MongoDB", () => undefined);
}
