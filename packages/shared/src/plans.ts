import { z } from "zod";

import type { GameDefinition } from "./games";

/**
 * Hosting plans. Each plan maps 1:1 onto a Hetzner Cloud server type so every
 * customer server is its own isolated VM. `polarSlug` is the slug used with
 * the Better Auth Polar `checkout` plugin; the Polar product id for each slug
 * is supplied at runtime via the `POLAR_PRODUCTS` env var on the API server
 * (JSON: `{ "<slug>": "<polar product id>" }`).
 */

export const PlanIdSchema = z.enum([
	"spark",
	"ember",
	"blaze",
	"inferno",
	"titan",
]);
export type PlanId = z.infer<typeof PlanIdSchema>;

export const LocationIdSchema = z.enum([
	"fsn1",
	"nbg1",
	"hel1",
	"ash",
	"hil",
	"sin",
]);
export type LocationId = z.infer<typeof LocationIdSchema>;

/**
 * Hetzner locations that sell the cost-optimized CX server types. The US
 * (ash, hil) and Singapore (sin) locations only offer CPX/CCX types.
 */
export const EU_LOCATIONS = [
	"fsn1",
	"nbg1",
	"hel1",
] as const satisfies readonly LocationId[];

/** Every location (for server types sold everywhere, e.g. CCX). */
export const ALL_LOCATIONS = LocationIdSchema.options;

export const PlanSchema = z.object({
	/** Days a remote (offsite) backup is kept before the nightly sweep deletes it (v4 F2). */
	backupRetentionDays: z.number().int().min(0),
	/** Max remote (offsite) backups per server (v4 F2); 0 = offsite unavailable. */
	backupSlots: z.number().int().min(0),
	dedicatedCpu: z.boolean(),
	/** Local NVMe disk of the server type (OS + docker images). */
	diskGb: z.number().int(),
	hetznerServerType: z.string(),
	highlight: z.boolean().default(false),
	id: PlanIdSchema,
	/** Locations where `hetznerServerType` can be created. */
	locations: z.array(LocationIdSchema),
	memoryMb: z.number().int(),
	/** Days of per-minute metrics history kept (v4 F11). */
	metricsRetentionDays: z.number().int().min(1),
	name: z.string(),
	polarSlug: z.string(),
	/** Price per hibernated hour (only the Volume is kept), in USD cents. */
	priceHibernatedHourlyCents: z.number(),
	/** Price per running hour (usage/serverless billing), in USD cents. */
	priceHourlyCents: z.number(),
	/** Monthly price shown to customers, in USD cents. */
	priceMonthlyCents: z.number().int(),
	recommendedFor: z.array(z.string()),
	vcpu: z.number(),
	/** Size of the persistent Hetzner Volume holding game data. */
	volumeGb: z.number().int(),
});
export type Plan = z.infer<typeof PlanSchema>;

/** Memory reserved for the OS, Docker and the agent. */
export const SYSTEM_RESERVED_MEMORY_MB = 768;

export const PLANS: Record<PlanId, Plan> = {
	blaze: {
		backupRetentionDays: 30,
		backupSlots: 10,
		dedicatedCpu: false,
		diskGb: 160,
		hetznerServerType: "cx43",
		highlight: false,
		id: "blaze",
		locations: [...EU_LOCATIONS],
		memoryMb: 16_384,
		metricsRetentionDays: 30,
		name: "Blaze",
		polarSlug: "blaze",
		priceHibernatedHourlyCents: 0.8,
		priceHourlyCents: 4,
		priceMonthlyCents: 2799,
		recommendedFor: ["minecraft-java", "cs2"],
		vcpu: 8,
		volumeGb: 100,
	},
	ember: {
		backupRetentionDays: 14,
		backupSlots: 5,
		dedicatedCpu: false,
		diskGb: 80,
		hetznerServerType: "cx33",
		highlight: true,
		id: "ember",
		locations: [...EU_LOCATIONS],
		memoryMb: 8192,
		metricsRetentionDays: 30,
		name: "Ember",
		polarSlug: "ember",
		priceHibernatedHourlyCents: 0.35,
		priceHourlyCents: 2.2,
		priceMonthlyCents: 1499,
		recommendedFor: ["minecraft-java", "tf2"],
		vcpu: 4,
		volumeGb: 40,
	},
	inferno: {
		backupRetentionDays: 30,
		backupSlots: 10,
		dedicatedCpu: true,
		diskGb: 160,
		hetznerServerType: "ccx23",
		highlight: false,
		id: "inferno",
		locations: [...ALL_LOCATIONS],
		memoryMb: 16_384,
		metricsRetentionDays: 30,
		name: "Inferno (dedicated vCPU)",
		polarSlug: "inferno",
		priceHibernatedHourlyCents: 0.8,
		priceHourlyCents: 6.5,
		priceMonthlyCents: 4499,
		recommendedFor: ["cs2", "tf2", "minecraft-java"],
		vcpu: 4,
		volumeGb: 100,
	},
	spark: {
		backupRetentionDays: 7,
		backupSlots: 3,
		dedicatedCpu: false,
		diskGb: 40,
		hetznerServerType: "cx23",
		highlight: false,
		id: "spark",
		locations: [...EU_LOCATIONS],
		memoryMb: 4096,
		metricsRetentionDays: 14,
		name: "Spark",
		polarSlug: "spark",
		priceHibernatedHourlyCents: 0.2,
		priceHourlyCents: 1.2,
		priceMonthlyCents: 799,
		recommendedFor: ["minecraft-java", "minecraft-bedrock", "tf2"],
		vcpu: 2,
		volumeGb: 20,
	},
	titan: {
		backupRetentionDays: 30,
		backupSlots: 20,
		dedicatedCpu: true,
		diskGb: 240,
		hetznerServerType: "ccx33",
		highlight: false,
		id: "titan",
		locations: [...ALL_LOCATIONS],
		memoryMb: 32_768,
		metricsRetentionDays: 30,
		name: "Titan (dedicated vCPU)",
		polarSlug: "titan",
		priceHibernatedHourlyCents: 1.5,
		priceHourlyCents: 12,
		priceMonthlyCents: 8499,
		recommendedFor: ["minecraft-java", "cs2"],
		vcpu: 8,
		volumeGb: 200,
	},
};

