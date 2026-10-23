import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { Schedule } from "@alchemy/db/models/schedule.model";
import { ServerInvite } from "@alchemy/db/models/server-invite.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import type { GameServerDto, ServerSocketMessage } from "@alchemy/shared/api";
import type {
	CreateInviteResponse,
	MembersResponse,
} from "@alchemy/shared/permissions";
import { websocket } from "hono/bun";
import mongoose from "mongoose";

import { CLOSE_ACCESS_REMOVED } from "../src/routes/socket";
import {
	createGameServer,
	createTestApp,
	createUser,
	TEST_USER_HEADER,
	type TestUser,
} from "./helpers/app";
import { startTestMongo, type TestMongo } from "./helpers/mongo";

let mongo: TestMongo | null = null;

beforeAll(async () => {
	mongo = await startTestMongo();
	if (mongo) {
		await createDb({ DATABASE_URL: mongo.uri });
		await syncIndexes();
	}
}, 300_000);

afterAll(async () => {
	if (mongo) {
		await closeDb();
		await mongo.stop();
	}
});

beforeEach(async () => {
	if (mongo) {
		await Promise.all([
			GameServer.deleteMany({}),
			ServerMember.deleteMany({}),
			ServerInvite.deleteMany({}),
			ActivityLog.deleteMany({}),
			Schedule.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
		]);
	}
});

const itMongo = (name: string, fn: () => Promise<void>) =>
	test(name, async () => {
		if (!mongo) {
			return;
		}
		await fn();
	}, 60_000);

async function invite(
	t: ReturnType<typeof createTestApp>,
	owner: TestUser,
	serverId: string,
	email: string,
	permissions: string[]
): Promise<string> {
	const res = await t.request(
		owner,
		"POST",
		`/api/servers/${serverId}/members/invites`,
		{ email, permissions }
	);
	expect(res.status).toBe(201);
	const body = (await res.json()) as CreateInviteResponse;
	expect(body.inviteUrl.startsWith("https://app.test/invite/")).toBe(true);
	return body.inviteUrl.split("/").pop() as string;
}

