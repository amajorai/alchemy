/**
 * `bun run dev:stack` (M17): the whole product on this machine, with data
 * that survives restarts.
 *
 * - mongod from the mongodb-memory-server binary with its data in
 *   `.dev/mongo` (or `DEV_MONGO_URL`, e.g. the optional
 *   packages/e2e/docker-compose.dev.yml);
 * - the mail sink on 3999: every email the API sends lands there, with an
 *   HTML inbox at http://127.0.0.1:3999/;
 * - the API on 3000 (`bun run dev`, hot reload) with the local provisioner
 *   driver (game servers are local processes under `.dev/data`), billing
 *   off and the e2e test routes off;
 * - the web app on 3001 (`next dev`);
 * - with `--with-native`, the Expo dev server of apps/native.
 *
 * Secrets come from apps/server/.env (`bun run setup`), so sessions survive
 * a restart. Logs: `.dev/logs/<name>.log`, also echoed here with a prefix.
 * Ctrl+C stops everything; local game servers are respawned by the API's
 * recovery on the next start.
 */
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	readFileSync,
} from "node:fs";
import { join } from "node:path";

import { REPO_ROOT } from "../stack/config";
import { type MailSink, startMailSink } from "../stack/mail-sink";
import { type RunningMongo, startMongo } from "../stack/mongo";
import { isListening, waitForHttp } from "../stack/net";
import {
	type ManagedProcess,
	resolveNextBin,
	startProcess,
} from "../stack/processes";
import {
	DEV_ADMIN_EMAIL,
	DEV_API_PORT,
	DEV_API_URL,
	DEV_DATA_DIR,
	DEV_DATABASE,
	DEV_DIR,
	DEV_LOG_DIR,
	DEV_MAIL_SINK_PORT,
	DEV_MAIL_SINK_URL,
	DEV_MONGO_DIR,
	DEV_WEB_PORT,
	DEV_WEB_URL,
} from "./config";
import { envValues, isPlaceholder } from "./env-file";

const API_READY_TIMEOUT_MS = 120_000;
const WEB_READY_TIMEOUT_MS = 300_000;
const URL_CREDENTIALS = /\/\/[^@/]*@/;
const ADMIN_EMAIL_SEPARATOR = /[\s,]+/;

const serverDir = join(REPO_ROOT, "apps", "server");
const webDir = join(REPO_ROOT, "apps", "web");
const nativeDir = join(REPO_ROOT, "apps", "native");

/** `ADMIN_EMAILS` with the seeded admin added (existing entries kept, no duplicates). */
export function withDevAdmin(existing: string | undefined): string {
	const emails = (existing ?? "")
		.split(ADMIN_EMAIL_SEPARATOR)
		.map((email) => email.trim())
		.filter(Boolean);
	if (!emails.some((email) => email.toLowerCase() === DEV_ADMIN_EMAIL)) {
		emails.push(DEV_ADMIN_EMAIL);
	}
	return emails.join(",");
}

/**
 * API overrides on top of the developer's apps/server/.env (process env
 * wins over `.env` in varlock). The e2e test routes stay off: the dev
 * stack is for people, and `/api/_test/*` can kill processes.
 */
export function devApiValues(input: {
	adminEmails?: string;
	databaseUrl: string;
}): Record<string, string> {
	return {
		ADMIN_EMAILS: withDevAdmin(input.adminEmails),
		BETTER_AUTH_URL: DEV_API_URL,
		BILLING_MODE: "disabled",
		CORS_ORIGIN: DEV_WEB_URL,
		DATABASE_URL: input.databaseUrl,
		E2E_MAIL_SINK_URL: `${DEV_MAIL_SINK_URL}/`,
		E2E_TEST_ROUTES: "",
		LOCAL_DATA_ROOT: DEV_DATA_DIR,
		NODE_ENV: "development",
		POLAR_SUCCESS_URL: `${DEV_WEB_URL}/dashboard`,
		PORT: String(DEV_API_PORT),
		PROVISIONER_DRIVER: "local",
		PUBLIC_API_URL: DEV_API_URL,
		PUBLIC_WEB_URL: DEV_WEB_URL,
	};
}

/** Web overrides (next dev reads the rest from apps/web/.env). */
export function devWebValues(): Record<string, string> {
	return {
		NEXT_PUBLIC_SERVER_URL: DEV_API_URL,
		NEXT_PUBLIC_SITE_URL: DEV_WEB_URL,
		NEXT_TELEMETRY_DISABLED: "1",
		NODE_ENV: "development",
		PORT: String(DEV_WEB_PORT),
	};
}

/** Expo env: the developer's own values win (a phone needs a LAN address). */
export function devNativeValues(
	env: NodeJS.ProcessEnv
): Record<string, string> {
	return {
		EXPO_PUBLIC_SERVER_URL: env.EXPO_PUBLIC_SERVER_URL || DEV_API_URL,
		EXPO_PUBLIC_WEB_URL: env.EXPO_PUBLIC_WEB_URL || DEV_WEB_URL,
	};
}

/**
 * Why the API cannot start with the current env, or null: the secrets
 * `bun run setup` generates must be set (in the shell or apps/server/.env).
 */
export function missingSecrets(
	dotEnv: ReadonlyMap<string, string>,
	env: NodeJS.ProcessEnv
): string[] {
	return ["BETTER_AUTH_SECRET"].filter(
		(key) => isPlaceholder(env[key]) && isPlaceholder(dotEnv.get(key))
	);
}