/**
 * Every plan, cheapest first (v3 U1; ties keep the cheaper hourly price
 * first). A copy is sorted instead of `toSorted` so older JS engines
 * (Hermes in the native app) work too.
 */
export const PLAN_LIST: Plan[] = [...Object.values(PLANS)].sort(
	(a, b) =>
		a.priceMonthlyCents - b.priceMonthlyCents ||
		a.priceHourlyCents - b.priceHourlyCents
);

export function getPlan(id: string): Plan | undefined {
	return PlanIdSchema.safeParse(id).success ? PLANS[id as PlanId] : undefined;
}

/** Memory handed to the game process for a plan. */
export function gameMemoryMb(plan: Plan): number {
	return plan.memoryMb - SYSTEM_RESERVED_MEMORY_MB;
}

export function planSupportsGame(plan: Plan, game: GameDefinition): boolean {
	return (
		gameMemoryMb(plan) >= game.minMemoryMb &&
		plan.volumeGb >= Math.ceil(game.installSizeGb * 1.25)
	);
}

/** Whether a plan's server type can be created in a location. */
export function planAvailableIn(plan: Plan, location: LocationId): boolean {
	return plan.locations.includes(location);
}

export const LOCATIONS: Record<
	LocationId,
	{ id: LocationId; city: string; country: string; flag: string }
> = {
	ash: { city: "Ashburn, VA", country: "USA", flag: "🇺🇸", id: "ash" },
	fsn1: { city: "Falkenstein", country: "Germany", flag: "🇩🇪", id: "fsn1" },
	hel1: { city: "Helsinki", country: "Finland", flag: "🇫🇮", id: "hel1" },
	hil: { city: "Hillsboro, OR", country: "USA", flag: "🇺🇸", id: "hil" },
	nbg1: { city: "Nuremberg", country: "Germany", flag: "🇩🇪", id: "nbg1" },
	sin: { city: "Singapore", country: "Singapore", flag: "🇸🇬", id: "sin" },
};

export const LOCATION_LIST = Object.values(LOCATIONS);

export function formatCents(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
}

export type PlanChangeErrorCode =
	| "same_plan"
	| "unsupported_game"
	| "unavailable_in_location"
	| "volume_shrink";

export type PlanChangeCheck =
	| {
			ok: true;
			/** The VM's server type changes (the VM is replaced on the next deploy). */
			serverTypeChanges: boolean;
			/** The Volume grows (in place; done while hibernated). */
			volumeGrows: boolean;
	  }
	| { code: PlanChangeErrorCode; message: string; ok: false };

/**
 * Validate a plan change (F6): the target plan must run the game, be sold
 * in the server's location, and must not shrink the data Volume (Hetzner
 * Volumes can only grow; a smaller size would replace it and lose data).
 * `currentVolumeGb` is the size actually provisioned (>= current plan's
 * volumeGb when a GS_VOLUME_GB floor was used).
 */
export function validatePlanChange(input: {
	current: Plan;
	currentVolumeGb?: number;
	game: GameDefinition;
	location: LocationId;
	target: Plan;
}): PlanChangeCheck {
	const { current, game, location, target } = input;
	const currentVolumeGb = Math.max(
		current.volumeGb,
		input.currentVolumeGb ?? 0
	);
	if (current.id === target.id) {
		return {
			code: "same_plan",
			message: `The server is already on ${target.name}`,
			ok: false,
		};
	}
	if (!planSupportsGame(target, game)) {
		return {
			code: "unsupported_game",
			message: `${target.name} does not have enough memory or disk for ${game.name}`,
			ok: false,
		};
	}
	if (!planAvailableIn(target, location)) {
		return {
			code: "unavailable_in_location",
			message: `${target.name} is not available in ${LOCATIONS[location].city}`,
			ok: false,
		};
	}
	if (target.volumeGb < currentVolumeGb) {
		return {
			code: "volume_shrink",
			message: `${target.name} has a ${target.volumeGb} GB volume; your data volume is ${currentVolumeGb} GB and volumes cannot shrink`,
			ok: false,
		};
	}
	return {
		ok: true,
		serverTypeChanges: target.hetznerServerType !== current.hetznerServerType,
		volumeGrows: target.volumeGb > currentVolumeGb,
	};
}

