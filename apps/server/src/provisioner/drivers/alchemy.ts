import { serverStaticIp } from "@alchemy/db/dto";
import { buildGameServerCommand, stageForSlug } from "@alchemy/infra/commands";
import type { GameServerStackEnv } from "@alchemy/shared/api";
import { volumeFloorGb } from "@alchemy/shared/plans";
import { formatExtraPortsEnv } from "@alchemy/shared/ports";

import { createLogger } from "../../lib/logger";
import { sftpActive } from "../../lib/runtime-config";
import { stripAnsi } from "../job-log";
import { startsVm } from "../lifecycle";
import { pipeLines } from "./process-output";
import {
	type DriverContext,
	type DriverResult,
	hibernatedForStack,
	type ProvisionDriver,
} from "./types";

const log = createLogger("provisioner.alchemy");

export const ALCHEMY_TIMEOUT_MS = 30 * 60_000;
/** v5 H13: wait before rerunning a deploy whose SSH was not up yet. */
export const SSH_RETRY_DELAY_MS = 30_000;
const SSH_NOT_READY =
	/ssh exited (?:with code )?255|Connection refused|banner/i;

/** v5 H13: whether a failed deploy's output says SSH was not up yet. */
export function isSshNotReady(output: string): boolean {
	return SSH_NOT_READY.test(stripAnsi(output));
}

/** A failed CLI run, with its output (for the SSH retry). */
export class CliFailure extends Error {
	readonly output: string;

	constructor(message: string, output: string) {
		super(message);
		this.name = "CliFailure";
		this.output = output;
	}
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}
const KILL_GRACE_MS = 15_000;
/** How long a fresh VM may take to boot, run cloud-init (Bun + docker) and say hello. */
export const AGENT_CONNECT_TIMEOUT_MS = 10 * 60_000;

const OUTPUT_KEYS = [
	"ipv4",
	"ipv6",
	"hostname",
	"serverId",
	"volumeId",
	"firewallId",
	"floatingIpId",
	"volumeGb",
	"wakerServerId",
] as const;
type OutputKey = (typeof OUTPUT_KEYS)[number];
const OUTPUT_PATTERN = new RegExp(
	String.raw`["']?\b(${OUTPUT_KEYS.join("|")})\b["']?\s*[:=]\s*["']?([A-Za-z0-9.:_-]+)["']?`,
	"g"
);
const NULLISH = new Set(["null", "undefined", "none", ""]);

export interface AlchemyDriverOptions {
	/** Wait this long for the agent after a VM-starting deploy (default 10 min). */
	agentConnectTimeoutMs?: number;
	controlPlaneUrl: string;
	dnsZone: string | null;
	hcloudToken: string;
	repoRoot: string;
	/**
	 * v5 B4: the shared Firewall of a game (`GS_FIREWALL_ID`), or null while
	 * CustomerBase has none for it (the stage keeps its own Firewall).
	 */
	resolveGameFirewallId?: (gameId: string) => Promise<string | null>;
	/**
	 * Hetzner id of the waker VM a hibernating server of `location` is
	 * routed to (F1; v5 H5: the least-loaded live waker of its zone), or
	 * null when there is none or every one is full. `serverId` is the
	 * server itself (its own Floating IP does not add to the load).
	 */
	resolveWakerServerId?: (
		location: string,
		serverId?: string
	) => Promise<string | null>;
	sshKeys: string | null;
	/** v5 H13: delay before the SSH retry (tests); default 30 s. */
	sshRetryDelayMs?: number;
	/** Platform-wide `GS_STABLE_IP` (false: no Floating IP, so no waker). */
	stableIp?: boolean;
	timeoutMs?: number;
}

/**
 * Whether the deploy leaves no VM: a hibernate, or a network job of a
 * hibernated server (v4).
 */
