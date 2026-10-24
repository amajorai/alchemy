import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Subprocess } from "bun";

import { createLogger, errorMessage } from "../../lib/logger";
import { stripAnsi } from "../job-log";
import { pipeLines } from "./process-output";
import type {
	DriverContext,
	DriverResult,
	DriverServer,
	ProvisionDriver,
} from "./types";

const log = createLogger("provisioner.local");

const AGENT_CONNECT_TIMEOUT_MS = 45_000;
const STOP_GRACE_MS = 20_000;

const HOST_ENV = [
	"PATH",
	"HOME",
	"USER",
	"LANG",
	"TMPDIR",
	"TERM",
	"BUN_INSTALL",
	"TZ",
	// Outbound proxy / CA settings, so mod downloads work behind a proxy.
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	// Dev only: lets local agents talk to a plain-http S3 (MinIO) on loopback.
	"AGENT_ALLOW_INSECURE_BACKUP_URLS",
] as const;

export interface LocalDriverOptions {
	/**
	 * Build id handed to spawned agents as `AGENT_BUILD_ID` (v4 F4). Local
	 * agents run from source, so without it every local agent would show
	 * as outdated. Read at spawn time (the API computes it at boot).
	 */
	agentBuildId?: () => string | null;
	controlPlaneUrl: string;
	/** Per-server data root (LOCAL_DATA_ROOT); default `<repoRoot>/.alchemy-local`. */
	dataRoot?: string;
	/**
	 * v5 e2e seam (E2E_TEST_ROUTES, never in production): agents write the
	 * game's pid to `<state>/game.pid` (`AGENT_E2E_PID_FILE`).
	 */
	e2ePidFile?: boolean;
	repoRoot: string;
	/**
	 * Waker serving a location (same lookup as the alchemy driver). When it
	 * yields an id, a hibernate with auto-wake keeps the server's loopback
	 * address "routed" to that waker, so `apps/waker` (or a direct call to
	 * the waker API) can wake it locally.
	 */
	resolveWakerServerId?: (
		location: string,
		serverId?: string
	) => Promise<string | null>;
}

/**
 * Loopback address a hibernated server is "routed" to the waker on: unique
 * per server (127.0.0.0/8 is all local on Linux; on macOS add an alias), so
 * several local servers never share a wake address. Running servers stay on
 * 127.0.0.1.
 */
export function wakeLoopbackFor(serverId: string): string {
	const digest = createHash("sha256").update(serverId).digest();
	const [a = 0, b = 0, c = 0] = digest;
	// Last octet 2..254 keeps clear of .0, .1 (127.0.0.1) and .255.
	return `127.${a}.${b}.${2 + (c % 253)}`;
}

interface Child {
	/** Forward output into the active job log while a job is running. */
	jobLog: ((line: string) => void) | null;
	proc: Subprocess<"ignore", "pipe", "pipe">;
}

/** Children survive `bun --hot` module reloads through a global registry. */
const registry = (() => {
	const key = Symbol.for("alchemy.local-driver.children");
	const g = globalThis as unknown as Record<
		symbol,
		Map<string, Child> | undefined
	>;
	g[key] ??= new Map<string, Child>();
	return g[key] as Map<string, Child>;
})();

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function signal(pid: number, sig: NodeJS.Signals, group = false): void {
	try {
		process.kill(group ? -pid : pid, sig);
	} catch {
		// Not running.
	}
}

async function waitDead(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isAlive(pid)) {
			return true;
		}
		await Bun.sleep(100);
	}
	return !isAlive(pid);
}

async function readPid(file: string): Promise<number | null> {
	try {
		const pid = Number((await readFile(file, "utf8")).trim());
		return Number.isInteger(pid) && pid > 1 ? pid : null;
	} catch {
		return null;
	}
}

function ignoreData(): void {
	// Port probes never receive data.
}

export function isPortFree(port: number): boolean {
	try {
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port,
			socket: { data: ignoreData },
		});
		server.stop(true);
		return true;
	} catch {
		return false;
	}
}

export function findFreePort(): number {
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: { data: ignoreData },
	});
	const { port } = server;
	server.stop(true);
	return port;
}

/**
 * Development driver: runs `apps/agent` as a child process per server with
 * the `process` runtime and the simulated game (`fake-game.ts`), storing
 * data under `<LOCAL_DATA_ROOT>/<slug>` (default `<repo>/.alchemy-local`).
 */
export class LocalDriver implements ProvisionDriver {
	readonly name = "local" as const;
	readonly networkJobsRedeployAgent = false;
	private readonly options: LocalDriverOptions;

