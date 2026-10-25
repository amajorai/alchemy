/**
 * Control-plane supervisor: a background `Hetzner.Service` (systemd unit,
 * Node 26) on the "control" VM of the Platform stack (root alchemy.run.ts).
 *
 * The API server's provisioner shells out to the alchemy CLI with this
 * repo's infra sources, so the API runs from a git checkout instead of a
 * bundle. On every (re)start this unit:
 *
 *   1. gives itself `TimeoutStopSec = drain + 60 s` and `KillMode=mixed`
 *      (runtime drop-in), so a stop lets the API drain its provisioner jobs
 *      instead of killing `alchemy deploy` mid-apply (v3 H12),
 *   2. writes /etc/caddy/Caddyfile (TLS for app.<domain> / api.<domain>,
 *      and docs.<domain> with PLATFORM_DOCS_HOST) and reloads Caddy,
 *   3. fetches PLATFORM_REPO_URL @ PLATFORM_REPO_REF into /mnt/platform/repo,
 *      exports that commit to /mnt/platform/releases/<sha>, links the
 *      shared `.alchemy` / `.alchemy-local` into it, runs `bun install` and
 *      points /mnt/platform/current at it (layout: ./platform-paths.ts),
 *   4. installs or removes the platform backup timers (v3 H13,
 *      ./platform-backup.ts),
 *   5. runs the API (`bun run src/index.ts` in apps/server) from that
 *      release as a child process and restarts it if it exits.
 *
 * Alchemy redeploys (and therefore restarts) the unit whenever its env
 * changes — CI passes the commit SHA as PLATFORM_RELEASE so every deploy
 * pulls. Like the agent wrapper, props are read from an optional service
 * provided by the stack, so the bundle needs no plan-time inputs.
 */

import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

import { MountVolume, MountVolumeLive } from "alchemy/Hetzner/MountVolume";
import type { Server } from "alchemy/Hetzner/Server";
import { Service } from "alchemy/Hetzner/Service";
import type { Volume } from "alchemy/Hetzner/Volume";
import { ServerHost } from "alchemy/Server/Process";
import { Context, Effect, Option } from "effect";

import type { BackupConfig } from "./platform-backup";
import {
	BACKUP_ENV_FILE,
	BACKUP_KINDS,
	BACKUP_UNIT_DIR,
	backupEnvFile,
	backupToolsInstallScript,
	backupUnitName,
	backupUnits,
} from "./platform-backup";
import {
	KEEP_RELEASES,
	PLATFORM_BUNDLE_CACHE_DIR,
	PLATFORM_CURRENT_DIR,
	PLATFORM_RELEASES_DIR,
	PLATFORM_REPO_DIR,
	PLATFORM_SHARED_DIR,
	PLATFORM_VOLUME_PATH,
	SHARED_RELEASE_ENTRIES,
} from "./platform-paths";

export const API_PORT = 3001;
export const WEB_PORT = 3000;
/** Default of the API's `PROVISIONER_DRAIN_MS` (v3 H12). */
export const DEFAULT_PROVISIONER_DRAIN_MS = 20 * 60_000;
/** Slack on top of the drain for the API's own shutdown. */
export const STOP_TIMEOUT_SLACK_SEC = 60;
/** Marker written into a release once `bun install` finished. */
export const RELEASE_READY_MARKER = ".alchemy-release-ready";

const RUNTIME_PATH =
	"/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.bun/bin";
const MAX_RESTART_DELAY_MS = 60_000;
const SAFE_HOST = /^[a-z0-9.-]+$/i;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const UNIT_FROM_CGROUP = /\/([A-Za-z0-9:_.@-]+\.service)$/m;
const STOP_DROP_IN = "50-alchemy-drain.conf";
/** Seconds before systemd's stop timeout at which the API is SIGKILLed. */
const KILL_MARGIN_SEC = 15;

