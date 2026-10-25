import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import type { GameServerDto } from "@alchemy/shared/api";
import { MongoClient } from "mongodb";

import { type RunningMongo, startMongo } from "../stack/mongo";
import {
	DEV_ADMIN_EMAIL,
	DEV_API_URL,
	DEV_DATA_DIR,
	DEV_MAIL_SINK_URL,
	DEV_MEMBER_EMAIL,
	DEV_WEB_URL,
} from "./config";
import {
	bunVersionProblem,
	envValues,
	isPlaceholder,
	mergeEnvText,
} from "./env-file";
import {
	type CredentialStore,
	fileCredentialStore,
	runSeed,
	SEED_CHANNEL_NAME,
	SEED_MEMBER_PERMISSIONS,
	SEED_SERVER_NAME,
	SEED_WAITLIST,
	type SeedPorts,
	type SeedSession,
	userExistsIn,
} from "./seed";
import { setupEnvFiles } from "./setup";
import {
	devApiValues,
	devNativeValues,
	devWebValues,
	missingSecrets,
	withDevAdmin,
} from "./stack";

/** Permission bits of a file mode, as octal text ("600"). */
const permissionBits = (mode: number): string => mode.toString(8).slice(-3);

const SCHEMA_KEYS = ["BETTER_AUTH_SECRET", "WAKER_TOKEN", "PORT"];

describe("env merge (bun run setup)", () => {
	test("a set value is never overwritten", () => {
		const merged = mergeEnvText(
			"BETTER_AUTH_SECRET=mine-and-long-enough-0123456789abcdef\n",
			{ BETTER_AUTH_SECRET: "generated" },
			SCHEMA_KEYS
		);
		expect(merged.filled).toEqual([]);
		expect(merged.kept).toEqual(["BETTER_AUTH_SECRET"]);
		expect(merged.text).toBe(
			"BETTER_AUTH_SECRET=mine-and-long-enough-0123456789abcdef\n"
		);
	});

	test("empty and change-me placeholders are filled in place", () => {
		const merged = mergeEnvText(
			"PORT=3000\nBETTER_AUTH_SECRET=change-me-to-a-random-string-of-32-chars\nWAKER_TOKEN=\n",
			{ BETTER_AUTH_SECRET: "a".repeat(64), WAKER_TOKEN: "b".repeat(64) },
			SCHEMA_KEYS
		);
		expect(merged.filled).toEqual(["BETTER_AUTH_SECRET", "WAKER_TOKEN"]);
		expect(merged.text).toBe(
			`PORT=3000\nBETTER_AUTH_SECRET=${"a".repeat(64)}\nWAKER_TOKEN=${"b".repeat(64)}\n`
		);
	});

	test("a commented-out key is enabled in place; a missing one is appended", () => {
		const merged = mergeEnvText(
			"# Wake-on-connect\n# WAKER_TOKEN=\nPORT=3000\n",
			{ BETTER_AUTH_SECRET: "s", WAKER_TOKEN: "w" },
			SCHEMA_KEYS
		);
		expect(merged.text).toBe(
			"# Wake-on-connect\nWAKER_TOKEN=w\nPORT=3000\nBETTER_AUTH_SECRET=s\n"
		);
	});

	test("only keys the app's .env.schema declares are written", () => {
		const merged = mergeEnvText("", { NOT_DECLARED: "x" }, SCHEMA_KEYS);
		expect(merged.filled).toEqual([]);
		expect(merged.text).toBe("");
	});

	test("values parse with quotes and inline comments", () => {
		const values = envValues(
			'A="quoted value"\nB=plain # note\n# C=commented\nD=\n'
		);
		expect(values.get("A")).toBe("quoted value");
		expect(values.get("B")).toBe("plain");
		expect(values.has("C")).toBe(false);
		expect(values.get("D")).toBe("");
		expect(isPlaceholder("Change-Me-please")).toBe(true);
		expect(isPlaceholder("  ")).toBe(true);
		expect(isPlaceholder("real")).toBe(false);
	});

	test("the Bun version must equal packageManager", () => {
		expect(bunVersionProblem("1.4.2", "bun@1.4.2")).toBeNull();
		expect(bunVersionProblem("1.4.1", "bun@1.4.2")).toContain("Bun 1.4.2");
		expect(bunVersionProblem("1.4.2", undefined)).toContain("packageManager");
	});
});

