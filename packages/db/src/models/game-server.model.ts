import type { ServerStatus } from "@alchemy/shared/api";
import type { GameId } from "@alchemy/shared/games";
import type { LocationId, PlanId } from "@alchemy/shared/plans";
import type { PowerState } from "@alchemy/shared/protocol";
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
	polarCustomerId: string | null;
	subscriptionId: string | null;
}

export interface GameServerHetzner {
	firewallId: string | null;
	/** Floating IPv4 resource id (stack output `floatingIpId`). */
	floatingIpId: string | null;
	serverId: string | null;
	/** Current data Volume size in GB (stack output `volumeGb`); only grows. */
	volumeGb: number | null;
	volumeId: string | null;
}

export interface GameServerFields {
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
	deletedAt: Date | null;
	desiredState: DesiredState;
	gameId: GameId;
	hetzner: GameServerHetzner;
	hostname: string | null;
	ipv4: string | null;
	ipv6: string | null;
	lastSeenAt: Date | null;
	/** Local provisioner driver only: TCP port of the simulated game. */
	localPort: number | null;
	location: LocationId;
	name: string;
	/** Target plan of an in-progress plan change (F6); cleared when applied. */
	pendingPlanId: PlanId | null;
	planId: PlanId;
	powerState: PowerState | null;
	slug: string;
	status: ServerStatus;
	statusMessage: string | null;
	/** Set when billing lapsed; the server is hibernated and locked until paid. */
	suspendedAt: Date | null;
	updatedAt: Date;
	userId: string;
	variables: Map<string, string>;
	/**
	 * Hetzner id of the waker VM the Floating IP was routed to by the last
	 * successful hibernate (F1); null while running or without a waker.
	 */
	wakerServerId: string | null;
}

const gameServerSchema = new Schema<GameServerFields>(
	{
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
			polarCustomerId: { default: null, type: String },
			subscriptionId: { default: null, type: String },
		},
		configApplyPending: { default: false, type: Boolean },
		deletedAt: { default: null, type: Date },
		desiredState: { default: "running", enum: DESIRED_STATES, type: String },
		gameId: { required: true, type: String },
		hetzner: {
			firewallId: { default: null, type: String },
			floatingIpId: { default: null, type: String },
			serverId: { default: null, type: String },
			volumeGb: { default: null, type: Number },
			volumeId: { default: null, type: String },
		},
		hostname: { default: null, type: String },
		ipv4: { default: null, type: String },
		ipv6: { default: null, type: String },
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
		slug: { required: true, type: String, unique: true },
		status: {
			default: "pending_payment",
			enum: SERVER_STATUSES,
			required: true,
			type: String,
		},
		statusMessage: { default: null, type: String },
		suspendedAt: { default: null, type: Date },
		userId: { required: true, type: String },
		variables: { default: () => new Map(), of: String, type: Map },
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

/** Pre-v3 index with alphabetised keys; dropped by `syncIndexes`. */
export const OBSOLETE_GAME_SERVER_INDEXES = ["createdAt_-1_userId_1"];

export type GameServerDoc = HydratedDocument<GameServerFields>;

export const GameServer: Model<GameServerFields> =
	(mongoose.models.GameServer as Model<GameServerFields> | undefined) ??
	mongoose.model<GameServerFields>("GameServer", gameServerSchema);