/**
 * `TimeoutStopSec` of the supervisor unit for a drain window: the API gets
 * the whole drain plus {@link STOP_TIMEOUT_SLACK_SEC} before systemd
 * SIGKILLs it.
 */
export const supervisorStopTimeoutSec = (drainMs: number): number =>
	Math.ceil(drainMs / 1000) + STOP_TIMEOUT_SLACK_SEC;

export interface PlatformDeploymentShape {
	readonly env: Record<string, unknown>;
	/**
	 * v7 L5: the control VM's expected SSH host public key line, pinned by
	 * Alchemy's SSH (patched `ServiceProps.hostPublicKey`). Unset: not pinned.
	 */
	readonly hostPublicKey?: string;
	readonly server: Server;
	readonly volume: Volume;
}

export class PlatformDeployment extends Context.Service<
	PlatformDeployment,
	PlatformDeploymentShape
>()("alchemy-game-cloud/PlatformDeployment") {}

// ---------------------------------------------------------------------------
// runtime (inside the bundle, on the control VM)
// ---------------------------------------------------------------------------

const log = (message: string) => {
	console.log(`[platform-supervisor] ${message}`);
};

const sleep = (ms: number) =>
	new Promise<void>((resolveSleep) => {
		setTimeout(resolveSleep, ms);
	});

const run = (
	command: string,
	args: string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv; redact?: string } = {}
): Promise<void> =>
	new Promise((resolveRun, rejectRun) => {
		const shown = [command, ...args]
			.join(" ")
			.replaceAll(options.redact || "\u0000", "***");
		log(`$ ${shown}`);
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env ?? { ...process.env, PATH: RUNTIME_PATH },
			stdio: "inherit",
		});
		child.on("error", rejectRun);
		child.on("exit", (code, signal) => {
			if (code === 0) {
				resolveRun();
			} else {
				rejectRun(new Error(`${shown} exited with ${code ?? signal}`));
			}
		});
	});

