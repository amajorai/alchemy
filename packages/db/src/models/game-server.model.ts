import type { ServerStatus } from "@alchemy/shared/api";
import type { CustomDomainStatus } from "@alchemy/shared/domains";
import type { AgentInfo } from "@alchemy/shared/fleet";
import type { GameId } from "@alchemy/shared/games";
import type { WakeSource } from "@alchemy/shared/observability";
import type { LocationId, PlanId } from "@alchemy/shared/plans";
import type { ExtraPort } from "@alchemy/shared/ports";
import type { PowerState } from "@alchemy/shared/protocol";
import type { PublicStatusSettings } from "@alchemy/shared/public-status";
import mongoose, { type HydratedDocument, type Model } from "mongoose";

const { Schema } = mongoose;

export const DESIRED_STATES = ["running", "hibernated", "deleted"] as const;
export type DesiredState = (typeof DESIRED_STATES)[number];

export const BILLING_MODES = ["subscription", "usage", "free"] as const;
export type ServerBillingMode = (typeof BILLING_MODES)[number];

export const SERVER_STATUSES: readonly ServerStatus[] = [
	"pending_payment",
	"queued",
	"provisioning",
	"installing",
	"active",
	"hibernating",
	"hibernated",
	"waking",
	"unreachable",
	"suspended",
	"deleting",
	"deleted",
	"error",
];

const POWER_STATES: readonly PowerState[] = [
	"installing",
	"starting",
	"running",
	"stopping",
	"stopped",
	"crashed",
];

/** A metered interval not yet confirmed in the usage buckets (v3 H11). */
export interface PendingUsageMeter {
	from: Date;
	/** `${serverId}:${to}`; recorded on each bucket it was applied to. */
	id: string;
	minutes: number;
	planId: string | null;
	state: "running" | "hibernated";
	/**
	 * v5 B2: the Static IP add-on was on for these minutes (metered as
	 * `static_ip` in parallel). Absent on advances journaled before v5.
	 */
	staticIp?: boolean;
	userId: string;
}

/**
 * v5 H3: a VM lifetime that ended (hibernate, destroy) whose round-up to
 * whole billed hours (`billedRunningMinutes`) the usage meter has not
 * applied yet. `id` is `${serverId}:vm:${createdAt}`.
 */
export interface VmRoundUp {
	createdAt: Date;
	endedAt: Date;
	id: string;
	planId: string;
	userId: string;
}

export interface GameServerBilling {
	checkoutId: string | null;
	currentPeriodEnd: Date | null;
	/**
	 * Usage billing (v3 H11): minutes up to here have been metered into
	 * usage buckets. Advanced atomically (compare-and-set) by the meter, so
	 * concurrent meters never bill a minute twice; null while not billed.
	 */
	meteredThrough: Date | null;
	mode: ServerBillingMode;
	/**
	 * Usage billing (v3 H11): the minutes of the latest `meteredThrough`
	 * advance, written in the same compare-and-set and cleared once they are
	 * in the usage buckets. A meter that dies in between leaves it set; the
	 * next tick replays it (idempotently), so minutes are never lost.
	 */
	pendingMeter?: PendingUsageMeter | null;
	/**
	 * v5: a paid trial upgrade whose plan change could not apply when the
	 * payment arrived (a job was running, the server was waking...). The
	 * billing mode already switched; the maintenance loop retries the
	 * change and clears this.
	 */
	pendingUpgradePlanId?: string | null;
	polarCustomerId: string | null;
	/** v5 B2 (subscription mode): open Polar checkout of the Static IP add-on. */
	staticIpCheckoutId?: string | null;
	/**
	 * v5 B2 (subscription mode): the add-on was asked for at create; the
	 * panel offers its checkout once the plan is paid.
	 */
	staticIpRequested?: boolean;
	/** v5 B2 (subscription mode): the Static IP add-on's own Polar subscription. */
	staticIpSubscriptionId?: string | null;
	subscriptionId: string | null;
	/** v5 H3: ended VM lifetimes waiting for their whole-hour round-up. */
	vmRoundUps?: VmRoundUp[];
}