describe("setupEnvFiles", () => {
	let root = "";

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "dev-setup-"));
		await mkdir(join(root, "apps/server"), { recursive: true });
		await mkdir(join(root, "apps/web"), { recursive: true });
		await mkdir(join(root, "apps/native"), { recursive: true });
		await writeFile(
			join(root, "apps/server/.env.schema"),
			"# @type=string(minLength=32)\nBETTER_AUTH_SECRET=\n# @optional\nWAKER_TOKEN=\nPORT=3000\n"
		);
		await writeFile(
			join(root, "apps/server/.env.example"),
			"PORT=3000\nBETTER_AUTH_SECRET=change-me-to-a-random-string-of-32-chars\n# WAKER_TOKEN=\n"
		);
		await writeFile(
			join(root, "apps/web/.env.example"),
			"NEXT_PUBLIC_SERVER_URL=http://localhost:3000\n"
		);
		// apps/native: a developer's own .env and no example.
		await writeFile(
			join(root, "apps/native/.env"),
			"EXPO_PUBLIC_SERVER_URL=http://192.168.1.9:3000\n"
		);
	});

	afterAll(async () => {
		await rm(root, { force: true, recursive: true });
	});

	test("a dry run writes nothing", async () => {
		const reports = setupEnvFiles(root, { dryRun: true });
		expect(reports.find((r) => r.app === "apps/server")?.copied).toBe(true);
		await expect(stat(join(root, "apps/server/.env"))).rejects.toThrow();
	});

	test("copies examples, generates the server secrets, keeps existing files", async () => {
		let n = 0;
		const secret = () => {
			n += 1;
			return `${n}`.padStart(64, "0");
		};
		const reports = setupEnvFiles(root, { secret });
		const server = reports.find((r) => r.app === "apps/server");
		expect(server).toMatchObject({
			copied: true,
			filled: ["BETTER_AUTH_SECRET", "WAKER_TOKEN"],
		});
		const text = await readFile(join(root, "apps/server/.env"), "utf8");
		expect(envValues(text).get("BETTER_AUTH_SECRET")).toBe(
			"1".padStart(64, "0")
		);
		expect(envValues(text).get("WAKER_TOKEN")).toBe("2".padStart(64, "0"));
		expect(
			permissionBits((await stat(join(root, "apps/server/.env"))).mode)
		).toBe("600");
		expect(reports.find((r) => r.app === "apps/web")?.copied).toBe(true);
		expect(await readFile(join(root, "apps/native/.env"), "utf8")).toBe(
			"EXPO_PUBLIC_SERVER_URL=http://192.168.1.9:3000\n"
		);
	});

	test("a second run changes nothing", async () => {
		const before = await readFile(join(root, "apps/server/.env"), "utf8");
		const reports = setupEnvFiles(root, { secret: () => "x".repeat(64) });
		expect(reports.find((r) => r.app === "apps/server")).toMatchObject({
			copied: false,
			filled: [],
			kept: ["BETTER_AUTH_SECRET", "WAKER_TOKEN"],
		});
		expect(await readFile(join(root, "apps/server/.env"), "utf8")).toBe(before);
	});

	test("an app without .env or .env.example is skipped", () => {
		const reports = setupEnvFiles(join(root, "nowhere"));
		expect(reports.every((r) => r.skipped !== null)).toBe(true);
	});
});

