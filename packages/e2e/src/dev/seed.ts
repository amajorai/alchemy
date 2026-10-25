/**
 * `bun run seed` (M17): idempotent demo data for the running dev stack
 * (`bun run dev:stack`), keyed on fixed emails, so it can be re-run at any
 * time:
 *
 * - admin `dev@alchemy.localhost` (in the dev stack's ADMIN_EMAILS);
 * - member `member@alchemy.localhost`;
 * - one stopped Minecraft Java server `dev-minecraft` owned by the admin,
 *   with the member holding `console.read` and `power`;
 * - an email notification channel "Dev inbox" on that server (its emails
 *   land in the dev inbox);
 * - a waitlist entry for a coming-soon region.
 *
 * Everything goes through the product's own API (sign-up with consent and
 * email verification through the dev inbox, server creation through the
 * provisioner, invites), so the data is exactly what a real user would
 * produce. Passwords are generated, printed once, and kept in
 * `.dev/seed-credentials.json` (mode 0600) so a re-run can sign in.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
	CreateServerResponseSchema,
	type GameServerDto,
	GameServerDtoSchema,
	NotificationChannelsResponseSchema,
} from "@alchemy/shared/api";
import { LegalIndexDtoSchema } from "@alchemy/shared/legal";
import {
	CreateInviteResponseSchema,
	type GrantablePermission,
	MembersResponseSchema,
} from "@alchemy/shared/permissions";
import { MongoClient } from "mongodb";
import { z } from "zod";

import {
	DEV_ADMIN_EMAIL,
	DEV_API_URL,
	DEV_CREDENTIALS_PATH,
	DEV_MAIL_SINK_URL,
	DEV_MEMBER_EMAIL,
	DEV_WAITLIST_EMAIL,
	DEV_WEB_URL,
} from "./config";

export const SEED_SERVER_NAME = "dev-minecraft";
export const SEED_CHANNEL_NAME = "Dev inbox";
export const SEED_MEMBER_PERMISSIONS: readonly GrantablePermission[] = [
	"console.read",
	"power",
];
/** A coming-soon region, so the entry is valid without any capacity state. */
export const SEED_WAITLIST = {
	email: DEV_WAITLIST_EMAIL,
	location: "ash",
	reason: "region_coming_soon",
} as const;

export interface SeedAccount {
	email: string;
	name: string;
}

export const SEED_ACCOUNTS = {
	admin: { email: DEV_ADMIN_EMAIL, name: "Dev Admin" },
	member: { email: DEV_MEMBER_EMAIL, name: "Dev Member" },
} as const satisfies Record<string, SeedAccount>;