/** v5 B7: who accepted the game's EULA (absent on pre-v5 servers = legacy). */
export interface GameServerEula {
	acceptedAt: Date | null;
	acceptedBy: string | null;
}

/** v5 M4: an operator quarantine of the server's wake address. */
export interface GameServerQuarantine {
	at: Date;
	/** Operator email (or "admin-token"). */
	by: string;
	reason: string | null;
}

/**
 * v5 B3: a wake waiting for Hetzner capacity (retries after 5, 15 and 60
 * minutes, then a CPX fallback). No running minutes are billed meanwhile.
 */
export interface GameServerWakeCapacity {
	/** Capacity failures of the current wake. */
	attempts: number;
	/** When the owner was notified (`server.wake_failed_capacity`). */
	notifiedAt: Date | null;
	/** First capacity failure of the current wake. */
	since: Date;
}

export interface GameServerHetzner {
	firewallId: string | null;
	/** Floating IPv4 resource id (stack output `floatingIpId`). */
	floatingIpId: string | null;
	/**
	 * v7 L5: SHA256 fingerprint of the VM's pinned SSH host key (stack output
	 * `hostKeyFingerprint`, INFRA_HOST_KEYS); null / absent when unpinned.
	 */
	hostKeyFingerprint?: string | null;
	serverId: string | null;
	/** Current data Volume size in GB (stack output `volumeGb`); only grows. */
	volumeGb: number | null;
	volumeId: string | null;
}

/** A customer domain pointing at the server (v4 F5). */
export interface CustomDomainFields {
	createdAt: Date;
	/** Consecutive failed re-checks of a verified domain. */
	failures: number;
	/** Lowercase FQDN, unique across servers. */
	host: string;
	lastCheckedAt: Date | null;
	lastError: string | null;
	status: CustomDomainStatus;
	verifiedAt: Date | null;
	/** Random token of the `_alchemy-verify` TXT record. */
	verifyToken: string;
}

/** Free-trial state of a server (v4 F10); null for paid servers. */
export interface GameServerTrial {
	active: boolean;
	/** When the inactivity warning was sent (null: not warned for the current idle period). */
	deletionWarnedAt: Date | null;
	/** Snapshot of the owner's remaining free minutes (DTO; updated by the meter). */
	freeMinutesRemaining: number;
	/** Last running minute (inactivity deletion counts from here). */
	lastActiveAt: Date | null;
	/** Running minutes up to here were charged to the owner's free hours. */
	meteredThrough: Date | null;
	/** Plan the owner upgrades to through a pending checkout (subscription billing). */
	upgradePlanId: PlanId | null;
}

/** v6 L13: an open wake request (see `GameServerFields.wakeRequest`). */
export interface GameServerWakeRequest {
	/** When the wake was requested (the wake job was queued). */
	at: Date;
	source: WakeSource;
}

/** v7 P1: `GameServer.lastCrash` (denormalised from the newest `CrashIncident`). */
export interface GameServerLastCrash {
	at: Date;
	/** `CrashIncident` id. */
	id: string;
	lastAt: Date;
	signatureIds: string[];
	state: "crashed" | "crash_loop";
}

/** `GameServer.agent` (v4 F4): persisted from the last hello / health event. */
export type GameServerAgentInfo = Omit<
	AgentInfo,
	"connectedAt" | "egressCheckedAt"
> & {
	connectedAt: Date;
	egressCheckedAt: Date | null;
	/** SFTP host key fingerprint last reported by the agent (F9). */
	sftpFingerprint?: string | null;
};