describe("dev stack env", () => {
	test("local driver, billing off, mail sink on, e2e test routes off", () => {
		const values = devApiValues({ databaseUrl: "mongodb://127.0.0.1:1/dev" });
		expect(values).toMatchObject({
			BETTER_AUTH_URL: DEV_API_URL,
			BILLING_MODE: "disabled",
			CORS_ORIGIN: DEV_WEB_URL,
			DATABASE_URL: "mongodb://127.0.0.1:1/dev",
			E2E_MAIL_SINK_URL: `${DEV_MAIL_SINK_URL}/`,
			E2E_TEST_ROUTES: "",
			LOCAL_DATA_ROOT: DEV_DATA_DIR,
			PORT: "3000",
			PROVISIONER_DRIVER: "local",
		});
		expect(values.NODE_ENV).not.toBe("production");
		expect(values.BETTER_AUTH_SECRET).toBeUndefined();
		expect(devWebValues()).toMatchObject({
			NEXT_PUBLIC_SERVER_URL: DEV_API_URL,
			PORT: "3001",
		});
	});

	test("the seeded admin joins existing ADMIN_EMAILS once", () => {
		expect(withDevAdmin(undefined)).toBe(DEV_ADMIN_EMAIL);
		expect(withDevAdmin("ops@example.com, dev@alchemy.localhost")).toBe(
			`ops@example.com,${DEV_ADMIN_EMAIL}`
		);
		expect(withDevAdmin("ops@example.com")).toBe(
			`ops@example.com,${DEV_ADMIN_EMAIL}`
		);
	});

	test("native keeps a developer's LAN address", () => {
		expect(devNativeValues({}).EXPO_PUBLIC_SERVER_URL).toBe(DEV_API_URL);
		expect(
			devNativeValues({ EXPO_PUBLIC_SERVER_URL: "http://10.0.0.2:3000" })
				.EXPO_PUBLIC_SERVER_URL
		).toBe("http://10.0.0.2:3000");
	});

	test("refuses to start without the setup secrets", () => {
		expect(missingSecrets(new Map(), {})).toEqual(["BETTER_AUTH_SECRET"]);
		expect(
			missingSecrets(
				new Map([["BETTER_AUTH_SECRET", "change-me-to-a-random-string"]]),
				{}
			)
		).toEqual(["BETTER_AUTH_SECRET"]);
		expect(
			missingSecrets(new Map([["BETTER_AUTH_SECRET", "a".repeat(64)]]), {})
		).toEqual([]);
		expect(
			missingSecrets(new Map(), { BETTER_AUTH_SECRET: "b".repeat(64) })
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Seed idempotency: an in-memory product behind the seed's ports
// ---------------------------------------------------------------------------

interface FakeState {
	channels: { name: string; serverId: string }[];
	invites: {
		email: string;
		id: string;
		permissions: string[];
		serverId: string;
		status: string;
		token: string;
	}[];
	members: {
		email: string;
		id: string;
		permissions: string[];
		serverId: string;
	}[];
	servers: GameServerDto[];
	signIns: string[];
	users: Map<string, string>;
	waitlist: Set<string>;
}

function fakeServer(id: string, name: string): GameServerDto {
	return {
		agentConnected: true,
		id,
		name,
		powerState: "running",
		status: "active",
	} as GameServerDto;
}

/** Resolve after the synchronous fake has applied its change. */
const resolved = <T>(value: T): Promise<T> => Promise.resolve(value);
const resolvedVoid = (): Promise<void> => Promise.resolve();

function fakePorts(state: FakeState): SeedPorts {
	let ids = 0;
	const nextId = (prefix: string): string => {
		ids += 1;
		return `${prefix}${ids}`;
	};
	const session = (email: string): SeedSession => ({
		acceptInvite(token) {
			const invite = state.invites.find(
				(i) => i.token === token && i.status === "pending"
			);
			if (!invite || invite.email !== email) {
				return Promise.reject(new Error("invite not found"));
			}
			invite.status = "accepted";
			state.members.push({
				email,
				id: nextId("m"),
				permissions: invite.permissions,
				serverId: invite.serverId,
			});
			return resolvedVoid();
		},
		channels: (serverId) =>
			resolved(
				state.channels
					.filter((c) => c.serverId === serverId)
					.map((c, index) => ({ id: String(index), name: c.name }))
			),
		createEmailChannel(serverId) {
			state.channels.push({ name: SEED_CHANNEL_NAME, serverId });
			return resolvedVoid();
		},
		createServer(name) {
			const server = fakeServer(nextId("s"), name);
			state.servers.push(server);
			return resolved(server);
		},
		invite(serverId, inviteEmail, permissions) {
			const id = nextId("i");
			const token = `t-${id}`;
			state.invites.push({
				email: inviteEmail,
				id,
				permissions: [...permissions],
				serverId,
				status: "pending",
				token,
			});
			return resolved(`${DEV_WEB_URL}/invite/${token}`);
		},
		members: (serverId) =>
			resolved({
				invites: state.invites.filter((i) => i.serverId === serverId),
				members: state.members.filter((m) => m.serverId === serverId),
			}),
		power(serverId) {
			const server = state.servers.find((s) => s.id === serverId);
			if (server) {
				server.powerState = "stopped";
			}
			return resolvedVoid();
		},
		revokeInvite(_serverId, inviteId) {
			const invite = state.invites.find((i) => i.id === inviteId);
			if (invite) {
				invite.status = "revoked";
			}
			return resolvedVoid();
		},
		server: (serverId) =>
			resolved(state.servers.find((s) => s.id === serverId) ?? null),
		servers: () => resolved(state.servers),
		updateMember(_serverId, memberId, permissions) {
			const member = state.members.find((m) => m.id === memberId);
			if (member) {
				member.permissions = [...permissions];
			}
			return resolvedVoid();
		},
	});
	return {
		createAccount(account, password) {
			state.users.set(account.email, password);
			return resolved(session(account.email));
		},
		joinWaitlist(input) {
			state.waitlist.add(`${input.email}:${input.location}`);
			return resolvedVoid();
		},
		signIn(email, password) {
			if (state.users.get(email) !== password) {
				return Promise.reject(new Error("invalid password"));
			}
			state.signIns.push(email);
			return resolved(session(email));
		},
		userExists: (email) => resolved(state.users.has(email)),
		async waitFor(label, fn) {
			if (!(await fn())) {
				throw new Error(`fake ${label} never held`);
			}
		},
	};
}

function memoryStore(): CredentialStore & { data: Record<string, string> } {
	const store = {
		data: {} as Record<string, string>,
		load: () => ({ ...store.data }),
		save(credentials: Record<string, string>) {
			store.data = { ...credentials };
		},
	};
	return store;
}

function emptyState(): FakeState {
	return {
		channels: [],
		invites: [],
		members: [],
		servers: [],
		signIns: [],
		users: new Map(),
		waitlist: new Set(),
	};
}

describe("seed", () => {
	test("is idempotent: a second run creates nothing and prints no password", async () => {
		const state = emptyState();
		const store = memoryStore();
		let n = 0;
		const first = await runSeed(fakePorts(state), store, () => {
			n += 1;
			return `pw-${n}`;
		});
		expect(first.created.map((c) => c.email)).toEqual([
			DEV_ADMIN_EMAIL,
			DEV_MEMBER_EMAIL,
		]);
		expect(first.serverCreated).toBe(true);
		expect(state.servers).toHaveLength(1);
		expect(state.servers[0]).toMatchObject({
			name: SEED_SERVER_NAME,
			powerState: "stopped",
		});
		expect(state.members).toEqual([
			expect.objectContaining({
				email: DEV_MEMBER_EMAIL,
				permissions: [...SEED_MEMBER_PERMISSIONS],
			}),
		]);
		expect(state.channels).toHaveLength(1);
		expect(state.waitlist).toEqual(
			new Set([`${SEED_WAITLIST.email}:${SEED_WAITLIST.location}`])
		);
		expect(store.data).toEqual({
			[DEV_ADMIN_EMAIL]: "pw-1",
			[DEV_MEMBER_EMAIL]: "pw-2",
		});

		const second = await runSeed(fakePorts(state), store, () => "never-used");
		expect(second.created).toEqual([]);
		expect(second.serverCreated).toBe(false);
		expect(second.serverId).toBe(first.serverId);
		expect(state.servers).toHaveLength(1);
		expect(state.members).toHaveLength(1);
		expect(state.invites).toHaveLength(1);
		expect(state.channels).toHaveLength(1);
		expect(state.signIns).toEqual([DEV_ADMIN_EMAIL, DEV_MEMBER_EMAIL]);
	});

	test("repairs drift: changed permissions and a dangling invite", async () => {
		const state = emptyState();
		const store = memoryStore();
		await runSeed(fakePorts(state), store);
		const [member] = state.members;
		if (!member) {
			throw new Error("member not seeded");
		}
		member.permissions = ["console.read"];
		await runSeed(fakePorts(state), store);
		expect(member.permissions).toEqual([...SEED_MEMBER_PERMISSIONS]);

		state.members.length = 0;
		const serverId = state.servers[0]?.id ?? "";
		state.invites.push({
			email: DEV_MEMBER_EMAIL,
			id: "dangling",
			permissions: ["power"],
			serverId,
			status: "pending",
			token: "old",
		});
		await runSeed(fakePorts(state), store);
		expect(state.invites.find((i) => i.id === "dangling")?.status).toBe(
			"revoked"
		);
		expect(state.members).toHaveLength(1);
	});

	test("an existing account without stored credentials fails with a way out", async () => {
		const state = emptyState();
		state.users.set(DEV_ADMIN_EMAIL, "unknown");
		await expect(runSeed(fakePorts(state), memoryStore())).rejects.toThrow(
			"Forgot password"
		);
	});

	test("the credential file is written with mode 0600", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dev-creds-"));
		try {
			const store = fileCredentialStore(join(dir, "nested", "creds.json"));
			expect(store.load()).toEqual({});
			store.save({ [DEV_ADMIN_EMAIL]: "pw" });
			expect(store.load()).toEqual({ [DEV_ADMIN_EMAIL]: "pw" });
			expect(
				permissionBits((await stat(join(dir, "nested", "creds.json"))).mode)
			).toBe("600");
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});
});

describe("seed against the e2e mongod", () => {
	let mongo: RunningMongo | null = null;
	let parent = "";

	beforeAll(async () => {
		parent = await mkdtemp(join(tmpdir(), "dev-seed-mongo-"));
		try {
			mongo = await startMongo(parent, new PassThrough());
		} catch (error) {
			if (process.env.REQUIRE_MONGO === "1") {
				throw error;
			}
			process.stdout.write(
				`MongoDB unavailable, skipping the seed lookup test: ${String(error)}\n`
			);
		}
	});

	afterAll(async () => {
		await mongo?.stop();
		await rm(parent, { force: true, recursive: true });
	});

	test("userExistsIn keys on the Better Auth user collection", async () => {
		if (!mongo) {
			return;
		}
		expect(await userExistsIn(mongo.uri, DEV_ADMIN_EMAIL)).toBe(false);
		const client = await MongoClient.connect(mongo.uri);
		try {
			await client
				.db()
				.collection("user")
				.insertOne({ email: DEV_ADMIN_EMAIL, name: "Dev Admin" });
		} finally {
			await client.close();
		}
		expect(await userExistsIn(mongo.uri, DEV_ADMIN_EMAIL)).toBe(true);
		expect(await userExistsIn(mongo.uri, "DEV@alchemy.localhost")).toBe(true);
		expect(await userExistsIn(mongo.uri, DEV_MEMBER_EMAIL)).toBe(false);
	});

	test("a persistent dbPath keeps data across restarts", async () => {
		if (!mongo) {
			return;
		}
		const dbPath = join(parent, "persistent");
		const first = await startMongo(parent, new PassThrough(), {
			database: "alchemy-dev",
			dbPath,
		});
		expect(first.uri).toEndWith("/alchemy-dev");
		const client = await MongoClient.connect(first.uri);
		await client.db().collection("user").insertOne({ email: DEV_ADMIN_EMAIL });
		await client.close();
		await first.stop();
		const second = await startMongo(parent, new PassThrough(), {
			database: "alchemy-dev",
			dbPath,
		});
		try {
			expect(await userExistsIn(second.uri, DEV_ADMIN_EMAIL)).toBe(true);
		} finally {
			await second.stop();
		}
	});
});