export function keepsVmDown(
	ctx: Pick<DriverContext, "action" | "scope" | "server">
): boolean {
	return (
		ctx.action === "hibernate" ||
		(ctx.scope === "network" && hibernatedForStack(ctx.server))
	);
}

/** A real Hetzner server id: positive, no leading zero (rejects "0"). */
const NUMERIC_ID = /^[1-9]\d{0,11}$/;
/** A Hetzner server type name (`cpx31`), as `GS_SERVER_TYPE` accepts it. */
const SERVER_TYPE = /^[a-z]{2,4}\d{1,3}$/;

/**
 * v5 B1 shrank plan Volumes: a Volume that exists without a recorded size
 * is floored at its pre-v5 size (`volumeFloorGb`) so it never shrinks.
 */
export function volumeFloorFor(
	ctx: Pick<DriverContext, "action" | "server">
): number {
	return volumeFloorGb({
		planId: ctx.server.planId,
		storedVolumeGb: ctx.server.hetzner?.volumeGb,
		volumeExists:
			ctx.action !== "deploy" ||
			Boolean(ctx.server.hetzner?.volumeId) ||
			typeof ctx.server.hetzner?.volumeGb === "number",
	});
}

/**
 * v5 B2: whether the server's stack gets a Floating IP: the platform
 * allows them (`GS_STABLE_IP` not "false") and the server has the Static
 * IP add-on (pre-v5 servers have it; trials never do).
 */
export function stackHasStableIp(
	server: Pick<DriverContext["server"], "staticIp" | "trial">,
	platformStableIp: boolean | undefined
): boolean {
	return platformStableIp !== false && serverStaticIp(server);
}

/**
 * v5: a network-scope job (`redeploy`, DNS / firewall / ports) of a server
 * whose VM keeps running. It must never replace the VM, so the stack gets
 * `GS_NETWORK_ONLY=true` (it fails at plan time instead) and keeps the
 * Static IP setting that is deployed (a Floating IP recorded or not); a
 * Static IP change applies with a hibernate + wake.
 */
export function isRunningNetworkJob(
	ctx: Pick<DriverContext, "action" | "scope" | "server">
): boolean {
	return ctx.scope === "network" && !keepsVmDown(ctx);
}

/** Parse the stack outputs Alchemy prints at the end of a deploy (best effort). */
export function parseStackOutputs(
	text: string
): Partial<Record<OutputKey, string>> {
	const out: Partial<Record<OutputKey, string>> = {};
	for (const match of stripAnsi(text).matchAll(OUTPUT_PATTERN)) {
		const key = match[1] as OutputKey;
		const value = match[2] ?? "";
		if (!NULLISH.has(value.toLowerCase())) {
			out[key] = value;
		}
	}
	return out;
}

/** DriverResult of a successful deploy from the parsed stack outputs. */
export function deployResult(
	ctx: Pick<DriverContext, "action" | "scope" | "server">,
	outputs: Partial<Record<OutputKey, string>>,
	wakerServerId: string | null
): DriverResult {
	const result: DriverResult = {
		hetzner: {
			...(outputs.firewallId ? { firewallId: outputs.firewallId } : {}),
			...(outputs.floatingIpId ? { floatingIpId: outputs.floatingIpId } : {}),
			...(outputs.volumeId ? { volumeId: outputs.volumeId } : {}),
			...volumeGbOutput(outputs.volumeGb),
			serverId: keepsVmDown(ctx)
				? null
				: (outputs.serverId ?? ctx.server.hetzner?.serverId ?? null),
		},
	};
	if (outputs.ipv4) {
		result.ipv4 = outputs.ipv4;
	}
	if (outputs.ipv6) {
		result.ipv6 = outputs.ipv6;
	}
	if (outputs.hostname) {
		result.hostname = outputs.hostname;
	}
	if (keepsVmDown(ctx)) {
		result.wakerServerId = outputs.wakerServerId ?? wakerServerId;
	}
	return result;
}