export interface GameServerFields {
	/** v4 F4: the connected agent's build and health; null before the first v4 hello. */
	agent: GameServerAgentInfo | null;
	agentConnected: boolean;
	/**
	 * VM primary IPv4 reported by the agent's hello (Hetzner metadata). Used
	 * with `agentRemoteIp` for AGENT_IP_BINDING (v3 H10).
	 */
	agentPublicIpv4: string | null;
	/** Remote address of the last accepted agent tunnel (v3 H10). */
	agentRemoteIp: string | null;
	/** sha256 (hex) of the agent token currently accepted by the tunnel. */
	agentTokenHash: string | null;
	/**
	 * sha256 (hex) of a freshly rotated token that is being rolled out by a
	 * running provision job. Accepted alongside `agentTokenHash` until the job
	 * succeeds (then promoted) so a failed deploy never locks the agent out.
	 */
	agentTokenHashNext: string | null;
	autoHibernate: { enabled: boolean; idleMinutes: number };
	/**
	 * Wake-on-connect (F1). The schema default is false so documents created
	 * before v2 read as disabled; the create route sets true for new servers.
	 */
	autoWake: { enabled: boolean };
	billing: GameServerBilling;
	/**
	 * The stored config changed while the game was running (e.g. the v3 H1
	 * RCON password migration); the next tunnel `ready` pushes `config.apply`
	 * with a restart, then clears the flag.
	 */
	configApplyPending: boolean;
	createdAt: Date;
	/** v4 F5: customer domains (at most MAX_CUSTOM_DOMAINS_PER_SERVER). */
	customDomains: CustomDomainFields[];
	deletedAt: Date | null;
	desiredState: DesiredState;
	/**
	 * v5 B7: EULA acceptance for games with an `eula`. Absent on servers
	 * created before v5 (legacy: they keep running with the EULA env until
	 * a user restarts or redeploys them, which needs acceptance first).
	 */
	eula?: GameServerEula;
	/** v4 F13: extra public ports. */
	extraPorts: ExtraPort[];
	gameId: GameId;
	hetzner: GameServerHetzner;
	hostname: string | null;
	ipv4: string | null;
	ipv6: string | null;
	/**
	 * v7 P1: summary of the newest crash incident (`CrashIncident`), for
	 * `GameServerDto.lastCrash` without a lookup. Absent before the first crash.
	 */
	lastCrash?: GameServerLastCrash | null;
	/** v4 F7: Minecraft version from the last "Starting minecraft server version" line. */
	lastRunVersion: string | null;
	lastSeenAt: Date | null;
	/** Local provisioner driver only: TCP port of the simulated game. */
	localPort: number | null;
	location: LocationId;
	name: string;
	/** Target plan of an in-progress plan change (F6); cleared when applied. */
	pendingPlanId: PlanId | null;
	planId: PlanId;
	powerState: PowerState | null;
	/** v4 F12: public status page settings (off by default). */
	publicStatus: PublicStatusSettings;
	/**
	 * v5 M4: an operator moved the Floating IP off the waker (abuse / DDoS
	 * on the wake address); auto-wake stays off until it is lifted.
	 */
	quarantine?: GameServerQuarantine | null;
	/**
	 * v5 B1: when the owner of a non-sellable plan (Inferno, Titan) was told
	 * about the free move to its successor; null until then.
	 */
	retiredPlanNoticeAt?: Date | null;
	/**
	 * v5 B3: Hetzner server type of the current VM when it differs from the
	 * plan's (a CPX capacity fallback wake); null otherwise. Cleared when the
	 * VM is removed (hibernate, destroy).
	 */
	serverTypeOverride?: string | null;
	/** v4 F9: SFTP enabled by the owner. */
	sftpEnabled: boolean;
	slug: string;
	/**
	 * v5 B2: the Static IP + wake-on-connect add-on. Absent on servers
	 * created before v5 (they all have a Floating IP: read as true); new
	 * servers store it explicitly (default false). Trials are always false.
	 */
	staticIp?: boolean;
	status: ServerStatus;
	statusMessage: string | null;
	/** v4 F5: vanity label (`<label>.<GS_DNS_ZONE>`); absent when unset. */
	subdomain?: string | null;
	/** Set when billing lapsed; the server is hibernated and locked until paid. */
	suspendedAt: Date | null;
	/** v4 F10: free-trial state; null for paid servers. */
	trial: GameServerTrial | null;
	updatedAt: Date;
	userId: string;
	variables: Map<string, string>;
	/**
	 * v5 H3: when the current VM was created (the start of the job that
	 * created it); null while no VM exists or before v5.
	 */
	vmCreatedAt?: Date | null;
	/** v5 B3: a wake waiting for capacity; null otherwise. */
	wakeCapacity?: GameServerWakeCapacity | null;
	/**
	 * v6 L13: the open wake request (set when a wake is queued, cleared when
	 * the agent first reports the game running), observed into the
	 * `alchemy_wake_to_ready_seconds` histogram.
	 */
	wakeRequest?: GameServerWakeRequest | null;
	/** When `wakerReservedId` was set (old reservations stop counting). */
	wakerReservedAt?: Date | null;
	/**
	 * v5 H5: waker a hibernate in flight was routed to (set when the job
	 * resolves its waker, cleared when the job ends), so concurrent
	 * hibernates count it before `wakerServerId` is written.
	 */
	wakerReservedId?: string | null;
	/**
	 * Hetzner id of the waker VM the Floating IP was routed to by the last
	 * successful hibernate (F1); null while running or without a waker.
	 */
	wakerServerId: string | null;
}

