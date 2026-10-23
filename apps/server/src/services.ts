import { createAuth } from "@alchemy/auth";
import { createPolarClient } from "@alchemy/auth/lib/payments";
import { createDb, syncIndexes } from "@alchemy/db";

import { BillingService } from "./billing/service";
import { type AppConfig, loadConfig } from "./config";
import { ENV } from "./env.server";
import { TokenBucketLimiter } from "./lib/rate-limit";
import { JobQueue } from "./provisioner/queue";
import { ServerBus } from "./realtime/bus";
import { ServerStore } from "./services/server-store";
import { createAgentHooks } from "./tunnel/agent-hooks";
import { TunnelHub } from "./tunnel/hub";
import type { AppDeps } from "./types";

/** Wire every long-lived service. Connects to MongoDB. */
export async function createServices(
	config: AppConfig = loadConfig(ENV)
): Promise<AppDeps> {
	const db = await createDb({ DATABASE_URL: config.databaseUrl });
	await syncIndexes();

	const bus = new ServerBus();
	const store = new ServerStore(bus, { dnsZone: config.dnsZone });
	const queue = new JobQueue();
	const polar = config.polarAccessToken
		? createPolarClient({
				POLAR_ACCESS_TOKEN: config.polarAccessToken,
				POLAR_SERVER: config.polarServer,
			})
		: null;
	const billing = new BillingService({
		mode: config.billingMode,
		polar,
		products: config.polarProducts,
		queue,
		store,
		successUrl: config.polarSuccessUrl,
	});
	const auth = createAuth(
		{
			BETTER_AUTH_SECRET: config.betterAuthSecret,
			BETTER_AUTH_URL: config.betterAuthUrl,
			CORS_ORIGIN: config.corsOrigins[0] ?? config.betterAuthUrl,
			POLAR_ACCESS_TOKEN: config.polarAccessToken,
			POLAR_SERVER: config.polarServer,
			POLAR_SUCCESS_URL: config.polarSuccessUrl,
			POLAR_WEBHOOK_SECRET: config.polarWebhookSecret,
		},
		db,
		{
			desktopOrigins: config.corsOrigins.slice(1),
			polarProducts: config.polarProducts,
			webhooks: billing.webhookHandlers(),
		}
	);
	let hub: TunnelHub | null = null;
	hub = new TunnelHub(
		createAgentHooks({
			bus,
			getHub: () => hub as TunnelHub,
			queue,
			store,
		})
	);
	return {
		auth,
		billing,
		bus,
		config,
		hub,
		limits: {
			commands: new TokenBucketLimiter({ capacity: 20, refillPerSecond: 2 }),
			files: new TokenBucketLimiter({ capacity: 60, refillPerSecond: 5 }),
		},
		queue,
		store,
	};
}