function volumeGbOutput(value: string | undefined): { volumeGb?: number } {
	const size = value ? Number(value) : Number.NaN;
	return Number.isInteger(size) && size > 0 ? { volumeGb: size } : {};
}

/**
 * Runs `alchemy deploy|destroy packages/infra/src/game-server.ts --stage gs-<slug>`
 * for each job (one Alchemy stage per customer server).
 */
export class AlchemyDriver implements ProvisionDriver {
	readonly name = "alchemy" as const;
	readonly networkJobsRedeployAgent = true;
	private readonly options: AlchemyDriverOptions;

	constructor(options: AlchemyDriverOptions) {
		this.options = options;
	}

	/** The waker id for a hibernation, when the server wants wake-on-connect. */
	async wakerFor(ctx: DriverContext): Promise<string | null> {
		const { resolveWakerServerId, stableIp } = this.options;
		if (
			!(
				keepsVmDown(ctx) &&
				stackHasStableIp(ctx.server, stableIp) &&
				ctx.server.autoWake?.enabled &&
				resolveWakerServerId
			)
		) {
			return null;
		}
		const id = await resolveWakerServerId(
			ctx.server.location,
			ctx.server._id.toString()
		);
		return id && NUMERIC_ID.test(id) ? id : null;
	}

	/**
	 * v5 B4: the game's shared Firewall id (null = per-server Firewall). A
	 * failed lookup throws (a retryable provider error) instead of moving
	 * the server off the shared Firewall.
	 */
	async firewallFor(ctx: DriverContext): Promise<string | null> {
		const { resolveGameFirewallId } = this.options;
		if (!resolveGameFirewallId) {
			return null;
		}
		try {
			const id = await resolveGameFirewallId(ctx.server.gameId);
			return id && NUMERIC_ID.test(id) ? id : null;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.log(
				`Shared game Firewall lookup failed (${message}); retrying later`
			);
			throw error instanceof Error ? error : new Error(message);
		}
	}

	stackEnv(
		ctx: DriverContext,
		wakerServerId: string | null = null,
		firewallId: string | null = null
	): GameServerStackEnv {
		const { server } = ctx;
		const override = server.serverTypeOverride ?? null;
		const down = keepsVmDown(ctx);
		const extraPorts = formatExtraPortsEnv(server.extraPorts ?? []);
		const label =
			this.options.dnsZone && server.subdomain ? server.subdomain : undefined;
		return {
			GS_AGENT_TOKEN: ctx.agentToken,
			GS_CONTROL_PLANE_URL: this.options.controlPlaneUrl,
			GS_DNS_ZONE: this.options.dnsZone ?? undefined,
			// v4 F13: extra public ports on the Firewall.
			GS_EXTRA_PORTS: extraPorts === "" ? undefined : extraPorts,
			// v5 B4: the game's shared Firewall (CustomerBase).
			GS_FIREWALL_ID: firewallId ?? undefined,
			GS_GAME_ID: server.gameId,
			// v4 F5: vanity label records next to the slug's.
			GS_HOSTNAME_LABEL: label,
			GS_LOCATION: server.location,
			GS_PLAN_ID: server.planId,
			GS_RUNNING: down ? "false" : "true",
			GS_SERVER_ID: server._id.toString(),
			// v5 B3: a capacity fallback wake runs on a CPX type with the same RAM.
			GS_SERVER_TYPE:
				override && SERVER_TYPE.test(override) && !down ? override : undefined,
			// v4 F9: 2022/tcp only once the agent runs the SFTP server.
			GS_SFTP_ENABLED: sftpActive(server, server.agent?.features)
				? "1"
				: undefined,
			GS_SLUG: server.slug,
			GS_SSH_KEYS: this.options.sshKeys ?? undefined,
			// v5 B2: per server (wins over the platform passthrough); a running
			// network job keeps what is deployed (see isRunningNetworkJob).
			GS_STABLE_IP: this.stableIpFor(ctx) ? "true" : "false",
			GS_WAKER_SERVER_ID: down && wakerServerId ? wakerServerId : undefined,
		};
	}

