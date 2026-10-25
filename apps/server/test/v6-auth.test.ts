import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { createHmac } from "node:crypto";

import {
	type AccountAuthEvent,
	type Auth,
	CLIENT_IP_HEADER,
	createAuth,
} from "@alchemy/auth";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import {
	BACKUP_CODE_COUNT,
	PASSWORD_RESET_PATH,
} from "@alchemy/shared/account-security";
import { LEGAL_VERSION } from "@alchemy/shared/legal";
import { Hono } from "hono";
import mongoose from "mongoose";

import { errorBody, toApiHttpError } from "../src/lib/errors";

import {
	accountSecurity,
	recordAccountAuthEvent,
} from "../src/services/account-security";
import { requireUser } from "../src/services/session";
import type { AppDeps, AppEnv } from "../src/types";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";

let mongo: TestMongo | null = null;
let auth: Auth;
const mails: { to: string; url: string }[] = [];
const events: AccountAuthEvent[] = [];
/** What the reset mail transport does after recording the mail (default: succeed). */
let mailTransport: () => Promise<void> = () => Promise.resolve();

const BASE = "https://api.test";
const ORIGIN = "https://app.test";

beforeAll(async () => {
	mongo = await startTestMongo();
	if (!mongo) {
		return;
	}
	await createDb({ DATABASE_URL: mongo.uri });
	await syncIndexes();
	auth = createAuth(
		{
			BETTER_AUTH_SECRET: "s".repeat(32),
			BETTER_AUTH_URL: BASE,
			CORS_ORIGIN: ORIGIN,
			POLAR_SUCCESS_URL: `${ORIGIN}/success`,
		},
		mongoose.connection.getClient().db(),
		{
			nodeEnv: "test",
			onAccountEvent: async (event) => {
				events.push(event);
				await recordAccountAuthEvent(event);
			},
			sendResetPassword: ({ url, user }) => {
				mails.push({ to: user.email, url });
				return mailTransport();
			},
		}
	);
}, 300_000);

afterAll(async () => {
	if (mongo) {
		await closeDb();
		await mongo.stop();
	}
});

beforeEach(async () => {
	mails.length = 0;
	events.length = 0;
	mailTransport = () => Promise.resolve();
	if (mongo) {
		await Promise.all(
			[
				"user",
				"session",
				"account",
				"verification",
				"twoFactor",
				"rateLimit",
			].map((name) => mongoose.connection.collection(name).deleteMany({}))
		);
		await ActivityLog.deleteMany({});
	}
});

const itMongo = mongoTest(() => mongo);

/** A tiny cookie jar over Better Auth responses. */
class Client {
	readonly cookies = new Map<string, string>();
	readonly ip: string;
	constructor(ip: string) {
		this.ip = ip;
	}

	async call(
		method: "GET" | "POST",
		path: string,
		body?: unknown
	): Promise<Response> {
		const headers = new Headers({
			[CLIENT_IP_HEADER]: this.ip,
			origin: ORIGIN,
			"user-agent":
				"Mozilla/5.0 (Macintosh; Mac OS X 14) Chrome/130 Safari/537",
		});
		if (this.cookies.size > 0) {
			headers.set(
				"cookie",
				[...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ")
			);
		}
		if (body !== undefined) {
			headers.set("content-type", "application/json");
		}
		const response = await auth.handler(
			new Request(path.startsWith("http") ? path : `${BASE}/api/auth${path}`, {
				body: body === undefined ? undefined : JSON.stringify(body),
				headers,
				method,
				redirect: "manual",
			})
		);
		for (const cookie of response.headers.getSetCookie()) {
			const [pair = ""] = cookie.split(";");
			const index = pair.indexOf("=");
			const name = pair.slice(0, index);
			const value = pair.slice(index + 1);
			if (value === "" || cookie.toLowerCase().includes("max-age=0")) {
				this.cookies.delete(name);
			} else {
				this.cookies.set(name, value);
			}
		}
		return response;
	}

	async json<T>(
		method: "GET" | "POST",
		path: string,
		body?: unknown
	): Promise<{ body: T; status: number }> {
		const response = await this.call(method, path, body);
		const text = await response.text();
		return {
			body: (text ? JSON.parse(text) : null) as T,
			status: response.status,
		};
	}

	async session(): Promise<{ user: { id: string } } | null> {
		return (
			await this.json<{ user: { id: string } } | null>(
				"GET",
				"/get-session?disableCookieCache=true"
			)
		).body;
	}
}

async function signUp(client: Client, email: string, password: string) {
	const result = await client.json<{ user: { id: string } }>(
		"POST",
		"/sign-up/email",
		{
			acceptTerms: true,
			email,
			name: "Ada",
			password,
			termsVersion: LEGAL_VERSION,
		}
	);
	expect(result.status).toBe(200);
	return result.body.user.id;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_PADDING = /[=]+$/;
/** 2^31: dynamic truncation keeps 31 bits (RFC 4226 5.3). */
const TRUNCATE_MODULUS = 2 ** 31;

function base32Decode(input: string): Buffer {
	let bits = "";
	for (const char of input.replace(BASE32_PADDING, "").toUpperCase()) {
		bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
	}
	const bytes: number[] = [];
	for (let i = 0; i + 8 <= bits.length; i += 8) {
		bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
	}
	return Buffer.from(bytes);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s). */
function totp(secret: Buffer, now = Date.now()): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)));
	const digest = createHmac("sha1", secret).update(counter).digest();
	const offset = (digest.at(-1) ?? 0) % 16;
	const code = (digest.readUInt32BE(offset) % TRUNCATE_MODULUS) % 1_000_000;
	return String(code).padStart(6, "0");
}

