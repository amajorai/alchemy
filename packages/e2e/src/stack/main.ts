/**
 * Boots the e2e stack in the foreground: mongod (mongodb-memory-server
 * binary), the JSON mail sink, the API (local provisioner driver, billing
 * disabled, secrets generated per run) and the web app. Playwright starts it
 * as its `webServer`; `bun run stack` runs it on its own so specs can be
 * iterated against a warm stack (`reuseExistingServer` outside CI).
 *
 * Logs: packages/e2e/.stack/logs/{mongod,api,web}.log. Game data lives in a
 * temp directory that is removed on exit (keep it with E2E_KEEP_DATA=1).
 */
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	API_URL,
	apiPort,
	E2E_PACKAGE_ROOT,
	hookPort,
	MAIL_SINK_URL,
	mailSinkPort,
	REPO_ROOT,
	WEB_MODE,
	WEB_URL,
	webPort,
} from "./config";
import { apiValues, isolatedEnv, webValues } from "./env";
import { type HookReceiver, startHookReceiver } from "./hook-receiver";
import { type MailSink, startMailSink } from "./mail-sink";
import { type RunningMongo, startMongo } from "./mongo";
import { isListening, waitForHttp } from "./net";
import { type ManagedProcess, startProcess } from "./processes";

const DATA_ROOT_MODE = 0o755;
const API_READY_TIMEOUT_MS = 120_000;
const WEB_READY_TIMEOUT_MS = 300_000;
/** Pages compiled before the stack reports ready (next dev compiles on first hit). */
const WARM_ROUTES = ["/", "/login", "/pricing", "/dashboard", "/deploy"];
/** Repo entries the API's local driver needs under REPO_ROOT. */
const REPO_LINKS = [
	"apps",
	"packages",
	"node_modules",
	"package.json",
	"bunfig.toml",
	"tsconfig.json",
];

const logDir = join(E2E_PACKAGE_ROOT, ".stack", "logs");
const serverDir = join(REPO_ROOT, "apps", "server");
const webDir = join(REPO_ROOT, "apps", "web");

let mongo: RunningMongo | null = null;
let sink: MailSink | null = null;
let hooks: HookReceiver | null = null;
let dataRoot: string | null = null;
const children: ManagedProcess[] = [];
let ready = false;
let shuttingDown = false;

function say(message: string): void {
	process.stdout.write(`[e2e-stack] ${message}\n`);
}

async function shutdown(code: number): Promise<never> {
	if (shuttingDown) {
		return await new Promise<never>(() => undefined);
	}
	shuttingDown = true;
	ready = false;
	for (const child of [...children].reverse()) {
		await child.stop().catch(() => undefined);
	}
	await sink?.close().catch(() => undefined);
	await hooks?.close().catch(() => undefined);
	await mongo?.stop().catch(() => undefined);
	if (dataRoot && process.env.E2E_KEEP_DATA !== "1") {
		await rm(dataRoot, { force: true, recursive: true }).catch(() => undefined);
	}
	process.exit(code);
}

function watch(child: ManagedProcess): void {
	children.push(child);
	child.exited.then((code) => {
		if (!shuttingDown) {
			say(
				`${child.name} exited unexpectedly (code ${code}); see ${join(logDir, `${child.name}.log`)}`
			);
			shutdown(1);
		}
	});
}

/** REPO_ROOT for the API: symlinks to the repo, so `.alchemy-local/` lands in a temp dir. */
function fakeRepoRoot(root: string): string {
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	for (const entry of REPO_LINKS) {
		const target = join(REPO_ROOT, entry);
		if (existsSync(target)) {
			symlinkSync(target, join(repo, entry));
		}
	}
	return repo;
}

async function assertPortsFree(): Promise<void> {
	for (const [name, port] of [
		["E2E_API_PORT", apiPort],
		["E2E_WEB_PORT", webPort],
		["E2E_MAIL_SINK_PORT", mailSinkPort],
		["E2E_HOOK_PORT", hookPort],
	] as const) {
		if (await isListening(port)) {
			throw new Error(
				`port ${port} (${name}) is already in use; stop that process or set ${name}`
			);
		}
	}
}