	/**
	 * `GS_STABLE_IP` of a job: the server's Static IP setting, except for a
	 * running network job, which keeps the deployed one (a Floating IP
	 * recorded for the server).
	 */
	stableIpFor(
		ctx: Pick<DriverContext, "action" | "scope" | "server">
	): boolean {
		if (isRunningNetworkJob(ctx)) {
			return (
				this.options.stableIp !== false &&
				Boolean(ctx.server.hetzner?.floatingIpId)
			);
		}
		return stackHasStableIp(ctx.server, this.options.stableIp);
	}

	/** The CLI invocation of a job (env included). */
	command(
		ctx: DriverContext,
		wakerServerId: string | null = null,
		firewallId: string | null = null
	) {
		const cliAction = ctx.action === "destroy" ? "destroy" : "deploy";
		return buildGameServerCommand(cliAction, {
			env: this.stackEnv(ctx, wakerServerId, firewallId),
			// v5: the stack refuses a plan that would replace a running VM.
			...(cliAction === "deploy" && isRunningNetworkJob(ctx)
				? { extraEnv: { GS_NETWORK_ONLY: "true" } }
				: {}),
			hcloudToken: this.options.hcloudToken,
			repoRoot: this.options.repoRoot,
			stage: stageForSlug(ctx.server.slug),
			volumeGbFloor: volumeFloorFor(ctx),
		});
	}

	async run(ctx: DriverContext): Promise<DriverResult> {
		const cliAction = ctx.action === "destroy" ? "destroy" : "deploy";
		const stage = stageForSlug(ctx.server.slug);
		const wakerServerId =
			cliAction === "deploy" ? await this.wakerFor(ctx) : null;
		const firewallId =
			cliAction === "deploy" ? await this.firewallFor(ctx) : null;
		const command = this.command(ctx, wakerServerId, firewallId);
		ctx.log(
			`$ alchemy ${cliAction} --stage ${stage} (GS_RUNNING=${command.env.GS_RUNNING ?? "-"}${wakerServerId ? `, waker ${wakerServerId}` : ""})`
		);
		let output: string;
		try {
			output = await this.runCli(ctx, command, cliAction);
		} catch (error) {
			// v5 H13: a fresh VM whose SSH is not up yet fails the first
			// apply; resources are adopted by id or name, so rerun once.
			if (
				!(error instanceof CliFailure) ||
				cliAction !== "deploy" ||
				ctx.signal.aborted ||
				!isSshNotReady(error.output)
			) {
				throw error;
			}
			ctx.log(
				`SSH was not ready on the new VM; retrying the deploy once in ${Math.round((this.options.sshRetryDelayMs ?? SSH_RETRY_DELAY_MS) / 1000)}s`
			);
			await abortableDelay(
				this.options.sshRetryDelayMs ?? SSH_RETRY_DELAY_MS,
				ctx.signal
			);
			if (ctx.signal.aborted) {
				throw new Error(`alchemy ${cliAction} was aborted`);
			}
			output = await this.runCli(ctx, command, cliAction);
		}
		if (cliAction === "destroy") {
			return {
				hetzner: {
					firewallId: null,
					floatingIpId: null,
					serverId: null,
					volumeGb: null,
					volumeId: null,
				},
				ipv4: null,
				ipv6: null,
				wakerServerId: null,
			};
		}
		const outputs = parseStackOutputs(output);
		log.info("alchemy deploy finished", {
			outputs,
			serverId: ctx.server._id.toString(),
			stage,
		});
		const result = deployResult(ctx, outputs, wakerServerId);
		// v5 B2: a stack deployed without a stable IP has no Floating IP left
		// (a stale id would make the next running network job keep one).
		if (command.env.GS_STABLE_IP === "false" && result.hetzner) {
			result.hetzner.floatingIpId = null;
		}
		if (startsVm(ctx.action) && !keepsVmDown(ctx)) {
			await this.awaitAgent(ctx, result);
		}
		return result;
	}