const customDomainSchema = new Schema<CustomDomainFields>(
	{
		createdAt: { default: Date.now, type: Date },
		failures: { default: 0, type: Number },
		host: { required: true, type: String },
		lastCheckedAt: { default: null, type: Date },
		lastError: { default: null, type: String },
		status: { default: "pending", type: String },
		verifiedAt: { default: null, type: Date },
		verifyToken: { required: true, type: String },
	},
	{ _id: false }
);

const extraPortSchema = new Schema<ExtraPort>(
	{
		label: { required: true, type: String },
		port: { required: true, type: Number },
		preset: { default: null, type: String },
		protocol: { required: true, type: String },
	},
	{ _id: false }
);

const gameServerSchema = new Schema<GameServerFields>(
	{
		agent: { default: null, type: Schema.Types.Mixed },
		agentConnected: { default: false, type: Boolean },
		agentPublicIpv4: { default: null, type: String },
		agentRemoteIp: { default: null, type: String },
		agentTokenHash: { default: null, type: String },
		agentTokenHashNext: { default: null, type: String },
		autoHibernate: {
			enabled: { default: true, type: Boolean },
			idleMinutes: { default: 15, max: 1440, min: 5, type: Number },
		},
		autoWake: {
			enabled: { default: false, type: Boolean },
		},
		billing: {
			checkoutId: { default: null, type: String },
			currentPeriodEnd: { default: null, type: Date },
			meteredThrough: { default: null, type: Date },
			mode: { default: "free", enum: BILLING_MODES, type: String },
			pendingMeter: { default: null, type: Schema.Types.Mixed },
			pendingUpgradePlanId: { default: null, type: String },
			polarCustomerId: { default: null, type: String },
			staticIpCheckoutId: { default: null, type: String },
			staticIpRequested: { default: false, type: Boolean },
			staticIpSubscriptionId: { default: null, type: String },
			subscriptionId: { default: null, type: String },
			vmRoundUps: { default: () => [], type: [Schema.Types.Mixed] },
		},
		configApplyPending: { default: false, type: Boolean },
		customDomains: { default: () => [], type: [customDomainSchema] },
		deletedAt: { default: null, type: Date },
		desiredState: { default: "running", enum: DESIRED_STATES, type: String },
		// No default: absent marks a pre-v5 (legacy) server.
		eula: {
			default: undefined,
			type: new Schema<GameServerEula>(
				{
					acceptedAt: { default: null, type: Date },
					acceptedBy: { default: null, type: String },
				},
				{ _id: false }
			),
		},
		extraPorts: { default: () => [], type: [extraPortSchema] },
		gameId: { required: true, type: String },
		hetzner: {
			firewallId: { default: null, type: String },
			floatingIpId: { default: null, type: String },
			serverId: { default: null, type: String },
			hostKeyFingerprint: { default: null, type: String },
			volumeGb: { default: null, type: Number },
			volumeId: { default: null, type: String },
		},
		hostname: { default: null, type: String },
		ipv4: { default: null, type: String },
		ipv6: { default: null, type: String },
		lastCrash: { default: undefined, type: Schema.Types.Mixed },
		lastRunVersion: { default: null, type: String },
		lastSeenAt: { default: null, type: Date },
		localPort: { default: null, type: Number },
		location: { required: true, type: String },
		name: {
			maxlength: 48,
			minlength: 2,
			required: true,
			trim: true,
			type: String,
		},
		pendingPlanId: { default: null, type: String },
		planId: { required: true, type: String },
		powerState: { default: null, enum: [...POWER_STATES, null], type: String },
		publicStatus: {
			enabled: { default: false, type: Boolean },
			publicWake: { default: false, type: Boolean },
			showPlayerNames: { default: false, type: Boolean },
		},
		quarantine: { default: null, type: Schema.Types.Mixed },
		retiredPlanNoticeAt: { default: null, type: Date },
		serverTypeOverride: { default: null, type: String },
		sftpEnabled: { default: false, type: Boolean },
		slug: { required: true, type: String, unique: true },
		status: {
			default: "pending_payment",
			enum: SERVER_STATUSES,
			required: true,
			type: String,
		},
		// No default: absent marks a pre-v5 server (Floating IP, read as true).
		staticIp: { type: Boolean },
		statusMessage: { default: null, type: String },
		// No default: the unique partial index only covers string labels.
		subdomain: { type: String },
		suspendedAt: { default: null, type: Date },
		trial: { default: null, type: Schema.Types.Mixed },
		userId: { required: true, type: String },
		variables: { default: () => new Map(), of: String, type: Map },
		vmCreatedAt: { default: null, type: Date },
		wakeCapacity: { default: null, type: Schema.Types.Mixed },
		wakeRequest: { default: null, type: Schema.Types.Mixed },
		wakerReservedAt: { default: null, type: Date },
		wakerReservedId: { default: null, type: String },
		wakerServerId: { default: null, type: String },
	},
	{ collection: "game_server", timestamps: true }
);