function nextBin(): string {
	const require = createRequire(join(webDir, "package.json"));
	return require.resolve("next/dist/bin/next");
}

async function startApi(
	databaseUrl: string,
	repoRoot: string,
	caBundlePath: string
): Promise<void> {
	const api = startProcess({
		args: ["run", "src/index.ts"],
		command: "bun",
		cwd: serverDir,
		env: isolatedEnv({
			dotEnvPath: join(serverDir, ".env"),
			schemaPath: join(serverDir, ".env.schema"),
			values: apiValues({ caBundlePath, databaseUrl, repoRoot }),
		}),
		logPath: join(logDir, "api.log"),
		name: "api",
	});
	watch(api);
	if (
		!(await waitForHttp(`${API_URL}/health/live`, API_READY_TIMEOUT_MS, {
			aborted: () => shuttingDown,
		}))
	) {
		throw new Error("the API did not become ready; see .stack/logs/api.log");
	}
	say(`api ready on ${API_URL}`);
}

async function startWeb(): Promise<void> {
	if (WEB_MODE === "start" && !existsSync(join(webDir, ".next", "BUILD_ID"))) {
		throw new Error(
			`E2E_WEB_MODE=start needs a production build: NEXT_PUBLIC_SERVER_URL=${API_URL} bun run --cwd apps/web build`
		);
	}
	const web = startProcess({
		args: [nextBin(), WEB_MODE, "--port", String(webPort)],
		// Next.js runs on Node, as in production.
		command: "node",
		cwd: webDir,
		env: isolatedEnv({
			dotEnvPath: join(webDir, ".env"),
			schemaPath: join(webDir, ".env.schema"),
			values: webValues(),
		}),
		logPath: join(logDir, "web.log"),
		name: "web",
	});
	watch(web);
	for (const route of WARM_ROUTES) {
		const ok = await waitForHttp(`${WEB_URL}${route}`, WEB_READY_TIMEOUT_MS, {
			aborted: () => shuttingDown,
			// Signed-out pages may redirect to /login; any non-5xx is "compiled".
			ok: (status) => status < 500,
		});
		if (!ok) {
			throw new Error(
				`the web app did not serve ${route}; see .stack/logs/web.log`
			);
		}
	}
	say(`web ready on ${WEB_URL} (next ${WEB_MODE})`);
}

async function main(): Promise<void> {
	process.on("SIGINT", () => shutdown(130));
	process.on("SIGTERM", () => shutdown(143));
	// Before touching the logs: a second launcher must not wipe a running stack's.
	await assertPortsFree();
	rmSync(logDir, { force: true, recursive: true });
	mkdirSync(logDir, { recursive: true });

	dataRoot = await mkdtemp(join(tmpdir(), "alchemy-e2e-"));
	// mkdtemp is 0700; agents running as root drop to the game's file owner
	// (e.g. uid 1000) for file operations, which must traverse this path.
	await chmod(dataRoot, DATA_ROOT_MODE);
	const repoRoot = fakeRepoRoot(dataRoot);
	mongo = await startMongo(
		dataRoot,
		createWriteStream(join(logDir, "mongod.log"), { flags: "a" })
	);
	say(`mongod ready (${mongo.uri})`);
	hooks = await startHookReceiver(hookPort, dataRoot);
	const receiver = hooks;
	sink = await startMailSink(mailSinkPort, {
		hooks: () => receiver.deliveries,
		info: { databaseUrl: mongo.uri },
		isReady: () => ready,
	});
	say(`mail sink on ${MAIL_SINK_URL}`);

	await startApi(mongo.uri, repoRoot, hooks.caBundlePath);
	await startWeb();
	ready = true;
	say(`ready (data root ${dataRoot})`);
}

main().catch((error: unknown) => {
	say(`failed: ${error instanceof Error ? error.message : String(error)}`);
	shutdown(1);
});
