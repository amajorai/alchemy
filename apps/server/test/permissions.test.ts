import { describe, expect, test } from "bun:test";
import type { GameServerDto, ServerSocketMessage } from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import {
	AI_TOOL_PERMISSIONS,
	accessFor,
	GRANTABLE_PERMISSIONS,
	OWNER_ACCESS,
	PERMISSIONS,
	type Permission,
	type ServerAccess,
} from "@alchemy/shared/permissions";

import { ApiHttpError } from "../src/lib/errors";
import { disabledCapabilities, filterToolsByAccess } from "../src/routes/ai";
import { assertCanUpdate } from "../src/routes/servers";
import { filterFrame } from "../src/routes/socket";
import {
	accessForUser,
	assertPermission,
	satisfies,
} from "../src/services/access";

const OWNER = "owner-1";
const MEMBER = "member-1";
const server = { status: "active" as const, userId: OWNER };

const member = (...granted: Permission[]): ServerAccess =>
	accessFor("member", granted);

describe("accessForUser", () => {
	test("owner holds every permission, including owner-only ones", () => {
		const access = accessForUser(server, null, OWNER);
		expect(access).toEqual(OWNER_ACCESS);
		for (const permission of PERMISSIONS) {
			expect(satisfies(access as ServerAccess, permission)).toBe(true);
		}
		expect(satisfies(access as ServerAccess, "owner")).toBe(true);
	});

	test("members hold their normalized grants; owner-only never", () => {
		const access = accessForUser(
			server,
			{
				permissions: ["files.write", "billing", "delete", "bogus"],
				userId: MEMBER,
			},
			MEMBER
		);
		expect(access).toEqual({
			permissions: ["files.read", "files.write"],
			role: "member",
		});
		expect(satisfies(access as ServerAccess, "billing")).toBe(false);
		expect(satisfies(access as ServerAccess, "delete")).toBe(false);
		expect(satisfies(access as ServerAccess, "owner")).toBe(false);
	});

	test("strangers, mismatched rows and deleted servers get nothing", () => {
		expect(accessForUser(server, null, "stranger")).toBeNull();
		expect(
			accessForUser(server, { permissions: ["power"], userId: MEMBER }, "x")
		).toBeNull();
		expect(
			accessForUser({ status: "deleted", userId: OWNER }, null, OWNER)
		).toBeNull();
	});

	test("permission matrix: each grant unlocks exactly itself (+ implied)", () => {
		for (const granted of GRANTABLE_PERMISSIONS) {
			const access = member(granted);
			for (const permission of PERMISSIONS) {
				const expected = access.permissions.includes(permission);
				expect(satisfies(access, permission)).toBe(expected);
				if (expected) {
					expect(() => assertPermission(access, permission)).not.toThrow();
				} else {
					expect(() => assertPermission(access, permission)).toThrow(
						ApiHttpError
					);
				}
			}
		}
	});
});

describe("socket frame filtering", () => {
	const dto = { access: OWNER_ACCESS, id: "s1" } as unknown as GameServerDto;
	const frames: ServerSocketMessage[] = [
		{ lines: ["a"], type: "console" },
		{
			players: {
				fetchedAt: 0,
				max: 10,
				online: 0,
				players: [],
				source: "rcon",
				supported: true,
			},
			type: "players",
		},
		{ server: dto, type: "server" },
		{
			backup: {
				createdAt: 0,
				id: "b",
				name: "b",
				sizeBytes: 0,
				status: "ready",
			},
			type: "backup",
		},
		{ jobId: "j", logAppend: "", status: "running", type: "job" },
	];

	test("filters by permission and re-maps server access", () => {
		const viewer = member("files.read");
		const kept = frames
			.map((frame) => filterFrame(frame, viewer))
			.filter(Boolean) as ServerSocketMessage[];
		expect(kept.map((f) => f.type)).toEqual(["server", "backup", "job"]);
		const serverFrame = kept[0] as Extract<
			ServerSocketMessage,
			{ type: "server" }
		>;
		expect(serverFrame.server.access).toEqual(viewer);
		const operator = member("players");
		expect(
			frames.map((f) => filterFrame(f, operator)?.type).filter(Boolean)
		).toEqual(["console", "players", "server", "backup", "job"]);
	});

	test("init scrollback is emptied without console.read", () => {
		const init: ServerSocketMessage = {
			consoleLines: ["secret"],
			server: dto,
			stats: null,
			type: "init",
		};
		const filtered = filterFrame(init, member("files.read"));
		expect(filtered?.type === "init" && filtered.consoleLines).toEqual([]);
		const allowed = filterFrame(init, member("console.read"));
		expect(allowed?.type === "init" && allowed.consoleLines).toEqual([
			"secret",
		]);
	});
});

describe("AI tool filtering", () => {
	const tools = Object.fromEntries(
		[...Object.keys(AI_TOOL_PERMISSIONS), "undeclaredTool"].map((name) => [
			name,
			{ name },
		])
	);

	test("owners get every declared tool; undeclared tools are dropped", () => {
		const filtered = filterToolsByAccess(tools, OWNER_ACCESS);
		expect(Object.keys(filtered).sort()).toEqual(
			Object.keys(AI_TOOL_PERMISSIONS).sort()
		);
		expect(disabledCapabilities(OWNER_ACCESS)).toEqual([]);
	});

	test("members only get tools their permissions allow", () => {
		const access = member("console.read");
		expect(Object.keys(filterToolsByAccess(tools, access)).sort()).toEqual([
			"getStats",
			"readConsole",
			"readCrashIncident",
		]);
		expect(disabledCapabilities(access)).toContain("Run commands");
		const writer = member("files.write");
		expect(Object.keys(filterToolsByAccess(tools, writer)).sort()).toEqual([
			"listFiles",
			"readFile",
			"searchFiles",
			"writeFile",
		]);
	});
});

describe("PATCH permission split", () => {
	const { cs2 } = GAMES;

	test("settings allows everything", () => {
		expect(() =>
			assertCanUpdate(member("settings"), cs2, { name: "New name" })
		).not.toThrow();
	});

	test("mods allows only workshop/modpack variables", () => {
		const mods = member("mods");
		expect(() =>
			assertCanUpdate(mods, cs2, {
				variables: { CS2_HOST_WORKSHOP_COLLECTION: "123" },
			})
		).not.toThrow();
		expect(() =>
			assertCanUpdate(mods, cs2, { variables: { CS2_SERVERNAME: "x" } })
		).toThrow(ApiHttpError);
		expect(() =>
			assertCanUpdate(mods, cs2, {
				autoWake: { enabled: false },
				variables: { CS2_HOST_WORKSHOP_MAP: "1" },
			})
		).toThrow(ApiHttpError);
		expect(() =>
			assertCanUpdate(member("console.read"), cs2, {
				variables: { CS2_HOST_WORKSHOP_MAP: "1" },
			})
		).toThrow(ApiHttpError);
	});
});