const SERVER_READY_TIMEOUT_MS = 180_000;
const MAIL_TIMEOUT_MS = 30_000;
const POLL_MS = 500;
const VERIFY_LINK = /https?:\/\/[^\s"<>]+\/api\/auth\/verify-email\?[^\s"<>]+/;
const MAX_AGE_ZERO = /max-age=0/i;
const INVITE_TOKEN = /\/invite\/([^/?#]+)/;

/** A signed-in API session (one per account). */
export interface SeedSession {
	acceptInvite: (token: string) => Promise<void>;
	channels: (
		serverId: string
	) => Promise<{ id: string; name: string | null }[]>;
	createEmailChannel: (serverId: string, target: string) => Promise<void>;
	createServer: (name: string) => Promise<GameServerDto>;
	invite: (
		serverId: string,
		email: string,
		permissions: readonly GrantablePermission[]
	) => Promise<string>;
	members: (serverId: string) => Promise<{
		invites: { email: string; id: string; status: string }[];
		members: { email: string; id: string; permissions: string[] }[];
	}>;
	power: (serverId: string, action: "stop") => Promise<void>;
	revokeInvite: (serverId: string, inviteId: string) => Promise<void>;
	server: (serverId: string) => Promise<GameServerDto | null>;
	servers: () => Promise<GameServerDto[]>;
	updateMember: (
		serverId: string,
		memberId: string,
		permissions: readonly GrantablePermission[]
	) => Promise<void>;
}

/** What the seed needs from the stack; faked in the tests. */
export interface SeedPorts {
	/** Sign up (with consent) and verify the address; returns the session. */
	createAccount: (
		account: SeedAccount,
		password: string
	) => Promise<SeedSession>;
	joinWaitlist: (input: typeof SEED_WAITLIST) => Promise<void>;
	signIn: (email: string, password: string) => Promise<SeedSession>;
	userExists: (email: string) => Promise<boolean>;
	/** Poll `fn` until it holds (deadline-based). */
	waitFor: (
		label: string,
		fn: () => Promise<boolean>,
		timeoutMs: number
	) => Promise<void>;
}

export interface CredentialStore {
	load: () => Record<string, string>;
	save: (credentials: Record<string, string>) => void;
}

export interface SeedReport {
	/** Accounts created by this run, with their password (shown once). */
	created: { email: string; password: string }[];
	serverCreated: boolean;
	serverId: string;
	steps: string[];
}

export function generatePassword(): string {
	return randomBytes(18).toString("base64url");
}

async function ensureAccount(
	ports: SeedPorts,
	store: CredentialStore,
	account: SeedAccount,
	report: SeedReport,
	newPassword: () => string
): Promise<SeedSession> {
	const credentials = store.load();
	const stored = credentials[account.email];
	if (await ports.userExists(account.email)) {
		if (!stored) {
			throw new Error(
				`${account.email} already exists but its password is not in ${DEV_CREDENTIALS_PATH}; reset it with "Forgot password" (the email lands in the dev inbox) and add it there, or stop the stack and delete .dev/mongo to start over`
			);
		}
		report.steps.push(`account ${account.email}: exists`);
		return await ports.signIn(account.email, stored);
	}
	const password = stored ?? newPassword();
	const session = await ports.createAccount(account, password);
	store.save({ ...store.load(), [account.email]: password });
	report.created.push({ email: account.email, password });
	report.steps.push(`account ${account.email}: created`);
	return session;
}

const isRunning = (server: GameServerDto | null): boolean =>
	server?.status === "active" &&
	server.agentConnected &&
	server.powerState === "running";

const isLive = (server: GameServerDto): boolean =>
	server.name === SEED_SERVER_NAME &&
	server.status !== "deleted" &&
	server.status !== "deleting";

async function ensureServer(
	ports: SeedPorts,
	admin: SeedSession,
	report: SeedReport
): Promise<string> {
	const existing = (await admin.servers()).find(isLive);
	if (existing) {
		report.steps.push(
			`server ${SEED_SERVER_NAME}: exists (${existing.status})`
		);
		return existing.id;
	}
	const created = await admin.createServer(SEED_SERVER_NAME);
	report.serverCreated = true;
	await ports.waitFor(
		`${SEED_SERVER_NAME} running`,
		async () => isRunning(await admin.server(created.id)),
		SERVER_READY_TIMEOUT_MS
	);
	await admin.power(created.id, "stop");
	await ports.waitFor(
		`${SEED_SERVER_NAME} stopped`,
		async () => (await admin.server(created.id))?.powerState === "stopped",
		SERVER_READY_TIMEOUT_MS
	);
	report.steps.push(`server ${SEED_SERVER_NAME}: created and stopped`);
	return created.id;
}

const samePermissions = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && [...a].sort().join() === [...b].sort().join();

async function ensureMember(
	admin: SeedSession,
	member: SeedSession,
	serverId: string,
	report: SeedReport
): Promise<void> {
	const { invites, members } = await admin.members(serverId);
	const current = members.find(
		(entry) => entry.email.toLowerCase() === DEV_MEMBER_EMAIL
	);
	if (current) {
		if (samePermissions(current.permissions, SEED_MEMBER_PERMISSIONS)) {
			report.steps.push("membership: exists");
		} else {
			await admin.updateMember(serverId, current.id, SEED_MEMBER_PERMISSIONS);
			report.steps.push("membership: permissions reset");
		}
		return;
	}
	// A run that died between invite and accept leaves a pending invite.
	for (const invite of invites) {
		if (
			invite.status === "pending" &&
			invite.email.toLowerCase() === DEV_MEMBER_EMAIL
		) {
			await admin.revokeInvite(serverId, invite.id);
		}
	}
	const url = await admin.invite(
		serverId,
		DEV_MEMBER_EMAIL,
		SEED_MEMBER_PERMISSIONS
	);
	const token = INVITE_TOKEN.exec(url)?.[1];
	if (!token) {
		throw new Error(`unexpected invite URL ${url}`);
	}
	await member.acceptInvite(decodeURIComponent(token));
	report.steps.push("membership: invited and accepted");
}

async function ensureChannel(
	admin: SeedSession,
	serverId: string,
	report: SeedReport
): Promise<void> {
	const channels = await admin.channels(serverId);
	if (channels.some((channel) => channel.name === SEED_CHANNEL_NAME)) {
		report.steps.push(`channel "${SEED_CHANNEL_NAME}": exists`);
		return;
	}
	await admin.createEmailChannel(serverId, DEV_ADMIN_EMAIL);
	report.steps.push(`channel "${SEED_CHANNEL_NAME}": created`);
}

/** The whole seed; every step checks before it writes. */
export async function runSeed(
	ports: SeedPorts,
	store: CredentialStore,
	newPassword: () => string = generatePassword
): Promise<SeedReport> {
	const report: SeedReport = {
		created: [],
		serverCreated: false,
		serverId: "",
		steps: [],
	};
	const admin = await ensureAccount(
		ports,
		store,
		SEED_ACCOUNTS.admin,
		report,
		newPassword
	);
	const member = await ensureAccount(
		ports,
		store,
		SEED_ACCOUNTS.member,
		report,
		newPassword
	);
	report.serverId = await ensureServer(ports, admin, report);
	await ensureMember(admin, member, report.serverId, report);
	await ensureChannel(admin, report.serverId, report);
	await ports.joinWaitlist(SEED_WAITLIST);
	report.steps.push(`waitlist ${SEED_WAITLIST.email}: joined (idempotent)`);
	return report;
}

// ---------------------------------------------------------------------------
// The real ports: HTTP against the dev API, the dev inbox and the database
// ---------------------------------------------------------------------------

const StackInfoSchema = z.object({ databaseUrl: z.string() });
const MailsSchema = z.array(z.object({ text: z.string().optional() }));
const OkSchema = z.unknown();

class HttpError extends Error {
	readonly status: number;

	constructor(method: string, path: string, status: number, body: string) {
		super(`${method} ${path} answered ${status}: ${body.slice(0, 400)}`);
		this.status = status;
	}
}

/** A fetch client with a cookie jar and the web app's Origin (Better Auth CSRF). */
class CookieClient {
	private readonly cookies = new Map<string, string>();

	private remember(response: Response): void {
		for (const header of response.headers.getSetCookie()) {
			const [pair = ""] = header.split(";");
			const eq = pair.indexOf("=");
			if (eq <= 0) {
				continue;
			}
			const name = pair.slice(0, eq).trim();
			const value = pair.slice(eq + 1).trim();
			if (value === "" || MAX_AGE_ZERO.test(header)) {
				this.cookies.delete(name);
			} else {
				this.cookies.set(name, value);
			}
		}
	}

	async request(url: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("Origin", DEV_WEB_URL);
		if (this.cookies.size > 0) {
			headers.set(
				"Cookie",
				[...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ")
			);
		}
		const response = await fetch(url, { ...init, headers, redirect: "manual" });
		this.remember(response);
		return response;
	}

	async json<T>(
		schema: z.ZodType<T>,
		method: string,
		path: string,
		body?: unknown
	): Promise<T> {
		const response = await this.request(`${DEV_API_URL}${path}`, {
			body: body === undefined ? undefined : JSON.stringify(body),
			headers: body === undefined ? {} : { "Content-Type": "application/json" },
			method,
		});
		const text = await response.text();
		if (!response.ok) {
			throw new HttpError(method, path, response.status, text);
		}
		return schema.parse(text ? JSON.parse(text) : null);
	}
}

function httpSession(client: CookieClient): SeedSession {
	const s = (id: string) => `/api/servers/${encodeURIComponent(id)}`;
	return {
		async acceptInvite(token) {
			await client.json(
				OkSchema,
				"POST",
				`/api/invites/${encodeURIComponent(token)}/accept`,
				{}
			);
		},
		async channels(serverId) {
			const { channels } = await client.json(
				NotificationChannelsResponseSchema,
				"GET",
				`${s(serverId)}/notifications`
			);
			return channels;
		},
		async createEmailChannel(serverId, target) {
			await client.json(OkSchema, "POST", `${s(serverId)}/notifications`, {
				events: ["server.crashed", "server.crash_loop", "backup.failed"],
				kind: "email",
				name: SEED_CHANNEL_NAME,
				target,
			});
		},
		async createServer(name) {
			const { server } = await client.json(
				CreateServerResponseSchema,
				"POST",
				"/api/servers",
				{
					acceptEula: true,
					gameId: "minecraft-java",
					location: "fsn1",
					name,
					planId: "spark",
				}
			);
			return server;
		},
		async invite(serverId, email, permissions) {
			const { inviteUrl } = await client.json(
				CreateInviteResponseSchema,
				"POST",
				`${s(serverId)}/members/invites`,
				{ email, permissions }
			);
			return inviteUrl;
		},
		members: (serverId) =>
			client.json(MembersResponseSchema, "GET", `${s(serverId)}/members`),
		async power(serverId, action) {
			await client.json(OkSchema, "POST", `${s(serverId)}/power`, { action });
		},
		async revokeInvite(serverId, inviteId) {
			await client.json(
				OkSchema,
				"DELETE",
				`${s(serverId)}/members/invites/${encodeURIComponent(inviteId)}`
			);
		},
		async server(serverId) {
			try {
				return await client.json(GameServerDtoSchema, "GET", s(serverId));
			} catch (error) {
				if (error instanceof HttpError && error.status === 404) {
					return null;
				}
				throw error;
			}
		},
		async servers() {
			const { servers } = await client.json(
				z.object({ servers: z.array(GameServerDtoSchema) }),
				"GET",
				"/api/servers"
			);
			return servers;
		},
		async updateMember(serverId, memberId, permissions) {
			await client.json(
				OkSchema,
				"PATCH",
				`${s(serverId)}/members/${encodeURIComponent(memberId)}`,
				{ permissions }
			);
		},
	};
}

export async function waitFor(
	label: string,
	fn: () => Promise<boolean>,
	timeoutMs: number
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await fn())) {
		if (Date.now() > deadline) {
			throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
		}
		await sleep(POLL_MS);
	}
}

async function verificationLink(email: string): Promise<string> {
	let link: string | undefined;
	await waitFor(
		`the verification email to ${email} in the dev inbox`,
		async () => {
			const response = await fetch(
				`${DEV_MAIL_SINK_URL}/messages?to=${encodeURIComponent(email)}`
			);
			const mails = MailsSchema.parse(await response.json());
			link = mails
				.flatMap((mail) => VERIFY_LINK.exec(mail.text ?? "")?.[0] ?? [])
				.at(-1);
			return link !== undefined;
		},
		MAIL_TIMEOUT_MS
	);
	return link as string;
}

/** The user collection lookup the seed keys on (Better Auth's `user`). */
export async function userExistsIn(
	databaseUrl: string,
	email: string
): Promise<boolean> {
	const client = await MongoClient.connect(databaseUrl);
	try {
		return (
			(await client
				.db()
				.collection("user")
				.countDocuments({ email: email.toLowerCase() }, { limit: 1 })) > 0
		);
	} finally {
		await client.close();
	}
}

export function httpPorts(databaseUrl: string): SeedPorts {
	return {
		async createAccount(account, password) {
			const client = new CookieClient();
			const { version } = await client.json(
				LegalIndexDtoSchema,
				"GET",
				"/api/legal"
			);
			await client.json(OkSchema, "POST", "/api/auth/sign-up/email", {
				acceptTerms: true,
				email: account.email,
				name: account.name,
				password,
				termsVersion: version,
			});
			// The link verifies the address and signs in (autoSignInAfterVerification).
			const verify = await client.request(
				await verificationLink(account.email)
			);
			await verify.body?.cancel();
			return httpSession(client);
		},
		async joinWaitlist(input) {
			await new CookieClient().json(OkSchema, "POST", "/api/waitlist", input);
		},
		async signIn(email, password) {
			const client = new CookieClient();
			await client.json(OkSchema, "POST", "/api/auth/sign-in/email", {
				email,
				password,
			});
			return httpSession(client);
		},
		userExists: (email) => userExistsIn(databaseUrl, email),
		waitFor,
	};
}

export function fileCredentialStore(path: string): CredentialStore {
	return {
		load() {
			if (!existsSync(path)) {
				return {};
			}
			return z
				.record(z.string(), z.string())
				.parse(JSON.parse(readFileSync(path, "utf8")));
		},
		save(credentials) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, `${JSON.stringify(credentials, null, 2)}\n`, {
				mode: 0o600,
			});
		},
	};
}

async function stackInfo(): Promise<z.infer<typeof StackInfoSchema>> {
	try {
		const response = await fetch(`${DEV_MAIL_SINK_URL}/stack`);
		return StackInfoSchema.parse(await response.json());
	} catch {
		throw new Error(
			`the dev stack is not running (no mail sink on ${DEV_MAIL_SINK_URL}); start it with \`bun run dev:stack\``
		);
	}
}

async function main(): Promise<void> {
	const { databaseUrl } = await stackInfo();
	const report = await runSeed(
		httpPorts(databaseUrl),
		fileCredentialStore(DEV_CREDENTIALS_PATH)
	);
	const out = (line: string) => process.stdout.write(`[seed] ${line}\n`);
	for (const step of report.steps) {
		out(step);
	}
	for (const { email, password } of report.created) {
		out(
			`password for ${email}: ${password}  (shown once; also in ${DEV_CREDENTIALS_PATH})`
		);
	}
	out(
		`sign in at ${DEV_WEB_URL}/login · server ${DEV_WEB_URL}/servers/${report.serverId}`
	);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		process.stderr.write(
			`[seed] failed: ${error instanceof Error ? error.message : String(error)}\n`
		);
		process.exitCode = 1;
	});
}