// Key order matters (equality first, then sort): biome's useSortedKeys is
// off for this directory (v3 H8).
/** Owned servers, newest first (dashboard). */
gameServerSchema.index({ userId: 1, createdAt: -1 });
/** Waker assignments: a location's hibernated servers routed to a waker. */
gameServerSchema.index({ location: 1, status: 1, wakerServerId: 1 });
gameServerSchema.index({ status: 1 });
gameServerSchema.index({ ipv4: 1, location: 1 });
gameServerSchema.index({ "billing.subscriptionId": 1 }, { sparse: true });
/** v5 B2: the Static IP add-on subscription of a server. */
gameServerSchema.index(
	{ "billing.staticIpSubscriptionId": 1 },
	{
		name: "static_ip_subscription",
		partialFilterExpression: {
			"billing.staticIpSubscriptionId": { $type: "string" },
		},
	}
);
/** v4 F5: one server per vanity label. */
gameServerSchema.index(
	{ subdomain: 1 },
	{
		name: "subdomain_unique",
		partialFilterExpression: { subdomain: { $type: "string" } },
		unique: true,
	}
);
/** v4 F5: a custom domain belongs to one server. */
gameServerSchema.index(
	{ "customDomains.host": 1 },
	{
		name: "custom_domain_unique",
		partialFilterExpression: { "customDomains.host": { $type: "string" } },
		unique: true,
	}
);
/** v4 F4: fleet views by agent build. */
gameServerSchema.index({ "agent.buildId": 1 }, { sparse: true });
/** v4 F10: trial metering and inactivity sweeps. */
gameServerSchema.index({ "trial.active": 1 }, { sparse: true });

/** Pre-v3 index with alphabetised keys; dropped by `syncIndexes`. */
export const OBSOLETE_GAME_SERVER_INDEXES = ["createdAt_-1_userId_1"];

export type GameServerDoc = HydratedDocument<GameServerFields>;

export const GameServer: Model<GameServerFields> =
	(mongoose.models.GameServer as Model<GameServerFields> | undefined) ??
	mongoose.model<GameServerFields>("GameServer", gameServerSchema);
