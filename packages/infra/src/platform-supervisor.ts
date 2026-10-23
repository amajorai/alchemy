/**
 * Control-plane supervisor: a background `Hetzner.Service` (systemd unit,
 * Node 26) on the "control" VM of the Platform stack (root alchemy.run.ts).
 *
 * The API server's provisioner shells out to the alchemy CLI with this
 * repo's infra sources, so the API runs from a git checkout instead of a
 * bundle. On every (re)start this unit:
 *
 *   1. checks out PLATFORM_REPO_URL @ PLATFORM_REPO_REF into
 *      /mnt/platform/repo (on the persistent state Volume, so `.alchemy/`
 *      game-server state and `.alchemy-local/` survive VM replacement),
 *   2. runs `bun install`,
 *   3. writes /etc/caddy/Caddyfile (TLS for app.<domain> / api.<domain>)
 *      and reloads Caddy,
 *   4. runs the API (`bun run src/index.ts` in apps/server) as a child
 *      process with the platform secrets and restarts it if it exits.
 *
 * Alchemy redeploys (and therefore restarts) the unit whenever its env
 * changes — CI passes the commit SHA as PLATFORM_RELEASE so every deploy
 * pulls. Like the agent wrapper, props are read from an optional service
 * provided by the stack, so the bundle needs no plan-time inputs.
 */

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MountVolume, MountVolumeLive } from "alchemy/Hetzner/MountVolume";
import type { Server } from "alchemy/Hetzner/Server";
import { Service } from "alchemy/Hetzner/Service";
import type { Volume } from "alchemy/Hetzner/Volume";
import { ServerHost } from "alchemy/Server/Process";
import { Context, Effect, Option } from "effect";

export const PLATFORM_VOLUME_PATH = "/mnt/platform";
export const PLATFORM_REPO_DIR = `${PLATFORM_VOLUME_PATH}/repo`;
export const API_PORT = 3001;
export const WEB_PORT = 3000;

const RUNTIME_PATH =
	"/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.bun/bin";
const MAX_RESTART_DELAY_MS = 60_000;
const SAFE_HOST = /^[a-z0-9.-]+$/i;

export interface PlatformDeploymentShape {
	readonly env: Record<string, unknown>;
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

const syncRepo = async () => {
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
	// Untracked runtime state (.alchemy/, .alchemy-local/, node_modules) is
	// left alone: no `git clean`.
	await git("checkout", "--force", "--detach", "FETCH_HEAD");
	await git("reset", "--hard", "FETCH_HEAD");
	await retry("bun install", async () => {
		try {
			await run("bun", ["install", "--frozen-lockfile"], {
				cwd: PLATFORM_REPO_DIR,
			});
		} catch {
			log("frozen install failed, retrying without --frozen-lockfile");
			await run("bun", ["install"], { cwd: PLATFORM_REPO_DIR });
		}
	});
};

const writeCaddyfile = async () => {
	const appHost = required("PLATFORM_APP_HOST");
	const apiHost = required("PLATFORM_API_HOST");
	for (const host of [appHost, apiHost]) {
		if (!SAFE_HOST.test(host)) {
			throw new Error(`Refusing unsafe host name "${host}"`);
		}
	}
	const email = process.env.PLATFORM_ACME_EMAIL;
	const global =
		email && SAFE_HOST.test(email.replace("@", "."))
			? `{\n\temail ${email}\n}\n\n`
			: "";
	const caddyfile = `${global}${appHost} {
\tencode zstd gzip
\treverse_proxy 127.0.0.1:${WEB_PORT}
}

${apiHost} {
\tencode zstd gzip
\treverse_proxy 127.0.0.1:${API_PORT} {
\t\tflush_interval -1
\t}
}
`;
	mkdirSync("/etc/caddy", { recursive: true });
	writeFileSync("/etc/caddy/Caddyfile", caddyfile);
	try {
		await run("systemctl", ["reload-or-restart", "caddy"]);
	} catch (error) {
		log(`caddy reload failed (is caddy installed yet?): ${String(error)}`);
	}
};

const apiEnv = (): NodeJS.ProcessEnv => {
	const encoded = process.env.PLATFORM_API_ENV_B64 ?? "";
	const decoded = encoded
		? (JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Record<
				string,
				string
			>)
		: {};
	return {
		HOME: "/root",
		LANG: "C.UTF-8",
		PATH: RUNTIME_PATH,
		...decoded,
	};
};

let currentChild: ChildProcess | undefined;

const superviseApi = async (): Promise<never> => {
	const cwd = join(
		PLATFORM_REPO_DIR,
		process.env.PLATFORM_API_DIR || "apps/server"
	);
	const command = process.env.PLATFORM_API_COMMAND || "bun run src/index.ts";
	let delay = 1000;
	for (;;) {
		const startedAt = Date.now();
		log(`starting API: (cd ${cwd} && ${command})`);
		const child = spawn("/bin/sh", ["-c", command], {
			cwd,
			env: apiEnv(),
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
		// Reset the backoff after a healthy run of at least a minute.
		delay =
			Date.now() - startedAt > 60_000
				? 1000
				: Math.min(delay * 2, MAX_RESTART_DELAY_MS);
		log(`API exited (${exit}); restarting in ${delay}ms`);
		await sleep(delay);
	}
};

const forwardSignals = () => {
	for (const signal of ["SIGTERM", "SIGINT"] as const) {
		process.once(signal, () => {
			log(`received ${signal}, stopping API`);
			currentChild?.kill("SIGTERM");
			setTimeout(() => process.exit(0), 10_000).unref();
			if (!currentChild) {
				process.exit(0);
			}
			currentChild.once("exit", () => process.exit(0));
		});
	}
};

/** Entry for the systemd unit. Never resolves. */
export const runPlatformSupervisor = async (): Promise<never> => {
	forwardSignals();
	// The unit's env file holds the platform secrets: keep it root-only.
	try {
		chmodSync(join(process.cwd(), "env"), 0o600);
	} catch {
		// not fatal (e.g. different working directory)
	}
	await writeCaddyfile();
	await syncRepo();
	return superviseApi();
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
