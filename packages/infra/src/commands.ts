/**
 * Typed helpers for the API server's provisioner: build the exact `alchemy`
 * CLI invocation for the per-customer stack. Import via
 * `@alchemy/infra/commands`. This module is side-effect free and does NOT
 * import the stack itself (which validates GS_* env on load).
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { GameServerStackEnv } from "@alchemy/shared/api";

export type GameServerAction = "deploy" | "destroy";

export interface GameServerCommandOptions {
	/** Stack inputs (validated by the stack with `GameServerStackEnvSchema`). */
	env: GameServerStackEnv;
	/** Extra variables merged last (override everything else). */
	extraEnv?: Record<string, string>;
	/** Hetzner Cloud API token (Read & Write) used by Alchemy in CI mode. */
	hcloudToken: string;
	/** Absolute path of the monorepo root (cwd of the CLI; state lives in `<repoRoot>/.alchemy`). */
	repoRoot: string;
	/** Alchemy stage, normally `stageForSlug(slug)`. */
	stage: string;
	/**
	 * Current size of the server's data Volume in GB (the `volumeGb` output
	 * of its last deploy). Sent as the `GS_VOLUME_GB` floor (together with
	 * any platform-wide floor, the larger wins) so a plan change can never
	 * shrink the Volume — Hetzner cannot shrink, Alchemy would REPLACE it
	 * and lose the data. Always pass it once known.
	 */
	volumeGbFloor?: number | null;
}

/**
 * Outputs printed at the end of a game-server deploy (see game-server.ts).
 * Values are strings/numbers/null in the CLI output.
 */
export const GAME_SERVER_OUTPUT_KEYS = [
	"address",
	/** v5 B4: per-server extras Firewall next to the shared game Firewall, else null. */
	"extrasFirewallId",
	"firewallId",
	"floatingIpId",
	/** v7 L5: `SHA256:…` of the VM's pinned SSH host key; null without GS_HOST_KEYS. */
	"hostKeyFingerprint",
	/** v7 L5: the pinned `ssh-ed25519 <base64> <comment>` line; null without GS_HOST_KEYS. */
	"hostKeyPublic",
	"hostname",
	"ipv4",
	"ipv6",
	"running",
	"serverId",
	"unitName",
	"volumeGb",
	"volumeId",
	"wakerServerId",
] as const;
export type GameServerOutputKey = (typeof GAME_SERVER_OUTPUT_KEYS)[number];

export interface GameServerCommand {
	cmd: string[];
	cwd: string;
	env: Record<string, string>;
}

/** Alchemy stage names must match `[a-z0-9]+([-_a-z0-9]+)*` (case-insensitive). */
const STAGE_PATTERN = /^[a-z0-9]+([-_a-z0-9]+)*$/i;
const NON_STAGE_CHARS = /[^a-z0-9_-]+/g;
const REPEATED_DASH = /-{2,}/g;
const EDGE_SEPARATORS = /^[-_]+|[-_]+$/g;
const MAX_STAGE_LENGTH = 48;

/**
 * Host-level variables forwarded from the provisioner's own environment so
 * the CLI child process works (PATH to find bun/ssh, HOME for caches) and
 * platform-wide stack options reach every game server stack.
 */
const PASSTHROUGH_ENV = [
	"PATH",
	"HOME",
	"USER",
	"TMPDIR",
	"LANG",
	"SSL_CERT_FILE",
	"NODE_EXTRA_CA_CERTS",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"BUN_INSTALL",
	// State backend (see packages/infra/src/state.ts).
	"ALCHEMY_STATE",
	"ALCHEMY_STATE_URL",
	// Optional, platform-wide game-server stack knobs (see game-server.ts).
	"GS_SSH_ALLOWED_CIDRS",
	"GS_STABLE_IP",
	"GS_DNS_ZONE_ID",
	"GS_RETAIN_VOLUME",
	"GS_VOLUME_GB",
	// Platform-wide defaults of contract knobs (v3 H2/H4); a value in the
	// stack env passed by the provisioner wins.
	"GS_ALLOW_SMTP",
	"GS_USERNS_REMAP",
	// Shared agent bundle cache (v3 F4, see bun-bundle.ts).
	"ALCHEMY_BUNDLE_CACHE",
] as const;

/**
 * Stage for a game server slug: `gs-<slug>`, sanitized to what Alchemy
 * accepts (letters, digits, `-`, `_`; must start/end alphanumeric).
 */
export function stageForSlug(slug: string): string {
	const cleaned = slug
		.toLowerCase()
		.replace(NON_STAGE_CHARS, "-")
		.replace(REPEATED_DASH, "-")
		.replace(EDGE_SEPARATORS, "");
	if (cleaned.length === 0) {
		throw new Error(`Cannot derive an Alchemy stage from slug "${slug}"`);
	}
	const stage = `gs-${cleaned}`
		.slice(0, MAX_STAGE_LENGTH)
		.replace(EDGE_SEPARATORS, "");
	if (!STAGE_PATTERN.test(stage)) {
		throw new Error(`Derived stage "${stage}" is not a valid Alchemy stage`);
	}
	return stage;
}