	constructor(options: LocalDriverOptions) {
		this.options = options;
	}

	/** Result of a local hibernate: simulated waker routing when available. */
	private async hibernated(ctx: DriverContext): Promise<DriverResult> {
		const wakerServerId =
			ctx.server.autoWake?.enabled && this.options.resolveWakerServerId
				? await this.options.resolveWakerServerId(
						ctx.server.location,
						ctx.server._id.toString()
					)
				: null;
		if (wakerServerId) {
			const ipv4 = wakeLoopbackFor(ctx.server._id.toString());
			ctx.log(
				`Wake-on-connect: ${ipv4} is routed to waker ${wakerServerId} (simulated).`
			);
			return {
				hostname: null,
				ipv4,
				ipv6: null,
				wakerServerId,
			};
		}
		if (ctx.server.autoWake?.enabled) {
			ctx.log(
				"No waker is registered for this location; use Wake or Start to resume (or run apps/waker against this API)."
			);
		}
		return { hostname: null, ipv4: null, ipv6: null, wakerServerId: null };
	}

	dirs(slug: string) {
		const base = join(
			this.options.dataRoot ?? join(this.options.repoRoot, ".alchemy-local"),
			slug
		);
		return {
			backups: join(base, "backups"),
			base,
			data: join(base, "data"),
			state: join(base, "state"),
		};
	}

	async run(ctx: DriverContext): Promise<DriverResult> {
		if (ctx.scope === "network") {
			// No firewall or DNS locally: extra ports reach the process directly.
			ctx.log("Local driver: no firewall or DNS to reconcile.");
			return {};
		}
		switch (ctx.action) {
			case "deploy":
			case "wake":
			case "redeploy":
				return await this.start(ctx);
			case "hibernate":
				await this.stopAgent(ctx.server, ctx.log);
				return await this.hibernated(ctx);
			case "destroy": {
				await this.stopAgent(ctx.server, ctx.log);
				const { base } = this.dirs(ctx.server.slug);
				await rm(base, { force: true, recursive: true });
				ctx.log(`Removed ${base}`);
				return { hostname: null, ipv4: null, ipv6: null };
			}
			default:
				throw new Error(`Unsupported action ${String(ctx.action)}`);
		}
	}

	async recover(
		servers: DriverServer[],
		tokenFor: (server: DriverServer) => Promise<string>
	): Promise<void> {
		for (const server of servers) {
			const id = server._id.toString();
			if (registry.get(id)?.proc.exitCode === null) {
				continue;
			}
			try {
				const token = await tokenFor(server);
				await this.spawnAgent(
					server,
					token,
					server.localPort ?? findFreePort(),
					null
				);
				log.info("respawned local agent", { serverId: id, slug: server.slug });
			} catch (error) {
				log.error("failed to respawn local agent", {
					error: errorMessage(error),
					serverId: id,
				});
			}
		}
	}

	async shutdown(): Promise<void> {
		await Promise.all(
			[...registry.entries()].map(async ([id, child]) => {
				signal(child.proc.pid, "SIGTERM");
				if (!(await waitDead(child.proc.pid, 5000))) {
					signal(child.proc.pid, "SIGKILL");
				}
				registry.delete(id);
			})
		);
	}

	/** Synchronous best-effort kill for process exit handlers. */
	killAllSync(): void {
		for (const child of registry.values()) {
			signal(child.proc.pid, "SIGTERM");
		}
	}

	private async start(ctx: DriverContext): Promise<DriverResult> {
		const { server } = ctx;
		await this.stopAgent(server, ctx.log);
		let port = server.localPort ?? 0;
		if (!(port && isPortFree(port))) {
			port = findFreePort();
		}
		await ctx.updateServer({ localPort: port });
		const child = await this.spawnAgent(server, ctx.agentToken, port, ctx.log);
		ctx.log(
			`Waiting for the agent to connect (up to ${AGENT_CONNECT_TIMEOUT_MS / 1000}s)…`
		);
		const connected = await Promise.race([
			ctx.waitForAgent(AGENT_CONNECT_TIMEOUT_MS),
			child.proc.exited.then(() => false),
		]);
		child.jobLog = null;
		if (!connected) {
			const code = child.proc.exitCode;
			await this.stopAgent(server, ctx.log);
			throw new Error(
				code === null
					? "Agent did not connect to the control plane in time"
					: `Agent exited with code ${code} before connecting`
			);
		}
		ctx.log(`Agent connected; game will listen on 127.0.0.1:${port}`);
		return { hostname: "localhost", ipv4: "127.0.0.1", ipv6: null };
	}

