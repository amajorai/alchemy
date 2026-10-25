import { z } from "zod";

/**
 * Fleet visibility and staged redeploys (v4 F4), operator only.
 *
 * On every `hello` the control plane persists `GameServer.agent`
 * ({@link AgentInfoSchema}; index on `agent.buildId`) and compares
 * `buildId` with the current bundle's build id (the provisioner computes it
 * the same way the infra package does, `agentBuildId()` in
 * `packages/infra/src/bundle-hash.ts`); a mismatch counts as outdated
 * (`HealthReadyDto.agentsOutdated`).
 *
 * Operators are the users whose verified email is in `ADMIN_EMAILS`
 * (comma separated; unset = no operators, every admin route 404s). The
 * web app shows `/admin` only to them (`AccountDto.isAdmin`).
 *
 *   GET  /api/admin/fleet?outdated=&egress=&q=  -> FleetResponse          (operator session)
 *   POST /api/admin/fleet/redeploy FleetRedeployInput -> FleetRolloutDto (operator session)
 *   POST /api/admin/fleet/rollouts/:rolloutId/halt   -> FleetRolloutDto
 *   POST /api/admin/fleet/rollouts/:rolloutId/resume -> FleetRolloutDto
 *   POST /api/admin/fleet/rollouts/:rolloutId/cancel -> FleetRolloutDto (queued jobs of the rollout are canceled)
 *   The same handlers are mounted under `/internal/admin/v1/fleet/*` with
 *   `Authorization: Bearer <ADMIN_TOKEN>` (optional env; unset = not mounted)
 *   for scripts.
 *
 * Rollout: the selected servers are shuffled, the first `canaryPercent`
 * (at least one) form batch 0, the rest are split into `batchSize` batches.
 * Each batch's `redeploy` jobs get `priority: JOB_PRIORITY.fleet` and
 * `runAfter = previous batch finished + batchIntervalSeconds`. After a batch
 * completes, the rollout halts (`haltedReason: "failure_threshold"`) when
 * its failed share exceeds `maxFailurePercent` (a failed job, or the agent
 * not reconnecting with the new build within {@link FLEET_RECONNECT_TIMEOUT_MS}).
 * Only running servers are redeployed; hibernated ones get the new agent
 * on their next wake anyway.
 *
 * Provisioner concurrency: at most `PROVISIONER_GLOBAL_CONCURRENCY` jobs run
 * across all API instances (lease documents in `provisioner_slots`, one per
 * slot, heartbeat like `platform_locks`). A Hetzner 429 sets
 * `hetznerBackoffUntil` (platform-wide) from `Retry-After` /
 * `RateLimit-Reset`, else exponential from {@link HETZNER_BACKOFF_BASE_MS}
 * to {@link HETZNER_BACKOFF_MAX_MS}; no job is claimed until it passes.
 * Jobs are claimed by `{priority: 1, runAfter: 1, createdAt: 1}`.
 */

export const DEFAULT_PROVISIONER_GLOBAL_CONCURRENCY = 4;
export const HETZNER_BACKOFF_BASE_MS = 30_000;
export const HETZNER_BACKOFF_MAX_MS = 15 * 60_000;
export const FLEET_RECONNECT_TIMEOUT_MS = 10 * 60_000;
export const MAX_FLEET_BATCH_SIZE = 100;

/** Provision job priority (lower runs first). */
export const JOB_PRIORITY = {
	/** Hibernate, plan-change and network redeploys. */
	background: 1,
	/** Fleet rollouts. */
	fleet: 2,
	/** Customer-visible: deploy, wake, destroy. */
	interactive: 0,
} as const;
export type JobPriority = (typeof JOB_PRIORITY)[keyof typeof JOB_PRIORITY];

/** Whether the container egress rules are installed (feature "agent-health"). */
export const EgressStatusSchema = z.enum([
	/** ALCHEMY-EGRESS chain present and jumped to from DOCKER-USER for the game bridge. */
	"active",
	/** Chain or jump missing (the timer should restore it within 5 min). */
	"missing",
	/** Not checkable (process runtime, no iptables, not root). */
	"unknown",
]);
export type EgressStatus = z.infer<typeof EgressStatusSchema>;