const capture = (command: string, args: string[]): string => {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		env: { ...process.env, PATH: RUNTIME_PATH },
	});
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} exited with ${result.status}: ${result.stderr}`
		);
	}
	return result.stdout.trim();
};

const retry = async (label: string, fn: () => Promise<void>, attempts = 5) => {
	for (let attempt = 1; ; attempt += 1) {
		try {
			// biome-ignore lint/performance/noAwaitInLoops: retries are sequential by design
			await fn();
			return;
		} catch (error) {
			if (attempt >= attempts) {
				throw error;
			}
			log(`${label} failed (attempt ${attempt}/${attempts}): ${String(error)}`);
			await sleep(attempt * 5000);
		}
	}
};

const required = (name: string): string => {
	const value = process.env[name];
	if (!value) {
		throw new Error(`${name} is required`);
	}
	return value;
};

const authenticatedRepoUrl = (url: string, token: string | undefined) => {
	if (!(token && url.startsWith("https://"))) {
		return url;
	}
	const parsed = new URL(url);
	parsed.username = "x-access-token";
	parsed.password = token;
	return parsed.toString();
};

// ---- stop behaviour (H12) ---------------------------------------------------

/** The systemd unit this process runs in, from `/proc/self/cgroup`. */
const currentUnitName = (): string | undefined => {
	try {
		return UNIT_FROM_CGROUP.exec(
			readFileSync("/proc/self/cgroup", "utf8")
		)?.[1];
	} catch {
		// Not on Linux / no procfs.
	}
};

/** Content of the stop drop-in for a timeout. */
export const stopDropIn = (timeoutSec: number): string =>
	`[Service]\nTimeoutStopSec=${timeoutSec}\nKillMode=mixed\n`;

/**
 * Alchemy's rendered unit has no `TimeoutStopSec` (systemd default 90 s)
 * and the default `KillMode=control-group`, which would SIGTERM every
 * `alchemy deploy` the provisioner runs. A runtime drop-in (cleared on
 * reboot, rewritten on every start) sets the drain-aware timeout and
 * `KillMode=mixed`: only this process gets SIGTERM, forwards it to the API
 * and waits; leftovers are SIGKILLed when the timeout ends. Returns
 * whether the drop-in is in effect.
 */
const ensureStopBehaviour = (timeoutSec: number): boolean => {
	const unit = currentUnitName();
	if (!(unit && process.env.INVOCATION_ID)) {
		return false;
	}
	const dir = `/run/systemd/system/${unit}.d`;
	const file = join(dir, STOP_DROP_IN);
	const content = stopDropIn(timeoutSec);
	try {
		if (!(existsSync(file) && readFileSync(file, "utf8") === content)) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(file, content);
			const reload = spawnSync("systemctl", ["daemon-reload"], {
				stdio: "inherit",
			});
			if (reload.status !== 0) {
				log("systemctl daemon-reload failed; stop drop-in not applied yet");
				return false;
			}
		}
		log(`TimeoutStopSec=${timeoutSec} KillMode=mixed for ${unit}`);
		return true;
	} catch (error) {
		log(`could not write the stop drop-in for ${unit}: ${String(error)}`);
		return false;
	}
};

// ---- releases (H12) ---------------------------------------------------------

const fetchCommit = async (): Promise<string> => {
	const url = required("PLATFORM_REPO_URL");
	const ref = process.env.PLATFORM_REPO_REF || "main";
	const token = process.env.PLATFORM_GIT_TOKEN || undefined;
	const remote = authenticatedRepoUrl(url, token);
	mkdirSync(PLATFORM_VOLUME_PATH, { recursive: true });
	if (!existsSync(join(PLATFORM_REPO_DIR, ".git"))) {
		await retry("git clone", () =>
			run("git", ["clone", "--no-checkout", remote, PLATFORM_REPO_DIR], {
				redact: token,
			})
		);
	}
	const git = (...args: string[]) =>
		run("git", ["-C", PLATFORM_REPO_DIR, ...args], { redact: token });
	await git("remote", "set-url", "origin", remote);
	await retry("git fetch", () => git("fetch", "--prune", "origin", ref));
	const sha = capture("git", [
		"-C",
		PLATFORM_REPO_DIR,
		"rev-parse",
		"FETCH_HEAD^{commit}",
	]);
	if (!COMMIT_SHA.test(sha)) {
		throw new Error(`unexpected commit id "${sha}"`);
	}
	return sha;
};

/**
 * Move state a pre-v3 supervisor kept inside the checkout
 * (`/mnt/platform/repo/.alchemy`, `.alchemy-local`) to the shared
 * directory. Same filesystem, so the rename is atomic.
 */
export const migrateLegacyState = (
	repoDir: string = PLATFORM_REPO_DIR,
	sharedDir: string = PLATFORM_SHARED_DIR
): string[] => {
	mkdirSync(sharedDir, { recursive: true });
	const moved: string[] = [];
	for (const entry of SHARED_RELEASE_ENTRIES) {
		const legacy = join(repoDir, entry);
		const shared = join(sharedDir, entry);
		const legacyStat = lstatSync(legacy, { throwIfNoEntry: false });
		if (legacyStat?.isDirectory()) {
			if (existsSync(shared)) {
				log(
					`both ${legacy} and ${shared} exist; using ${shared} and leaving ${legacy} untouched`
				);
			} else {
				renameSync(legacy, shared);
				moved.push(entry);
				log(`moved ${legacy} -> ${shared}`);
			}
		}
		mkdirSync(shared, { recursive: true });
	}
	return moved;
};

/** Point every shared entry of a release at the shared directory. */
export const linkSharedEntries = (
	releaseDir: string,
	sharedDir: string = PLATFORM_SHARED_DIR
): void => {
	for (const entry of SHARED_RELEASE_ENTRIES) {
		const link = join(releaseDir, entry);
		const target = join(sharedDir, entry);
		const existing = lstatSync(link, { throwIfNoEntry: false });
		if (existing?.isSymbolicLink() && readlinkSync(link) === target) {
			continue;
		}
		if (existing) {
			rmSync(link, { force: true, recursive: true });
		}
		symlinkSync(target, link);
	}
};

/** Atomically repoint `current` (a symlink) at `releaseDir`. */
export const switchCurrent = (
	releaseDir: string,
	currentLink: string = PLATFORM_CURRENT_DIR
): void => {
	const staging = `${currentLink}.next`;
	rmSync(staging, { force: true });
	symlinkSync(releaseDir, staging);
	renameSync(staging, currentLink);
};

/**
 * Releases to delete: everything but the newest {@link KEEP_RELEASES}
 * (by mtime) and the one `keep` names; plus abandoned staging dirs.
 */
export const releasesToPrune = (
	releasesDir: string,
	keep: string
): string[] => {
	if (!existsSync(releasesDir)) {
		return [];
	}
	const entries = readdirSync(releasesDir, { withFileTypes: true }).filter(
		(entry) => entry.isDirectory()
	);
	const staging = entries
		.filter((entry) => entry.name.startsWith("."))
		.map((entry) => join(releasesDir, entry.name));
	const releases = entries
		.filter((entry) => !entry.name.startsWith("."))
		.map((entry) => {
			const path = join(releasesDir, entry.name);
			return { mtimeMs: statSync(path).mtimeMs, path };
		})
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const old = releases
		.slice(KEEP_RELEASES)
		.map((release) => release.path)
		.filter((path) => basename(path) !== basename(keep));
	return [...staging, ...old];
};

const installDependencies = (dir: string) =>
	retry("bun install", async () => {
		try {
			await run("bun", ["install", "--frozen-lockfile"], { cwd: dir });
		} catch {
			log("frozen install failed, retrying without --frozen-lockfile");
			await run("bun", ["install"], { cwd: dir });
		}
	});

/**
 * Fetch the configured commit and make it the current release; returns its
 * directory. A release that is already installed is reused as is (a crash
 * restart costs no reinstall).
 */
const prepareRelease = async (): Promise<string> => {
	const sha = await fetchCommit();
	migrateLegacyState();
	mkdirSync(PLATFORM_RELEASES_DIR, { recursive: true });
	const releaseDir = join(PLATFORM_RELEASES_DIR, sha);
	if (!existsSync(join(releaseDir, RELEASE_READY_MARKER))) {
		const staging = join(PLATFORM_RELEASES_DIR, `.staging-${sha}`);
		const archive = `${staging}.tar`;
		rmSync(staging, { force: true, recursive: true });
		rmSync(releaseDir, { force: true, recursive: true });
		mkdirSync(staging, { recursive: true });
		await run("git", [
			"-C",
			PLATFORM_REPO_DIR,
			"archive",
			"--format=tar",
			`--output=${archive}`,
			sha,
		]);
		await run("tar", ["-xf", archive, "-C", staging]);
		rmSync(archive, { force: true });
		linkSharedEntries(staging);
		await installDependencies(staging);
		writeFileSync(join(staging, RELEASE_READY_MARKER), `${sha}\n`);
		renameSync(staging, releaseDir);
	}
	linkSharedEntries(releaseDir);
	switchCurrent(releaseDir);
	log(`release ${sha} is current`);
	for (const path of releasesToPrune(PLATFORM_RELEASES_DIR, releaseDir)) {
		rmSync(path, { force: true, recursive: true });
		log(`pruned ${path}`);
	}
	return releaseDir;
};

// ---- Caddy -------------------------------------------------------------------

/** Default local port of the docs unit (./docs-site.ts `DOCS_PORT`). */
const DEFAULT_DOCS_PORT = 4000;
const PORT_NUMBER = /^[1-9]\d{1,4}$/;

/**
 * v6 OBS-2: the API's Prometheus endpoint (`METRICS_PATH` in
 * `@alchemy/shared/observability`; not imported so the supervisor bundle
 * stays free of the shared contract and zod).
 */
export const CADDY_METRICS_PATH = "/internal/metrics";

/**
 * The Caddyfile: TLS for app.<domain> (web, :3000), api.<domain> (API,
 * :3001, unbuffered for WebSockets/SSE) and, with PLATFORM_DOCS_HOST, the
 * docs site (v5 B8, PLATFORM_DOCS_PORT, default 4000). Pure.
 *
 * v6 OBS-2: on the API host, {@link CADDY_METRICS_PATH} is only forwarded
 * with an `Authorization: Bearer …` header; without one Caddy answers 404
 * itself, so the endpoint is never public even if the API's own
 * `METRICS_TOKEN` check were misconfigured. The API still compares the
 * bearer (constant time) and answers 404 when `METRICS_TOKEN` is unset.
 */
export const renderCaddyfile = (input: {
	readonly acmeEmail?: string | undefined;
	readonly apiHost: string;
	readonly appHost: string;
	readonly docsHost?: string | undefined;
	readonly docsPort?: number | undefined;
}): string => {
	const hosts = [input.appHost, input.apiHost, input.docsHost].filter(
		(host): host is string => Boolean(host)
	);
	for (const host of hosts) {
		if (!SAFE_HOST.test(host)) {
			throw new Error(`Refusing unsafe host name "${host}"`);
		}
	}
	const email = input.acmeEmail;
	const global =
		email && SAFE_HOST.test(email.replace("@", "."))
			? `{\n\temail ${email}\n}\n\n`
			: "";
	const docs = input.docsHost
		? `