	private async spawnAgent(
		server: DriverServer,
		token: string,
		port: number,
		jobLog: ((line: string) => void) | null
	): Promise<Child> {
		const id = server._id.toString();
		const dirs = this.dirs(server.slug);
		await Promise.all([
			mkdir(dirs.data, { recursive: true }),
			mkdir(dirs.backups, { recursive: true }),
			mkdir(dirs.state, { recursive: true }),
		]);
		await this.killStale(server);
		const repo = this.options.repoRoot;
		const env: Record<string, string> = {};
		for (const key of HOST_ENV) {
			const value = process.env[key];
			if (value) {
				env[key] = value;
			}
		}
		Object.assign(env, {
			AGENT_BACKUP_DIR: dirs.backups,
			AGENT_CONTROL_PLANE_URL: this.options.controlPlaneUrl,
			AGENT_DATA_DIR: dirs.data,
			AGENT_LOG_LEVEL: process.env.AGENT_LOG_LEVEL ?? "info",
			AGENT_METADATA_URL: "",
			AGENT_PROCESS_COMMAND: `bun "${join(repo, "apps", "agent", "src", "dev", "fake-game.ts")}"`,
			AGENT_RUNTIME: "process",
			AGENT_SERVER_ID: id,
			AGENT_STATE_DIR: dirs.state,
			AGENT_TOKEN: token,
			FAKE_GAME_PORT: String(port),
		});
		if (this.options.e2ePidFile && process.env.NODE_ENV !== "production") {
			env.AGENT_E2E_PID_FILE = join(dirs.state, "game.pid");
		}
		const buildId = this.options.agentBuildId?.();
		if (buildId) {
			env.AGENT_BUILD_ID = buildId;
		}
		const entry = join(repo, "apps", "agent", "src", "dev.ts");
		if (!existsSync(entry)) {
			throw new Error(`Agent entrypoint not found: ${entry}`);
		}
		const proc = Bun.spawn(["bun", entry], {
			cwd: repo,
			env,
			stderr: "pipe",
			stdin: "ignore",
			stdout: "pipe",
		});
		const child: Child = { jobLog, proc };
		registry.set(id, child);
		await writeFile(join(dirs.state, "agent.pid"), String(proc.pid)).catch(
			() => undefined
		);
		const onLine = (raw: string) => {
			const line = stripAnsi(raw);
			if (child.jobLog) {
				child.jobLog(`[agent] ${line}`);
			} else {
				log.debug("agent output", { line, slug: server.slug });
			}
		};
		pipeLines(proc.stdout, onLine).catch(() => undefined);
		pipeLines(proc.stderr, onLine).catch(() => undefined);
		proc.exited
			.then((code) => {
				if (registry.get(id) === child) {
					registry.delete(id);
				}
				log.info("local agent exited", { code, slug: server.slug });
			})
			.catch(() => undefined);
		return child;
	}

	/** Stop the agent (SIGTERM lets it stop the game gracefully), then clean up orphans. */
	private async stopAgent(
		server: DriverServer,
		jobLog: (line: string) => void
	): Promise<void> {
		const id = server._id.toString();
		const child = registry.get(id);
		if (child && child.proc.exitCode === null) {
			jobLog("Stopping local agent…");
			child.jobLog = jobLog;
			signal(child.proc.pid, "SIGTERM");
			if (!(await waitDead(child.proc.pid, STOP_GRACE_MS))) {
				jobLog("Agent did not stop in time; killing it");
				signal(child.proc.pid, "SIGKILL");
				await waitDead(child.proc.pid, 2000);
			}
			child.jobLog = null;
		}
		registry.delete(id);
		await this.killStale(server);
	}

	/** Kill agents/games left behind by a previous API process (pid files in the state dir). */
	private async killStale(server: DriverServer): Promise<void> {
		const { state } = this.dirs(server.slug);
		const agentPid = await readPid(join(state, "agent.pid"));
		if (agentPid && isAlive(agentPid) && !this.isOurChild(agentPid)) {
			signal(agentPid, "SIGTERM");
			if (!(await waitDead(agentPid, 10_000))) {
				signal(agentPid, "SIGKILL");
			}
		}
		const gamePid = await readPid(join(state, "game.pid"));
		if (gamePid && isAlive(gamePid)) {
			signal(gamePid, "SIGTERM", true);
			if (!(await waitDead(gamePid, 5000))) {
				signal(gamePid, "SIGKILL", true);
			}
		}
	}

	private isOurChild(pid: number): boolean {
		for (const child of registry.values()) {
			if (child.proc.pid === pid && child.proc.exitCode === null) {
				return true;
			}
		}
		return false;
	}
}