describe("members and invitations (mongo)", () => {
	itMongo("invite -> preview -> accept grants member access", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const member = await createUser("member");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const token = await invite(t, owner, serverId, "Member@Example.test", [
			"console.write",
		]);
		const stored = await ServerInvite.findOne({}).lean().exec();
		// Only a hash of the token is stored.
		expect(stored?.tokenHash).not.toBe(token);
		expect(stored?.email).toBe("member@example.test");

		const preview = await t.request(member, "GET", `/api/invites/${token}`);
		expect(preview.status).toBe(200);
		expect(await preview.json()).toMatchObject({
			permissions: ["console.read", "console.write"],
			serverName: "Test server",
			status: "pending",
		});

		const accepted = await t.request(
			member,
			"POST",
			`/api/invites/${token}/accept`
		);
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toEqual({ serverId });

		const list = await t.request(member, "GET", "/api/servers");
		const { servers } = (await list.json()) as { servers: GameServerDto[] };
		expect(servers).toHaveLength(1);
		expect(servers[0]?.access).toEqual({
			permissions: ["console.read", "console.write"],
			role: "member",
		});

		const members = await t.request(
			owner,
			"GET",
			`/api/servers/${serverId}/members`
		);
		const body = (await members.json()) as MembersResponse;
		expect(body.members.map((m) => m.role)).toEqual(["owner", "member"]);
		expect(body.members[1]?.email).toBe(member.email);
		expect(body.invites).toHaveLength(0);

		// Members cannot manage members.
		const forbidden = await t.request(
			member,
			"GET",
			`/api/servers/${serverId}/members`
		);
		expect(forbidden.status).toBe(403);

		const activity = await t.request(
			owner,
			"GET",
			`/api/servers/${serverId}/activity`
		);
		const entries = (
			(await activity.json()) as {
				activity: { actor: { id: string } | null; type: string }[];
			}
		).activity;
		const acceptedEntry = entries.find((e) => e.type === "members.accepted");
		expect(acceptedEntry?.actor?.id).toBe(member.id);
	});

	itMongo("an unverified address cannot accept an invite", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const squatter = await createUser("member", { emailVerified: false });
		const server = await createGameServer(owner.id);
		const token = await invite(
			t,
			owner,
			server._id.toString(),
			squatter.email,
			["console.write"]
		);
		const res = await t.request(
			squatter,
			"POST",
			`/api/invites/${token}/accept`
		);
		expect(res.status).toBe(403);
		expect(
			((await res.json()) as { error: { message: string } }).error.message
		).toBe("Verify your email address to accept this invite");
		expect(await ServerMember.countDocuments({}).exec()).toBe(0);
	});

	itMongo("schedules alone cannot create or run privileged steps", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const member = await createUser("member");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		await ServerMember.create({
			invitedBy: owner.id,
			permissions: ["schedules"],
			serverId: server._id,
			userId: member.id,
		});
		const base = `/api/servers/${serverId}/schedules`;
		const command = {
			cron: "0 4 * * *",
			name: "Op me",
			steps: [{ command: "op attacker", type: "command" }],
		};
		const created = await t.request(member, "POST", base, command);
		expect(created.status).toBe(403);
		const harmless = await t.request(member, "POST", base, {
			...command,
			name: "Pause",
			steps: [{ seconds: 5, type: "wait" }],
		});
		expect(harmless.status).toBe(201);
		const { id: harmlessId } = (await harmless.json()) as { id: string };
		// Cannot swap privileged steps into an existing schedule either.
		const patched = await t.request(member, "PATCH", `${base}/${harmlessId}`, {
			steps: [{ action: "stop", type: "power" }],
		});
		expect(patched.status).toBe(403);

		const owned = await t.request(owner, "POST", base, command);
		expect(owned.status).toBe(201);
		const { id } = (await owned.json()) as { id: string };
		const run = await t.request(member, "POST", `${base}/${id}/run`);
		expect(run.status).toBe(403);
		const reenable = await t.request(member, "PATCH", `${base}/${id}`, {
			enabled: false,
		});
		expect(reenable.status).toBe(403);
		const listed = await t.request(member, "GET", base);
		expect(listed.status).toBe(200);
	});

	itMongo("rejects a different email with 403", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const other = await createUser("other");
		const server = await createGameServer(owner.id);
		const token = await invite(
			t,
			owner,
			server._id.toString(),
			"member@example.test",
			["files.read"]
		);
		const res = await t.request(other, "POST", `/api/invites/${token}/accept`);
		expect(res.status).toBe(403);
		expect(
			((await res.json()) as { error: { message: string } }).error.message
		).toBe("This invite was sent to a different email");
		expect(await ServerMember.countDocuments({}).exec()).toBe(0);
	});

	itMongo("expired and revoked invites answer 410", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const member = await createUser("member");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const token = await invite(t, owner, serverId, member.email, ["power"]);
		await ServerInvite.updateOne(
			{},
			{ $set: { expiresAt: new Date(Date.now() - 1000) } }
		).exec();
		const preview = await t.request(member, "GET", `/api/invites/${token}`);
		expect(preview.status).toBe(410);
		const accept = await t.request(
			member,
			"POST",
			`/api/invites/${token}/accept`
		);
		expect(accept.status).toBe(410);

		const second = await invite(t, owner, serverId, member.email, ["power"]);
		const { invites } = (await (
			await t.request(owner, "GET", `/api/servers/${serverId}/members`)
		).json()) as MembersResponse;
		expect(invites).toHaveLength(1);
		const revoke = await t.request(
			owner,
			"DELETE",
			`/api/servers/${serverId}/members/invites/${invites[0]?.id}`
		);
		expect(revoke.status).toBe(200);
		expect(
			(await t.request(member, "POST", `/api/invites/${second}/accept`)).status
		).toBe(410);
		const unknown = await t.request(
			member,
			"GET",
			`/api/invites/${"x".repeat(43)}`
		);
		expect(unknown.status).toBe(404);
	});

	itMongo("enforces permissions per route; strangers get 404", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const member = await createUser("member");
		const stranger = await createUser("stranger");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		await ServerMember.create({
			invitedBy: owner.id,
			permissions: ["files.read"],
			serverId: server._id,
			userId: member.id,
		});
		const write = await t.request(
			member,
			"PUT",
			`/api/servers/${serverId}/files/content`,
			{ content: "x", path: "server.properties" }
		);
		expect(write.status).toBe(403);
		expect(
			((await write.json()) as { error: { code: string } }).error.code
		).toBe("forbidden");
		// Read is allowed (fails later only because no agent is connected).
		const read = await t.request(
			member,
			"GET",
			`/api/servers/${serverId}/files?path=`
		);
		expect(read.status).toBe(503);
		expect(
			(await t.request(member, "DELETE", `/api/servers/${serverId}`)).status
		).toBe(403);
		expect(
			(
				await t.request(member, "POST", `/api/servers/${serverId}/power`, {
					action: "start",
				})
			).status
		).toBe(403);
		expect(
			(
				await t.request(member, "PATCH", `/api/servers/${serverId}`, {
					name: "Nope",
				})
			).status
		).toBe(403);
		expect(
			(await t.request(stranger, "GET", `/api/servers/${serverId}`)).status
		).toBe(404);
		expect(
			(
				await t.request(
					stranger,
					"PUT",
					`/api/servers/${serverId}/files/content`,
					{
						content: "x",
						path: "a",
					}
				)
			).status
		).toBe(404);
		const dto = (await (
			await t.request(member, "GET", `/api/servers/${serverId}`)
		).json()) as GameServerDto;
		expect(dto.access).toEqual({ permissions: ["files.read"], role: "member" });
		expect(dto.autoWake).toEqual({ enabled: true });
		expect(dto.pendingPlanId).toBeNull();
	});

	itMongo(
		"a member may edit only mod variable groups with `mods`",
		async () => {
			const t = createTestApp();
			const owner = await createUser("owner");
			const member = await createUser("member");
			const server = await createGameServer(owner.id, {
				gameId: "cs2",
				planId: "blaze",
			});
			const serverId = server._id.toString();
			await ServerMember.create({
				invitedBy: owner.id,
				permissions: ["mods"],
				serverId: server._id,
				userId: member.id,
			});
			const ok = await t.request(member, "PATCH", `/api/servers/${serverId}`, {
				variables: { CS2_HOST_WORKSHOP_MAP: "3070284539" },
			});
			expect(ok.status).toBe(200);
			const denied = await t.request(
				member,
				"PATCH",
				`/api/servers/${serverId}`,
				{
					variables: { CS2_SERVERNAME: "hijacked" },
				}
			);
			expect(denied.status).toBe(403);
		}
	);

	itMongo(
		"WebSocket: command needs console.write; removal sends access null and closes",
		async () => {
			const t = createTestApp();
			const owner = await createUser("owner");
			const member = await createUser("member");
			const server = await createGameServer(owner.id);
			const serverId = server._id.toString();
			const membership = await ServerMember.create({
				invitedBy: owner.id,
				permissions: ["files.read"],
				serverId: server._id,
				userId: member.id,
			});
			t.login(member);
			const http = Bun.serve({
				fetch: t.app.fetch,
				hostname: "127.0.0.1",
				port: 0,
				websocket,
			});
			try {
				const frames: ServerSocketMessage[] = [];
				const ws = new WebSocket(
					`ws://127.0.0.1:${http.port}/api/servers/${serverId}/ws`,
					{ headers: { [TEST_USER_HEADER]: member.id } } as unknown as string[]
				);
				const closed = new Promise<number>((resolve) =>
					ws.addEventListener("close", (event) => resolve(event.code))
				);
				ws.addEventListener("message", (event) =>
					frames.push(JSON.parse(String(event.data)))
				);
				await new Promise((resolve, reject) => {
					ws.addEventListener("open", resolve, { once: true });
					ws.addEventListener("error", reject, { once: true });
				});
				const waitFor = async (
					predicate: (f: ServerSocketMessage) => boolean
				) => {
					for (let i = 0; i < 100; i += 1) {
						const found = frames.find(predicate);
						if (found) {
							return found;
						}
						await Bun.sleep(20);
					}
					throw new Error("frame not received");
				};
				const init = await waitFor((f) => f.type === "init");
				expect(init.type === "init" && init.consoleLines).toEqual([]);
				expect(init.type === "init" && init.server.access?.role).toBe("member");

				// Console output is filtered without console.read.
				t.deps.bus.appendConsole(serverId, ["secret console line"]);
				ws.send(JSON.stringify({ command: "op me", type: "command" }));
				const error = await waitFor((f) => f.type === "error");
				expect(error.type === "error" && error.message).toBe(
					"You don't have the Run commands permission"
				);
				expect(frames.some((f) => f.type === "console")).toBe(false);

				// Removing the member revokes the socket.
				const res = await t.request(
					owner,
					"DELETE",
					`/api/servers/${serverId}/members/${membership._id.toString()}`
				);
				expect(res.status).toBe(200);
				const access = await waitFor((f) => f.type === "access");
				expect(access.type === "access" && access.access).toBeNull();
				expect(await closed).toBe(CLOSE_ACCESS_REMOVED);
			} finally {
				http.stop(true);
			}
		}
	);
});