describe("v6 U6 password reset", () => {
	itMongo(
		"mails a link that lands on the web page and revokes every session",
		async () => {
			const browser = new Client("203.0.113.10");
			const userId = await signUp(
				browser,
				"ada@example.test",
				"old-password-1"
			);
			expect(await browser.session()).not.toBeNull();

			const stranger = new Client("203.0.113.11");
			const unknown = await stranger.json("POST", "/request-password-reset", {
				email: "nobody@example.test",
				redirectTo: `${ORIGIN}${PASSWORD_RESET_PATH}`,
			});
			// No account enumeration: same answer, no mail.
			expect(unknown.status).toBe(200);
			expect(mails).toHaveLength(0);

			const requested = await stranger.json("POST", "/request-password-reset", {
				email: "ada@example.test",
				redirectTo: `${ORIGIN}${PASSWORD_RESET_PATH}`,
			});
			expect(requested.status).toBe(200);
			expect(mails).toHaveLength(1);
			expect(mails[0]?.to).toBe("ada@example.test");

			const landing = await stranger.call("GET", mails[0]?.url ?? "");
			expect(landing.status).toBe(302);
			const location = new URL(landing.headers.get("location") ?? "");
			expect(`${location.origin}${location.pathname}`).toBe(
				`${ORIGIN}${PASSWORD_RESET_PATH}`
			);
			const token = location.searchParams.get("token") ?? "";
			expect(token.length).toBeGreaterThan(10);

			const reset = await stranger.json("POST", "/reset-password", {
				newPassword: "new-password-2",
				token,
			});
			expect(reset.status).toBe(200);
			// Every existing session was revoked.
			expect(await browser.session()).toBeNull();
			const fresh = new Client("203.0.113.12");
			expect(
				(
					await fresh.json("POST", "/sign-in/email", {
						email: "ada@example.test",
						password: "new-password-2",
					})
				).status
			).toBe(200);

			// A used (or unknown) token sends the user back with INVALID_TOKEN.
			const reused = await stranger.call("GET", mails[0]?.url ?? "");
			expect(reused.headers.get("location")).toContain("error=INVALID_TOKEN");

			const types = events.map((event) => event.type);
			expect(types).toContain("account.password_reset_requested");
			expect(types).toContain("account.password_changed");
			const audit = await ActivityLog.find({ serverId: null, userId }).lean();
			const requestEntry = audit.find(
				(entry) => entry.type === "account.password_reset_requested"
			);
			expect(requestEntry?.ip).toBe("203.0.113.11");
			expect(
				audit.some((entry) => entry.type === "account.password_changed")
			).toBe(true);
		}
	);

	itMongo(
		"a successful reset revokes the user's other reset links",
		async () => {
			const browser = new Client("203.0.113.30");
			await signUp(browser, "sib@example.test", "old-password-1");
			const body = {
				email: "sib@example.test",
				redirectTo: `${ORIGIN}${PASSWORD_RESET_PATH}`,
			};
			const stranger = new Client("203.0.113.31");
			expect(
				(await stranger.call("POST", "/request-password-reset", body)).status
			).toBe(200);
			expect(
				(await stranger.call("POST", "/request-password-reset", body)).status
			).toBe(200);
			expect(mails).toHaveLength(2);
			const tokenOf = (url: string) =>
				new URL(url).pathname.split("/").at(-1) ?? "";
			const first = tokenOf(mails[0]?.url ?? "");
			const second = tokenOf(mails[1]?.url ?? "");
			expect(first).not.toBe(second);

			const reset = await stranger.json("POST", "/reset-password", {
				newPassword: "new-password-2",
				token: second,
			});
			expect(reset.status).toBe(200);

			const stale = await stranger.json<{ code?: string }>(
				"POST",
				"/reset-password",
				{ newPassword: "attacker-password-3", token: first }
			);
			expect(stale.status).toBe(400);
			expect(stale.body.code).toBe("INVALID_TOKEN");
			const landing = await stranger.call("GET", mails[0]?.url ?? "");
			expect(landing.headers.get("location")).toContain("error=INVALID_TOKEN");
		}
	);

	itMongo(
		"answers without waiting for the mail transport, and a failing transport still answers 200",
		async () => {
			const browser = new Client("203.0.113.40");
			const userId = await signUp(browser, "slow@example.test", "password-123");
			let release: () => void = () => undefined;
			mailTransport = () =>
				new Promise<void>((resolve) => {
					release = resolve;
				});
			const body = {
				email: "slow@example.test",
				redirectTo: `${ORIGIN}${PASSWORD_RESET_PATH}`,
			};
			const stranger = new Client("203.0.113.41");
			// Resolves although the transport has not finished.
			const requested = await stranger.json(
				"POST",
				"/request-password-reset",
				body
			);
			expect(requested.status).toBe(200);
			expect(mails).toHaveLength(1);
			expect(
				events.some(
					(event) => event.type === "account.password_reset_requested"
				)
			).toBe(false);
			release();
			await Bun.sleep(20);
			const audited = events.find(
				(event) => event.type === "account.password_reset_requested"
			);
			expect(audited?.userId).toBe(userId);

			mailTransport = () => Promise.reject(new Error("resend down"));
			const failed = await stranger.json(
				"POST",
				"/request-password-reset",
				body
			);
			expect(failed.status).toBe(200);
			expect(failed.body).toEqual(requested.body);
		}
	);

	itMongo("caps reset requests at 3 per 15 minutes per IP", async () => {
		const client = new Client("203.0.113.20");
		await signUp(client, "bob@example.test", "password-123");
		const statuses: number[] = [];
		for (let i = 0; i < 4; i += 1) {
			statuses.push(
				(
					await client.call("POST", "/request-password-reset", {
						email: "bob@example.test",
						redirectTo: `${ORIGIN}${PASSWORD_RESET_PATH}`,
					})
				).status
			);
		}
		expect(statuses).toEqual([200, 200, 200, 429]);
		expect(mails).toHaveLength(3);
	});
});