// ---------------------------------------------------------------------------
// Free sleeping tier (v4 F10)
// ---------------------------------------------------------------------------

/**
 * The free trial is not a separate plan id (older clients parse `planId`
 * strictly): a trial server runs on {@link TRIAL.planId} (the cheapest
 * shared-vCPU type) with `GameServerDto.trial` set and billing mode
 * "free". Each user gets {@link TRIAL.freeHours} running hours in total
 * (`User.freeHoursRemaining`, decremented by the usage metering loop per
 * running minute; hibernated time is free). At 0 the server is hibernated,
 * wakes are refused (`WakeResponse.reason: "trial_exhausted"`, the waker
 * shows {@link TRIAL.exhaustedMessage}) until the owner upgrades it with
 * `POST /api/servers/:id/plan` (which ends the trial and starts billing).
 *
 * Creating a trial server needs a verified email, at most
 * {@link TRIAL.maxServersPerUser} live trial servers, and a Turnstile token
 * when Turnstile is configured. Trial servers auto-hibernate after
 * {@link TRIAL.idleMinutes} idle minutes (not user-adjustable), have no
 * offsite backups, SFTP or extra ports, and are deleted after
 * {@link TRIAL.inactiveDeleteDays} days without a running minute (owner
 * warned {@link TRIAL.deletionWarningDays} days before by email and the
 * `server.deletion_scheduled` notification).
 */
export const TRIAL = {
	backupSlots: 0,
	deletionWarningDays: 7,
	exhaustedMessage: "Free hours used up - upgrade in the panel to wake",
	freeHours: 20,
	games: ["minecraft-java", "minecraft-bedrock"],
	idleMinutes: 10,
	inactiveDeleteDays: 30,
	maxServersPerUser: 1,
	metricsRetentionDays: 1,
	planId: "spark",
} as const satisfies {
	backupSlots: number;
	deletionWarningDays: number;
	exhaustedMessage: string;
	freeHours: number;
	games: readonly string[];
	idleMinutes: number;
	inactiveDeleteDays: number;
	maxServersPerUser: number;
	metricsRetentionDays: number;
	planId: PlanId;
};

/** Notify trial owners when their remaining free hours drop below this. */
export const TRIAL_LOW_HOURS_THRESHOLD = 2;

/** Whether a game can be deployed as a trial. */
export function trialSupportsGame(gameId: string): boolean {
	return (TRIAL.games as readonly string[]).includes(gameId);
}

/** Per-server limits derived from the plan, with trial overrides. */
export interface ServerLimits {
	backupRetentionDays: number;
	backupSlots: number;
	/** Auto-hibernate is forced on with this idle time (trial); null = user setting. */
	forcedIdleMinutes: number | null;
	maxExtraPorts: number;
	metricsRetentionDays: number;
	sftp: boolean;
}

/** Extra ports allowed on paid plans (see `@alchemy/shared/ports`). */
const PAID_MAX_EXTRA_PORTS = 5;

export function serverLimits(plan: Plan, trial: boolean): ServerLimits {
	if (trial) {
		return {
			backupRetentionDays: 0,
			backupSlots: TRIAL.backupSlots,
			forcedIdleMinutes: TRIAL.idleMinutes,
			maxExtraPorts: 0,
			metricsRetentionDays: TRIAL.metricsRetentionDays,
			sftp: false,
		};
	}
	return {
		backupRetentionDays: plan.backupRetentionDays,
		backupSlots: plan.backupSlots,
		forcedIdleMinutes: null,
		maxExtraPorts: PAID_MAX_EXTRA_PORTS,
		metricsRetentionDays: plan.metricsRetentionDays,
		sftp: true,
	};
}

export const TrialStatusDtoSchema = z.object({
	/** The user may create a trial server now. */
	eligible: z.boolean(),
	freeHoursRemaining: z.number().min(0),
	freeHoursTotal: z.number().int(),
	/** Why not eligible. */
	reason: z
		.enum([
			"email_unverified",
			"already_has_trial",
			"hours_exhausted",
			"disabled",
			/** The (canonical) email already started a trial on another account. */
			"email_used",
			/** The network (IPv4 address / IPv6 /64) used up its trials. */
			"network_limit",
		])
		.nullable(),
	/** The user's live trial server, if any. */
	serverId: z.string().nullable(),
});
export type TrialStatusDto = z.infer<typeof TrialStatusDtoSchema>;