${input.docsHost} {
\tencode zstd gzip
\treverse_proxy 127.0.0.1:${input.docsPort ?? DEFAULT_DOCS_PORT}
}
`
		: "";
	return `${global}${input.appHost} {
\tencode zstd gzip
\treverse_proxy 127.0.0.1:${WEB_PORT}
}

${input.apiHost} {
\tencode zstd gzip
\t@metricsWithoutBearer {
\t\tpath ${CADDY_METRICS_PATH} ${CADDY_METRICS_PATH}/*
\t\tnot header Authorization "Bearer *"
\t}
\trespond @metricsWithoutBearer 404
\treverse_proxy 127.0.0.1:${API_PORT} {
\t\tflush_interval -1
\t}
}
${docs}`;
};

const writeCaddyfile = async () => {
	const docsPortRaw = process.env.PLATFORM_DOCS_PORT?.trim();
	const caddyfile = renderCaddyfile({
		acmeEmail: process.env.PLATFORM_ACME_EMAIL,
		apiHost: required("PLATFORM_API_HOST"),
		appHost: required("PLATFORM_APP_HOST"),
		docsHost: process.env.PLATFORM_DOCS_HOST?.trim() || undefined,
		docsPort:
			docsPortRaw && PORT_NUMBER.test(docsPortRaw)
				? Number(docsPortRaw)
				: undefined,
	});
	mkdirSync("/etc/caddy", { recursive: true });
	writeFileSync("/etc/caddy/Caddyfile", caddyfile);
	try {
		await run("systemctl", ["reload-or-restart", "caddy"]);
	} catch (error) {
		log(`caddy reload failed (is caddy installed yet?): ${String(error)}`);
	}
};

// ---- backups (H13) ----------------------------------------------------------

interface BackupPayload {
	readonly config: BackupConfig;
	readonly databaseUrl: string;
}

const allBackupUnitFiles = (): string[] =>
	BACKUP_KINDS.flatMap((kind) => [
		`${backupUnitName(kind)}.service`,
		`${backupUnitName(kind)}.timer`,
	]);

const removeBackupUnits = (names: readonly string[]) => {
	const present = names.filter((name) =>
		existsSync(join(BACKUP_UNIT_DIR, name))
	);
	if (present.length === 0) {
		return;
	}
	spawnSync(
		"systemctl",
		["disable", "--now", ...present.filter((name) => name.endsWith(".timer"))],
		{ stdio: "inherit" }
	);
	for (const name of present) {
		rmSync(join(BACKUP_UNIT_DIR, name), { force: true });
	}
	spawnSync("systemctl", ["daemon-reload"], { stdio: "inherit" });
	log(`removed backup units: ${present.join(", ")}`);
};

/**
 * Install (PLATFORM_BACKUP_ENV_B64 set) or remove the backup timers. The
 * env file holds the restic credentials and DATABASE_URL: root-only.
 */
const configureBackups = async () => {
	const encoded = process.env.PLATFORM_BACKUP_ENV_B64 ?? "";
	if (!encoded) {
		removeBackupUnits(allBackupUnitFiles());
		return;
	}
	const payload = JSON.parse(
		Buffer.from(encoded, "base64").toString("utf8")
	) as BackupPayload;
	const installer = "/run/alchemy-backup-tools.sh";
	writeFileSync(
		installer,
		backupToolsInstallScript({ mongo: payload.config.mongo }),
		{ mode: 0o700 }
	);
	await run("/bin/bash", [installer]);
	mkdirSync("/etc/alchemy", { mode: 0o700, recursive: true });
	writeFileSync(
		BACKUP_ENV_FILE,
		backupEnvFile(payload.config, { databaseUrl: payload.databaseUrl }),
		{ mode: 0o600 }
	);
	chmodSync(BACKUP_ENV_FILE, 0o600);
	const units = backupUnits(payload.config);
	for (const unit of units) {
		writeFileSync(join(BACKUP_UNIT_DIR, unit.name), unit.content);
	}
	const wanted = new Set(units.map((unit) => unit.name));
	removeBackupUnits(allBackupUnitFiles().filter((name) => !wanted.has(name)));
	await run("systemctl", ["daemon-reload"]);
	await run("systemctl", [
		"enable",
		"--now",
		...units.map((unit) => unit.name).filter((name) => name.endsWith(".timer")),
	]);
	log(`backups to ${payload.config.repository} scheduled`);
};

// ---- API ----------------------------------------------------------------------

/** API process env for a release (exported for tests). */
export const apiEnvFor = (
	encoded: string,
	releaseDir: string
): NodeJS.ProcessEnv => {
	const decoded = encoded
		? (JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Record<
				string,
				string
			>)
		: {};
	return {
		ALCHEMY_BUNDLE_CACHE: PLATFORM_BUNDLE_CACHE_DIR,
		HOME: "/root",
		LANG: "C.UTF-8",
		PATH: RUNTIME_PATH,
		...decoded,
		// The concrete release, not the `current` symlink: a draining API
		// keeps deploying with the code it started with.
		ALCHEMY_REPO_ROOT: releaseDir,
	};
};

let currentChild: ChildProcess | undefined;
let stopping = false;

const superviseApi = async (releaseDir: string): Promise<never> => {
	const cwd = join(releaseDir, process.env.PLATFORM_API_DIR || "apps/server");
	const command = process.env.PLATFORM_API_COMMAND || "bun run src/index.ts";
	let delay = 1000;
	for (;;) {
		const startedAt = Date.now();
		log(`starting API: (cd ${cwd} && ${command})`);
		// `exec` so the API is this process's direct child and receives the
		// forwarded SIGTERM itself.
		const child = spawn("/bin/sh", ["-c", `exec ${command}`], {
			cwd,
			env: apiEnvFor(process.env.PLATFORM_API_ENV_B64 ?? "", releaseDir),
			stdio: "inherit",
		});
		currentChild = child;
		// biome-ignore lint/performance/noAwaitInLoops: one supervised child at a time
		const exit = await new Promise<string>((resolveExit) => {
			child.on("error", (error) =>
				resolveExit(`spawn error: ${error.message}`)
			);
			child.on("exit", (code, signal) => resolveExit(`${code ?? signal}`));
		});
		currentChild = undefined;
		if (stopping) {
			await new Promise<never>(() => undefined);
		}
		// Reset the backoff after a healthy run of at least a minute.
		delay =
			Date.now() - startedAt > 60_000
				? 1000
				: Math.min(delay * 2, MAX_RESTART_DELAY_MS);
		log(`API exited (${exit}); restarting in ${delay}ms`);
		await sleep(delay);
	}
};

/**
 * SIGTERM/SIGINT: stop restarting, let the API drain (forwarding the
 * signal when systemd only signals this process, `KillMode=mixed`), and
 * SIGKILL it shortly before systemd's own stop timeout.
 */
const handleStopSignals = (options: {
	forward: boolean;
	timeoutSec: number;
}) => {
	for (const signal of ["SIGTERM", "SIGINT"] as const) {
		process.once(signal, () => {
			stopping = true;
			const child = currentChild;
			log(`received ${signal}; waiting for the API to drain`);
			if (!child) {
				process.exit(0);
			}
			if (options.forward) {
				child.kill("SIGTERM");
			}
			const killAfterMs =
				Math.max(options.timeoutSec - KILL_MARGIN_SEC, 10) * 1000;
			setTimeout(() => {
				log("API did not stop in time; sending SIGKILL");
				child.kill("SIGKILL");
				process.exit(1);
			}, killAfterMs).unref();
			child.once("exit", () => process.exit(0));
		});
	}
};

/** Entry for the systemd unit. Never resolves. */
export const runPlatformSupervisor = async (): Promise<never> => {
	const timeoutSec = Number(process.env.PLATFORM_STOP_TIMEOUT_SEC) || 120;
	const dropIn = ensureStopBehaviour(timeoutSec);
	// Under the old KillMode=control-group systemd already signals the API;
	// forwarding would deliver a second SIGTERM.
	handleStopSignals({
		forward: dropIn || !process.env.INVOCATION_ID,
		timeoutSec,
	});
	// The unit's env file holds the platform secrets: keep it root-only.
	try {
		chmodSync(process.cwd(), 0o700);
		chmodSync(join(process.cwd(), "env"), 0o600);
	} catch {
		// not fatal (e.g. different working directory)
	}
	await writeCaddyfile();
	const releaseDir = await prepareRelease();
	try {
		await configureBackups();
	} catch (error) {
		log(`BACKUPS ARE NOT CONFIGURED: ${String(error)}`);
	}
	return superviseApi(releaseDir);
};

// ---------------------------------------------------------------------------
// declaration
// ---------------------------------------------------------------------------

const supervisorProps = Effect.serviceOption(PlatformDeployment).pipe(
	Effect.map(
		Option.match({
			onNone: () => ({
				main: import.meta.url,
				server: undefined as unknown as Server,
			}),
			onSome: (deployment) => ({
				env: deployment.env,
				// Only when pinned: a new prop would redeploy the unit.
				...(deployment.hostPublicKey === undefined
					? {}
					: { hostPublicKey: deployment.hostPublicKey }),
				main: import.meta.url,
				server: deployment.server,
			}),
		})
	)
);

export default class PlatformSupervisor extends Service<PlatformSupervisor>()(
	"Supervisor",
	supervisorProps,
	Effect.gen(function* () {
		const deployment = yield* Effect.serviceOption(PlatformDeployment);
		if (Option.isSome(deployment)) {
			yield* MountVolume(deployment.value.volume, {
				path: PLATFORM_VOLUME_PATH,
			});
		}
		const host = yield* ServerHost;
		yield* host.run(
			Effect.promise(() => runPlatformSupervisor()).pipe(Effect.asVoid)
		);
	}).pipe(Effect.provide(MountVolumeLive))
) {}