/**
 * v6 H1: source NAT of container egress to the server's Floating IP, so
 * game traffic (Steam master servers, auth) leaves from the stable
 * address. cloud-init writes {@link SNAT_ENV_KEY} into
 * {@link EGRESS_ENV_PATH} only when the server has a static IP;
 * `alchemy-egress` then installs the `nat` chain {@link SNAT_CHAIN}
 * (`-s GAME_NETWORK_SUBNET -j SNAT --to-source $ALCHEMY_SNAT_IPV4`) and
 * jumps to it from POSTROUTING ahead of Docker's MASQUERADE.
 */
export const SnatStatusSchema = z.enum([
	/** The SNAT chain and its POSTROUTING jump are installed. */
	"active",
	/** {@link SNAT_ENV_KEY} is set but the chain or jump is missing. */
	"missing",
	/** No static IP: {@link SNAT_ENV_KEY} is unset, egress uses the VM IPv4. */
	"off",
	/** Not checkable (process runtime, no iptables, not root). */
	"unknown",
]);
export type SnatStatus = z.infer<typeof SnatStatusSchema>;
/** Env key in {@link EGRESS_ENV_PATH}: the Floating IPv4 to SNAT game egress to. */
export const SNAT_ENV_KEY = "ALCHEMY_SNAT_IPV4";
/** iptables `nat` chain installed by `alchemy-egress` when SNAT is on. */
export const SNAT_CHAIN = "ALCHEMY-SNAT";
/** EnvironmentFile of `alchemy-egress.service` (written by cloud-init). */
export const EGRESS_ENV_PATH = "/etc/alchemy/egress.env";

/** `GameServer.agent`, persisted from `hello` (and `health` events). */
export const AgentInfoSchema = z.object({
	buildId: z.string().nullable(),
	connectedAt: z.string(),
	egress: EgressStatusSchema.nullable(),
	/** When `egress` was last reported. */
	egressCheckedAt: z.string().nullable(),
	features: z.array(z.string()),
	hostname: z.string(),
	protocolVersion: z.number(),
	/** v6 H1: SNAT state from `hello`/`health` (absent from older agents). */
	snat: SnatStatusSchema.nullable().optional(),
	version: z.string(),
});
export type AgentInfo = z.infer<typeof AgentInfoSchema>;

const EMAIL_SEPARATORS = /[\s,]+/;

/** Parse `ADMIN_EMAILS` (comma/space separated, case-insensitive). */
export function parseAdminEmails(value: string | undefined): Set<string> {
	return new Set(
		(value ?? "")
			.split(EMAIL_SEPARATORS)
			.map((email) => email.trim().toLowerCase())
			.filter((email) => email.includes("@"))
	);
}

// ---------------------------------------------------------------------------
// v7 L5: SSH host-key pinning
// ---------------------------------------------------------------------------

/**
 * `INFRA_HOST_KEYS=1` (packages/infra and the control plane's provisioner
 * env) turns on deterministic per-VM SSH host keys injected through
 * cloud-config and pinned by Alchemy's SSH (`StrictHostKeyChecking=yes`).
 * Changing it replaces VMs (new userData), so it is opt-in.
 */
export const INFRA_HOST_KEYS_ENV = "INFRA_HOST_KEYS";
/** Stack output carrying the VM's host key fingerprint (game, waker and platform stacks). */
export const HOST_KEY_FINGERPRINT_OUTPUT = "hostKeyFingerprint";
/** Stack output carrying the VM's `ssh-ed25519 <base64>` public line. */
export const HOST_KEY_PUBLIC_OUTPUT = "hostKeyPublic";
/**
 * OpenSSH SHA-256 fingerprint, `SHA256:` + unpadded base64 of 32 bytes
 * (43 chars), the format of `ssh-keygen -lf` and the agent's SFTP host key.
 */
export const HostKeyFingerprintSchema = z
	.string()
	.regex(
		/^SHA256:[A-Za-z0-9+/]{43}$/,
		"Expected an OpenSSH SHA256 fingerprint"
	);
/**
 * Job log code (and ops alert kind suffix) when Alchemy's SSH refuses the
 * VM's host key. The job fails without retry (never treated as
 * "SSH not ready"); members see errorClass "internal".
 */
export const HOST_KEY_MISMATCH_CODE = "host_key_mismatch";

