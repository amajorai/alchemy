import { createHetznerReader } from "./lib/hetzner-api";
import { HetznerAvailability } from "./lib/hetzner-availability";
import { HetznerBudget } from "./lib/hetzner-budget";
import { CapacityGauge } from "./services/capacity-gauge";
import { type DomainResolver, DomainService } from "./services/domains";
import { FleetService } from "./services/fleet";
import { MetricsService } from "./services/metrics";
import { ModpackService } from "./services/modpacks";
import { OffsiteBackupService } from "./services/offsite-backups";
import { changeServerPlan } from "./services/plan-change";
import { PluginSources } from "./services/plugin-sources";
import { SftpService } from "./services/sftp";
import { TrialService } from "./services/trial";
import { TurnstileVerifier } from "./services/turnstile";
import { VersionCatalog } from "./services/versions";
import type { AgentHookObservers } from "./tunnel/agent-hooks";
import type { AppDeps } from "./types";

export type FeatureServices = Pick<
	AppDeps,
	| "availability"
	| "capacity"
	| "hetzner"
	| "domains"
	| "fleet"
	| "metrics"
	| "modpacks"
	| "offsite"
	| "plugins"
	| "sftp"
	| "trial"
	| "turnstile"
	| "versions"
>;

export interface FeatureServiceOptions {
	/** Upstream fetch (version lists, modpack / plugin search, Turnstile). */
	fetch?: typeof fetch;
	/**
	 * v5: Hetzner API requests (availability, capacity gauge). Only used
	 * with the alchemy driver and HCLOUD_TOKEN.
	 */
	hetznerFetch?: typeof fetch;
	/** DNS lookups of the custom domain verifier. */
	resolver?: DomainResolver;
	/** Bucket requests (offsite backups). */
	s3Fetch?: typeof fetch;
}

/**
 * Build the v4 services and connect them to the tunnel (`observers` is the
 * object passed to `createAgentHooks`) and the bus.
 */
export function createFeatureServices(
	base: Pick<
		AppDeps,
		"billing" | "bus" | "config" | "email" | "hub" | "queue" | "store"
	>,
	observers: AgentHookObservers,
	options: FeatureServiceOptions = {}
): FeatureServices {
	const { bus, config, hub, queue, store } = base;
	const userAgent = `alchemy-game-cloud/4.0 (${config.publicWebUrl})`;
	const turnstile = new TurnstileVerifier(
		config.turnstile.secretKey,
		options.fetch
	);
	const offsite = new OffsiteBackupService({
		bus,
		config: config.backupS3,
		fetch: options.s3Fetch,
		hub,
	});
	const sftp = new SftpService({ dnsZone: config.dnsZone, hub });
	// v5 B3/B5/M3: live stock, account usage and the API budget of the
	// customer project (alchemy driver, or tests injecting `hetznerFetch`).
	const hetznerBudget = new HetznerBudget({
		reserve: config.hetznerRateLimitReserve,
	});
	const hetzner =
		config.hcloudToken &&
		(config.provisionerDriver === "alchemy" || options.hetznerFetch)
			? createHetznerReader({
					budget: hetznerBudget,
					fetch: options.hetznerFetch,
					token: config.hcloudToken,
				})
			: null;
	const metrics = new MetricsService();
	observers.onBackup = (serverId, backup) =>
		offsite.onBackupEvent(serverId, backup);
	observers.onStats = (serverId, stats) => metrics.record(serverId, stats);
	observers.onRequest = async (serverId, method, params) => {
		if (method === "sftp.auth") {
			return await sftp.authenticate(
				serverId,
				params as Parameters<SftpService["authenticate"]>[1]
			);
		}
		throw new Error(`Unhandled agent request ${method}`);
	};
	// v4 F9: a member whose access changed must log in again.
	bus.onAccessChange((serverId, userId) => {
		sftp.revoke(serverId, [userId]).catch(() => undefined);
	});
	const trial = new TrialService({
		billing: base.billing,
		bus,
		config,
		email: base.email,
		queue,
		store,
		turnstile,
	});
	// v4 F10: a paid trial-upgrade checkout ends the trial and applies the plan.
	base.billing.setTrialUpgradeHandler(async (serverId, planId) => {
		const server = await store.findById(serverId);
		if (!server?.trial?.active) {
			return;
		}
		const ended = await trial.endTrial(server);
		const { server: changed } = await changeServerPlan(
			{ billing: base.billing, hub, queue, store },
			ended,
			planId,
			server.userId
		);
		// The upgraded server is billed like a paid create in this mode; a
		// usage-billed server starts metering now.
		const mode = base.billing.mode === "usage" ? "usage" : "subscription";
		await store.update(changed._id.toString(), {
			$set: {
				"billing.meteredThrough": mode === "usage" ? new Date() : null,
				"billing.mode": mode,
			},
		});
	});
	return {
		availability: new HetznerAvailability({ reader: hetzner }),
		capacity: new CapacityGauge({
			config,
			email: base.email,
			reader: hetzner,
		}),
		domains: new DomainService({
			dnsZone: config.dnsZone,
			resolver: options.resolver,
			store,
		}),
		fleet: new FleetService({ config, queue }),
		hetzner: hetzner ? { budget: hetznerBudget, reader: hetzner } : null,
		metrics,
		modpacks: new ModpackService({
			curseforgeApiKey: config.curseforgeApiKey,
			fetch: options.fetch,
			userAgent,
		}),
		offsite,
		plugins: new PluginSources({ fetch: options.fetch, userAgent }),
		sftp,
		trial,
		turnstile,
		versions: new VersionCatalog({ fetch: options.fetch, userAgent }),
	};
}