/** Absolute path of the per-customer stack entrypoint. */
export function gameServerStackPath(repoRoot: string): string {
	return join(resolve(repoRoot), "packages", "infra", "src", "game-server.ts");
}

/**
 * Locate the alchemy CLI (`alchemy/bin/cli.js`) installed for
 * `packages/infra`, walking up `node_modules` like Node resolution does.
 * Never falls back to `bun x alchemy` from the repo root, which would
 * download an arbitrary version from npm.
 */
export function resolveAlchemyCli(repoRoot: string): string {
	let dir = join(resolve(repoRoot), "packages", "infra");
	for (;;) {
		const candidate = join(dir, "node_modules", "alchemy", "bin", "cli.js");
		if (existsSync(candidate)) {
			return candidate;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			throw new Error(
				`alchemy CLI not found under ${repoRoot} (run "bun install" at the repo root)`
			);
		}
		dir = parent;
	}
}

/** `GameServerStackEnv` -> string env, dropping unset optionals. */
export function gameServerEnvVars(
	env: GameServerStackEnv
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && value !== null && value !== "") {
			out[key] = String(value);
		}
	}
	return out;
}

/** The larger of the platform-wide GS_VOLUME_GB and the server's current size. */
function combinedVolumeFloor(
	platformFloor: string | undefined,
	serverFloor: number | null | undefined
): number | undefined {
	const candidates: number[] = [];
	const platform = platformFloor ? Number(platformFloor) : Number.NaN;
	if (Number.isInteger(platform) && platform > 0) {
		candidates.push(platform);
	}
	if (serverFloor !== undefined && serverFloor !== null) {
		if (!Number.isInteger(serverFloor) || serverFloor < 0) {
			throw new Error(
				`volumeGbFloor must be a non-negative integer (got ${serverFloor})`
			);
		}
		candidates.push(serverFloor);
	}
	return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

/**
 * Build the CLI invocation for deploying (create / wake / hibernate / update
 * — `env.GS_RUNNING` selects running vs hibernated) or destroying a game
 * server stage. Run `cmd` with `cwd` and EXACTLY `env` (do not merge the
 * whole parent environment: it may contain unrelated secrets).
 *
 * ```ts
 * const { cmd, cwd, env } = buildGameServerCommand("deploy", { repoRoot, stage: stageForSlug(slug), env: stackEnv, hcloudToken });
 * const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
 * ```
 *
 * Exit code 0 = success. Deploy prints the stack outputs at the end
 * ({@link GAME_SERVER_OUTPUT_KEYS}).
 *
 * Hibernate: `GS_RUNNING=false`, plus `GS_WAKER_SERVER_ID=<id>` (the waker
 * VM of the server's location) to route the Floating IP to the waker
 * instead of leaving it unassigned. Wake: `GS_RUNNING=true` without it.
 * Plan change: deploy with the new `GS_PLAN_ID` while hibernated (the
 * Volume grows detached, the next wake creates the new server type) — see
 * packages/infra/README.md.
 */
export function buildGameServerCommand(
	action: GameServerAction,
	opts: GameServerCommandOptions
): GameServerCommand {
	if (action !== "deploy" && action !== "destroy") {
		throw new Error(`Unsupported action "${String(action)}"`);
	}
	if (!opts.hcloudToken) {
		throw new Error("hcloudToken is required");
	}
	if (!STAGE_PATTERN.test(opts.stage)) {
		throw new Error(`Invalid Alchemy stage "${opts.stage}"`);
	}
	const repoRoot = resolve(opts.repoRoot);

	const env: Record<string, string> = {};
	for (const key of PASSTHROUGH_ENV) {
		const value = process.env[key];
		if (value !== undefined && value !== "") {
			env[key] = value;
		}
	}
	Object.assign(env, gameServerEnvVars(opts.env), {
		// CI mode: no TUI/prompts, Hetzner credentials from HCLOUD_TOKEN.
		CI: "true",
		HCLOUD_TOKEN: opts.hcloudToken,
		NO_COLOR: "1",
	});
	const volumeFloor = combinedVolumeFloor(env.GS_VOLUME_GB, opts.volumeGbFloor);
	if (volumeFloor !== undefined) {
		env.GS_VOLUME_GB = String(volumeFloor);
	}
	Object.assign(env, opts.extraEnv ?? {});

	return {
		cmd: [
			"bun",
			resolveAlchemyCli(repoRoot),
			action,
			"--config",
			gameServerStackPath(repoRoot),
			"--stage",
			opts.stage,
			"--yes",
			"--no-input",
		],
		cwd: repoRoot,
		env,
	};
}