let mongo: RunningMongo | null = null;
let sink: MailSink | null = null;
const children: ManagedProcess[] = [];
let ready = false;
let shuttingDown = false;

function say(message: string): void {
	process.stdout.write(`[dev-stack] ${message}\n`);
}

async function shutdown(code: number): Promise<never> {
	if (shuttingDown) {
		return await new Promise<never>(() => undefined);
	}
	shuttingDown = true;
	ready = false;
	say("stopping…");
	for (const child of [...children].reverse()) {
		await child.stop().catch(() => undefined);
	}
	await sink?.close().catch(() => undefined);
	await mongo?.stop().catch(() => undefined);
	process.exit(code);
}

function launch(options: {
	args: string[];
	command: string;
	cwd: string;
	env: Record<string, string>;
	name: string;
}): ManagedProcess {
	const child = startProcess({
		...options,
		echo: process.stdout,
		env: { ...process.env, ...options.env },
		logPath: join(DEV_LOG_DIR, `${options.name}.log`),
	});
	children.push(child);
	child.exited.then((code) => {
		if (!shuttingDown) {
			say(
				`${child.name} exited (code ${code}); see ${join(DEV_LOG_DIR, `${child.name}.log`)}`
			);
			shutdown(1);
		}
	});
	return child;
}

async function assertPortsFree(): Promise<void> {
	for (const [name, port] of [
		["API", DEV_API_PORT],
		["web", DEV_WEB_PORT],
		["mail sink", DEV_MAIL_SINK_PORT],
	] as const) {
		if (await isListening(port)) {
			throw new Error(
				`port ${port} (${name}) is already in use; is another dev stack or \`bun run dev\` running?`
			);
		}
	}
}

async function startDatabase(): Promise<string> {
	const external = process.env.DEV_MONGO_URL?.trim();
	if (external) {
		say(`using DEV_MONGO_URL (${external.replace(URL_CREDENTIALS, "//***@")})`);
		return external;
	}
	mongo = await startMongo(
		DEV_DIR,
		createWriteStream(join(DEV_LOG_DIR, "mongod.log"), { flags: "a" }),
		{ database: DEV_DATABASE, dbPath: DEV_MONGO_DIR }
	);
	say(`mongod ready (${mongo.uri}, data in ${DEV_MONGO_DIR})`);
	return mongo.uri;
}

async function waitOrFail(
	url: string,
	timeoutMs: number,
	what: string,
	ok?: (status: number) => boolean
): Promise<void> {
	if (
		!(await waitForHttp(url, timeoutMs, { aborted: () => shuttingDown, ok }))
	) {
		throw new Error(`${what} did not become ready; see ${DEV_LOG_DIR}`);
	}
}

async function main(): Promise<void> {
	process.on("SIGINT", () => shutdown(130));
	process.on("SIGTERM", () => shutdown(143));
	const withNative = process.argv.includes("--with-native");

	const serverEnvPath = join(serverDir, ".env");
	const dotEnv = existsSync(serverEnvPath)
		? envValues(readFileSync(serverEnvPath, "utf8"))
		: new Map<string, string>();
	const missing = missingSecrets(dotEnv, process.env);
	if (missing.length > 0) {
		throw new Error(
			`${missing.join(", ")} is not set in apps/server/.env; run \`bun run setup\` first`
		);
	}
	await assertPortsFree();
	for (const dir of [DEV_LOG_DIR, DEV_DATA_DIR]) {
		mkdirSync(dir, { recursive: true });
	}

	const databaseUrl = await startDatabase();
	sink = await startMailSink(DEV_MAIL_SINK_PORT, {
		hooks: () => [],
		info: { databaseUrl },
		isReady: () => ready,
	});
	say(`mail sink and inbox on ${DEV_MAIL_SINK_URL}/`);

	launch({
		args: ["run", "dev"],
		command: "bun",
		cwd: serverDir,
		env: devApiValues({
			adminEmails: process.env.ADMIN_EMAILS || dotEnv.get("ADMIN_EMAILS"),
			databaseUrl,
		}),
		name: "api",
	});
	await waitOrFail(
		`${DEV_API_URL}/health/live`,
		API_READY_TIMEOUT_MS,
		"the API"
	);
	say(`api ready on ${DEV_API_URL}`);

	launch({
		args: [resolveNextBin(webDir), "dev", "--port", String(DEV_WEB_PORT)],
		command: "node",
		cwd: webDir,
		env: devWebValues(),
		name: "web",
	});
	await waitOrFail(
		`${DEV_WEB_URL}/`,
		WEB_READY_TIMEOUT_MS,
		"the web app",
		(status) => status < 500
	);
	say(`web ready on ${DEV_WEB_URL}`);

	if (withNative) {
		launch({
			args: ["run", "start"],
			command: "bun",
			cwd: nativeDir,
			env: devNativeValues(process.env),
			name: "native",
		});
		say("expo starting (apps/native); its output is prefixed [native]");
	}

	ready = true;
	say(
		[
			"ready:",
			`  web    ${DEV_WEB_URL}`,
			`  api    ${DEV_API_URL}`,
			`  inbox  ${DEV_MAIL_SINK_URL}/`,
			"Seed accounts and a server with `bun run seed` (in another terminal).",
		].join("\n")
	);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		say(`failed: ${error instanceof Error ? error.message : String(error)}`);
		shutdown(1);
	});
}