export const FleetAgentDtoSchema = z.object({
	agent: AgentInfoSchema.nullable(),
	agentConnected: z.boolean(),
	gameId: z.string(),
	/**
	 * v7 L5: pinned SSH host key fingerprint from the last deploy with
	 * INFRA_HOST_KEYS on; null when unpinned, absent from older APIs.
	 */
	hostKeyFingerprint: HostKeyFingerprintSchema.nullable().optional(),
	lastSeenAt: z.string().nullable(),
	location: z.string(),
	name: z.string(),
	/** `agent.buildId` differs from the current build (null build = outdated). */
	outdated: z.boolean(),
	ownerEmail: z.string().nullable(),
	planId: z.string(),
	serverId: z.string(),
	slug: z.string(),
	status: z.string(),
});
export type FleetAgentDto = z.infer<typeof FleetAgentDtoSchema>;

export const FleetSelectorSchema = z.object({
	gameIds: z.array(z.string()).max(16).optional(),
	locations: z.array(z.string()).max(16).optional(),
	/** Only agents whose build differs from the current one (default true). */
	outdatedOnly: z.boolean().default(true),
	/** Explicit servers (still filtered to running ones). */
	serverIds: z.array(z.string()).max(10_000).optional(),
});
export type FleetSelector = z.infer<typeof FleetSelectorSchema>;

export const FleetRedeployInputSchema = z.object({
	batchIntervalSeconds: z
		.number()
		.int()
		.min(0)
		.max(24 * 3600)
		.default(300),
	batchSize: z.number().int().min(1).max(MAX_FLEET_BATCH_SIZE).default(10),
	canaryPercent: z.number().min(0).max(50).default(5),
	/** Return the plan (batches) without creating jobs. */
	dryRun: z.boolean().default(false),
	maxFailurePercent: z.number().min(0).max(100).default(20),
	selector: FleetSelectorSchema.default({ outdatedOnly: true }),
});
export type FleetRedeployInput = z.input<typeof FleetRedeployInputSchema>;

export const FleetRolloutStatusSchema = z.enum([
	"running",
	"halted",
	"completed",
	"canceled",
]);

export const FleetRolloutDtoSchema = z.object({
	batches: z.array(
		z.object({
			failed: z.number().int().min(0),
			index: z.number().int().min(0),
			/** ISO time the batch's jobs may start. */
			runAfter: z.string().nullable(),
			servers: z.number().int().min(0),
			status: z.enum(["pending", "running", "succeeded", "failed", "canceled"]),
			succeeded: z.number().int().min(0),
		})
	),
	createdAt: z.string(),
	createdBy: z.string(),
	haltedReason: z.enum(["failure_threshold", "manual"]).nullable(),
	id: z.string(),
	input: FleetRedeployInputSchema,
	status: FleetRolloutStatusSchema,
	targetBuildId: z.string(),
	total: z.number().int().min(0),
	updatedAt: z.string(),
});
export type FleetRolloutDto = z.infer<typeof FleetRolloutDtoSchema>;

export const FleetResponseSchema = z.object({
	agents: z.array(FleetAgentDtoSchema),
	currentBuildId: z.string(),
	/** Global provisioner state. */
	provisioner: z.object({
		concurrency: z.number().int().min(1),
		hetznerBackoffUntil: z.string().nullable(),
		running: z.number().int().min(0),
	}),
	rollouts: z.array(FleetRolloutDtoSchema),
	summary: z.object({
		byBuildId: z.record(z.string(), z.number().int().min(0)),
		connected: z.number().int().min(0),
		/** Agents reporting `egress: "missing"` (shown as a warning). */
		egressMissing: z.number().int().min(0),
		outdated: z.number().int().min(0),
		total: z.number().int().min(0),
	}),
});
export type FleetResponse = z.infer<typeof FleetResponseSchema>;

/**
 * Split shuffled server ids into rollout batches: batch 0 holds
 * `ceil(n * canaryPercent / 100)` servers (at least 1 when `canaryPercent >
 * 0`), the rest are chunks of `batchSize`.
 */
export function planRolloutBatches(
	serverIds: readonly string[],
	options: { batchSize: number; canaryPercent: number }
): string[][] {
	if (serverIds.length === 0) {
		return [];
	}
	const canary =
		options.canaryPercent > 0
			? Math.max(1, Math.ceil((serverIds.length * options.canaryPercent) / 100))
			: 0;
	const batches: string[][] = [];
	if (canary > 0) {
		batches.push(serverIds.slice(0, canary));
	}
	for (
		let start = canary;
		start < serverIds.length;
		start += options.batchSize
	) {
		batches.push(serverIds.slice(start, start + options.batchSize));
	}
	return batches;
}