	/** Run the alchemy CLI once; resolves with its output, throws `CliFailure`. */
	private async runCli(
		ctx: DriverContext,
		command: { cmd: string[]; cwd: string; env: Record<string, string> },
		cliAction: "deploy" | "destroy"
	): Promise<string> {
		const proc = Bun.spawn(command.cmd, {
			cwd: command.cwd,
			env: command.env,
			stderr: "pipe",
			stdin: "ignore",
			stdout: "pipe",
		});
		let output = "";
		const tail: string[] = [];
		const onLine = (raw: string) => {
			const line = stripAnsi(raw);
			output += `${line}\n`;
			if (output.length > 512 * 1024) {
				output = output.slice(-256 * 1024);
			}
			tail.push(line);
			if (tail.length > 30) {
				tail.shift();
			}
			ctx.log(line);
		};
		let timedOut = false;
		const kill = () => {
			proc.kill("SIGTERM");
			setTimeout(() => {
				if (proc.exitCode === null) {
					proc.kill("SIGKILL");
				}
			}, KILL_GRACE_MS).unref?.();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, this.options.timeoutMs ?? ALCHEMY_TIMEOUT_MS);
		const onAbort = () => kill();
		ctx.signal.addEventListener("abort", onAbort, { once: true });
		try {
			const [exitCode] = await Promise.all([
				proc.exited,
				pipeLines(proc.stdout, onLine),
				pipeLines(proc.stderr, onLine),
			]);
			if (timedOut) {
				throw new Error(
					`alchemy ${cliAction} timed out after ${Math.round((this.options.timeoutMs ?? ALCHEMY_TIMEOUT_MS) / 60_000)} min`
				);
			}
			if (ctx.signal.aborted) {
				throw new Error(`alchemy ${cliAction} was aborted`);
			}
			if (exitCode !== 0) {
				const lastLines = tail
					.filter((l) => l.trim() !== "")
					.slice(-12)
					.join("\n");
				throw new CliFailure(
					`alchemy ${cliAction} exited with code ${exitCode}\n${lastLines}`,
					output
				);
			}
		} finally {
			clearTimeout(timer);
			ctx.signal.removeEventListener("abort", onAbort);
		}
		return output;
	}

	/**
	 * The CLI exiting only means the VM exists. Wait for the agent's hello so a
	 * broken boot (cloud-init, control-plane URL, TLS) fails the job (retry, then
	 * `error`) instead of leaving the server in provisioning/waking forever.
	 */
	private async awaitAgent(
		ctx: DriverContext,
		result: DriverResult
	): Promise<void> {
		// Persist the stack outputs first: a failure does not apply DriverResult.
		await ctx.updateServer({
			...(result.ipv4 ? { ipv4: result.ipv4 } : {}),
			...(result.ipv6 ? { ipv6: result.ipv6 } : {}),
			...(result.hostname ? { hostname: result.hostname } : {}),
			hetzner: { ...ctx.server.hetzner, ...result.hetzner },
		});
		const timeoutMs =
			this.options.agentConnectTimeoutMs ?? AGENT_CONNECT_TIMEOUT_MS;
		ctx.log(
			`Waiting for the agent to connect (up to ${Math.round(timeoutMs / 60_000)} min)…`
		);
		if (await ctx.waitForAgent(timeoutMs)) {
			ctx.log("Agent connected.");
			return;
		}
		if (ctx.signal.aborted) {
			throw new Error("alchemy deploy was aborted");
		}
		throw new Error(
			"The VM is up but its agent never connected (check cloud-init and GS_CONTROL_PLANE_URL)"
		);
	}
}