describe("v6 L8 two-factor authentication", () => {
	itMongo(
		"enable with TOTP, sign in with the challenge and a backup code",
		async () => {
			const browser = new Client("198.51.100.1");
			const userId = await signUp(browser, "eve@example.test", "password-123");
			const enabled = await browser.json<{
				backupCodes: string[];
				totpURI: string;
			}>("POST", "/two-factor/enable", { password: "password-123" });
			expect(enabled.status).toBe(200);
			expect(enabled.body.backupCodes).toHaveLength(BACKUP_CODE_COUNT);
			const uri = new URL(enabled.body.totpURI);
			expect(decodeURIComponent(uri.pathname)).toContain("Alchemy Game Cloud");
			const secret = base32Decode(uri.searchParams.get("secret") ?? "");
			// Not on until the first code is verified.
			expect((await accountSecurity({ auth }, userId)).twoFactorEnabled).toBe(
				false
			);

			const verified = await browser.json("POST", "/two-factor/verify-totp", {
				code: totp(secret),
			});
			expect(verified.status).toBe(200);
			expect(await accountSecurity({ auth }, userId)).toEqual({
				backupCodesRemaining: BACKUP_CODE_COUNT,
				twoFactorEnabled: true,
			});

			const laptop = new Client("198.51.100.2");
			const challenge = await laptop.json<{ twoFactorRedirect?: boolean }>(
				"POST",
				"/sign-in/email",
				{ email: "eve@example.test", password: "password-123" }
			);
			expect(challenge.body.twoFactorRedirect).toBe(true);
			expect(await laptop.session()).toBeNull();
			const second = await laptop.json("POST", "/two-factor/verify-totp", {
				code: totp(secret),
				trustDevice: true,
			});
			expect(second.status).toBe(200);
			expect((await laptop.session())?.user.id).toBe(userId);

			const phone = new Client("198.51.100.3");
			await phone.json("POST", "/sign-in/email", {
				email: "eve@example.test",
				password: "password-123",
			});
			const backup = await phone.json(
				"POST",
				"/two-factor/verify-backup-code",
				{
					code: enabled.body.backupCodes[0],
				}
			);
			expect(backup.status).toBe(200);
			expect(
				(await accountSecurity({ auth }, userId)).backupCodesRemaining
			).toBe(BACKUP_CODE_COUNT - 1);

			const signIns = events.filter((e) => e.type === "account.sign_in");
			// Sign-up does not count; the two challenged sign-ins do, the
			// password step alone does not.
			expect(signIns.map((e) => e.metadata?.method)).toEqual([
				"totp",
				"backup_code",
			]);
			expect(signIns[0]?.ip).toBe("198.51.100.2");
			expect(signIns[0]?.userAgent).toContain("Chrome");
			expect(events.map((e) => e.type)).toContain("account.two_factor_enabled");

			const disabled = await browser.json("POST", "/two-factor/disable", {
				password: "password-123",
			});
			expect(disabled.status).toBe(200);
			expect((await accountSecurity({ auth }, userId)).twoFactorEnabled).toBe(
				false
			);
			expect(events.map((e) => e.type)).toContain(
				"account.two_factor_disabled"
			);
			const audit = await ActivityLog.find({ userId }).lean();
			expect(audit.map((entry) => entry.type)).toEqual(
				expect.arrayContaining([
					"account.two_factor_enabled",
					"account.sign_in",
					"account.two_factor_disabled",
				])
			);
		}
	);
});

