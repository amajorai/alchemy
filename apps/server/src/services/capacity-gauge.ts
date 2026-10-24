import { serverStaticIp } from "@alchemy/db/dto";
import {
	GameServer,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import type { ServerStatus } from "@alchemy/shared/api";
import {
	CAPACITY_ALERT_RATIO,
	type CapacityGaugeDto,
	type CapacityResource,
	CapacityResourceSchema,
	capacityBlockingResource,
	capacityGaugeEntry,
	capacityNeededForServer,
	type WakerLoad,
} from "@alchemy/shared/availability";
import { PLANS, type PlanId } from "@alchemy/shared/plans";

import type { AppConfig } from "../config";
import type { EmailTransport } from "../lib/email";
import { escapeHtml } from "../lib/email";
import type { HetznerReader } from "../lib/hetzner-api";
import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("capacity-gauge");

/** The gauge is re-counted at most this often. */
export const CAPACITY_GAUGE_CACHE_MS = 2 * 60_000;
/** One operator alert per resource and level within this window. */
export const CAPACITY_ALERT_INTERVAL_MS = 6 * 60 * 60_000;

/** Statuses in which a server has a VM (and its primary IPv4). */
const VM_STATUSES: readonly ServerStatus[] = [
	"provisioning",
	"installing",
	"active",
	"waking",
	"unreachable",
	"hibernating",
];
/** Statuses in which a server's stack (Volume, Firewall, IP) exists. */
const STACK_ABSENT: ServerStatus[] = ["pending_payment", "queued", "deleted"];

type Counts = Record<CapacityResource, number>;

/**
 * v5 B5: Hetzner account usage against the `HETZNER_LIMIT_*` limits. With
 * a token it counts the customer project's servers, Primary IPs, Floating
 * IPs, Volumes (and their GB) and Firewalls through the API, plus the
 * same counts of the platform project when `PLATFORM_HCLOUD_TOKEN` is set
 * (Hetzner limits span the whole account, so the control plane's Firewalls
 * and VM count too); without one (local driver) it estimates from the
 * database. Creates are refused at `CAPACITY_REFUSE_RATIO`; operators are
 * alerted from `CAPACITY_ALERT_RATIO` on. The gauge also lists the load of
 * every live waker (v5 H5).
 */
export class CapacityGauge {
	private readonly config: Pick<AppConfig, "adminEmails" | "hetznerLimits">;
	private readonly email: EmailTransport | null;
	private readonly reader: HetznerReader | null;
	private readonly platformReader: HetznerReader | null;
	private readonly wakers: (() => Promise<WakerLoad[]>) | null;
	private readonly now: () => number;
	private cached: { at: number; gauge: CapacityGaugeDto } | null = null;
	private readonly alerted = new Map<string, number>();

	constructor(options: {
		config: Pick<AppConfig, "adminEmails" | "hetznerLimits">;
		email: EmailTransport | null;
		now?: () => number;
		/**
		 * The platform project (`PLATFORM_HCLOUD_TOKEN`), when it is not the
		 * customer project: its usage counts against the same account limits.
		 */
		platformReader?: HetznerReader | null;
		reader: HetznerReader | null;
		/** Load per live waker (v5 H5); a failure leaves the list out. */
		wakers?: () => Promise<WakerLoad[]>;
	}) {
		this.config = options.config;
		this.email = options.email;
		this.reader = options.reader;
		this.platformReader = options.platformReader ?? null;
		this.wakers = options.wakers ?? null;
		this.now = options.now ?? Date.now;
	}

	/** `GET /api/admin/capacity`. */
	async gauge(options: { fresh?: boolean } = {}): Promise<CapacityGaugeDto> {
		const now = this.now();
		if (
			!options.fresh &&
			this.cached &&
			now - this.cached.at < CAPACITY_GAUGE_CACHE_MS
		) {
			return this.cached.gauge;
		}
		const [counts, wakers] = await Promise.all([
			this.count(),
			this.wakerLoads(),
		]);
		const resources = CapacityResourceSchema.options.map((resource) =>
			capacityGaugeEntry(
				resource,
				counts[resource],
				this.config.hetznerLimits[resource] ?? null
			)
		);
		const gauge: CapacityGaugeDto = {
			checkedAt: new Date(now).toISOString(),
			refusingCreates: resources.some((entry) => entry.level === "refuse"),
			resources,
			...(wakers ? { wakers } : {}),
		};
		this.cached = { at: now, gauge };
		return gauge;
	}

	/**
	 * The resource a new server would push to the refuse ratio, or null.
	 * A failing count never blocks creates (logged).
	 */
	blockingResource(input: {
		staticIp: boolean;
		volumeGb: number;
	}): Promise<CapacityResource | null> {
		return this.blockingNeeded(capacityNeededForServer(input));
	}

	/**
	 * The resource adding `needed` would push to the refuse ratio, or null
	 * (also when no limits are configured, or the count fails: logged).
	 */
	async blockingNeeded(
		needed: Partial<Record<CapacityResource, number>>
	): Promise<CapacityResource | null> {
		if (Object.keys(this.config.hetznerLimits).length === 0) {
			return null;
		}
		try {
			const gauge = await this.gauge();
			return capacityBlockingResource(gauge, needed);
		} catch (error) {
			log.error("capacity gauge unavailable; not refusing creates", {
				error: errorMessage(error),
			});
			return null;
		}
	}

	/** Forget the cached counts (after creates / deletes). */
	invalidate(): void {
		this.cached = null;
	}

	/**
	 * Alert operators (log + email to ADMIN_EMAILS) about every resource at
	 * `CAPACITY_ALERT_RATIO` or more, once per resource and level per
	 * CAPACITY_ALERT_INTERVAL_MS. Returns the resources alerted now.
	 */
	async checkAlerts(): Promise<CapacityResource[]> {
		const gauge = await this.gauge({ fresh: true });
		const now = this.now();
		const due = gauge.resources.filter((entry) => {
			if (entry.level !== "alert" && entry.level !== "refuse") {
				return false;
			}
			const key = `${entry.resource}:${entry.level}`;
			const last = this.alerted.get(key) ?? 0;
			if (now - last < CAPACITY_ALERT_INTERVAL_MS) {
				return false;
			}
			this.alerted.set(key, now);
			return true;
		});
		if (due.length === 0) {
			return [];
		}
		const lines = due.map(
			(entry) =>
				`${entry.resource}: ${entry.used} of ${entry.limit} (${Math.round((entry.ratio ?? 0) * 100)}%, ${entry.level})`
		);
		log.error("hetzner account capacity alert", {
			alertRatio: CAPACITY_ALERT_RATIO,
			resources: lines,
		});
		await this.emailOperators(
			"Hetzner capacity alert: raise the account limits",
			`These Hetzner account limits are nearly used up (creates are refused at 90%):\n\n${lines.join("\n")}\n\nOpen a limit-increase ticket in the Hetzner console.`
		);
		return due.map((entry) => entry.resource);
	}

	/** Email every operator (ADMIN_EMAILS); never throws. */
	async emailOperators(subject: string, text: string): Promise<void> {
		if (!this.email) {
			return;
		}
		const html = `<pre>${escapeHtml(text)}</pre>`;
		for (const to of this.config.adminEmails) {
			await this.email.send({ html, subject, text, to }).catch(() => false);
		}
	}

	private async count(): Promise<Counts> {
		if (!this.reader) {
			return await countFromDatabase();
		}
		const [customer, platform] = await Promise.all([
			countFromHetzner(this.reader),
			this.platformReader ? countFromHetzner(this.platformReader) : null,
		]);
		return platform ? sumCounts(customer, platform) : customer;
	}

	private async wakerLoads(): Promise<WakerLoad[] | null> {
		if (!this.wakers) {
			return null;
		}
		try {
			return await this.wakers();
		} catch (error) {
			log.warn("waker load unavailable", { error: errorMessage(error) });
			return null;
		}
	}
}

/** Usage of two projects of one Hetzner account. */
export function sumCounts(a: Counts, b: Counts): Counts {
	const out = { ...a };
	for (const resource of CapacityResourceSchema.options) {
		out[resource] = a[resource] + b[resource];
	}
	return out;
}

async function countFromHetzner(reader: HetznerReader): Promise<Counts> {
	const [servers, primaryIps, floatingIps, firewalls, volumes] =
		await Promise.all([
			reader.count("/servers"),
			reader.count("/primary_ips"),
			reader.count("/floating_ips"),
			reader.count("/firewalls"),
			reader.list("/volumes", "volumes"),
		]);
	const volumeGb = volumes.reduce<number>((sum, volume) => {
		const size = (volume as { size?: unknown } | null)?.size;
		return sum + (typeof size === "number" ? size : 0);
	}, 0);
	return {
		firewalls,
		floating_ips: floatingIps,
		primary_ips: primaryIps,
		servers,
		volume_gb: volumeGb,
		volumes: volumes.length,
	};
}

/** Estimate without Hetzner access (local driver): one stack per server. */
async function countFromDatabase(): Promise<Counts> {
	const servers = await GameServer.find({ status: { $nin: STACK_ABSENT } })
		.select({
			extraPorts: 1,
			gameId: 1,
			"hetzner.volumeGb": 1,
			planId: 1,
			staticIp: 1,
			status: 1,
			trial: 1,
		})
		.lean<
			Pick<
				GameServerFields,
				| "extraPorts"
				| "gameId"
				| "hetzner"
				| "planId"
				| "staticIp"
				| "status"
				| "trial"
			>[]
		>()
		.exec();
	let vms = 0;
	let floating = 0;
	let volumeGb = 0;
	// v5 B4: one shared Firewall per game, plus an "Extras" Firewall per
	// server with extra ports (SFTP is on the shared ones).
	const games = new Set<string>();
	let extras = 0;
	for (const server of servers) {
		games.add(server.gameId);
		if ((server.extraPorts?.length ?? 0) > 0) {
			extras += 1;
		}
		if (VM_STATUSES.includes(server.status)) {
			vms += 1;
		}
		if (serverStaticIp(server)) {
			floating += 1;
		}
		volumeGb +=
			server.hetzner?.volumeGb ?? PLANS[server.planId as PlanId]?.volumeGb ?? 0;
	}
	return {
		firewalls: games.size + extras,
		floating_ips: floating,
		primary_ips: vms,
		servers: vms,
		volume_gb: volumeGb,
		volumes: servers.length,
	};
}