describe("v6 fresh sessions for persistent credentials", () => {
	itMongo(
		"a revoked session served from the cookie cache cannot mint keys, SFTP logins or socket tickets",
		async () => {
			const browser = new Client("192.0.2.1");
			const userId = await signUp(browser, "kim@example.test", "password-123");
			// Populate the signed session cache cookie.
			await browser.call("GET", "/get-session");
			expect(
				[...browser.cookies.keys()].some((name) =>
					name.endsWith("session_data")
				)
			).toBe(true);

			const app = new Hono<AppEnv>();
			app.onError((error, c) => {
				const http = toApiHttpError(error);
				return c.json(errorBody(http.code, http.message), http.status);
			});
			app.use(
				"/api/*",
				requireUser({
					apiKeys: { verify: () => Promise.reject(new Error("unused")) },
					auth,
				} as unknown as Pick<AppDeps, "apiKeys" | "auth">)
			);
			app.all("/api/*", (c) => c.json({ userId: c.get("user")?.id }));
			const call = (method: string, path: string) =>
				app.request(path, {
					headers: {
						cookie: [...browser.cookies]
							.map(([name, value]) => `${name}=${value}`)
							.join("; "),
						origin: ORIGIN,
					},
					method,
				});

			expect((await call("POST", "/api/account/api-keys")).status).toBe(200);
			await mongoose.connection
				.collection("session")
				.deleteMany({ userId: new mongoose.Types.ObjectId(userId) });

			// Read-only routes may still use the (≤ 5 min) cache...
			expect((await call("GET", "/api/account/api-keys")).status).toBe(200);
			// ...but nothing that creates or changes a lasting credential.
			for (const [method, path] of [
				["POST", "/api/account/api-keys"],
				["PATCH", "/api/account/api-keys/k_1"],
				["POST", "/api/account/sftp"],
				["POST", "/api/ws-ticket"],
			] as const) {
				expect((await call(method, path)).status).toBe(401);
			}
		}
	);
});
