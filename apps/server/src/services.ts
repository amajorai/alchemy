import { createAuth } from "@alchemy/auth";
import { createPolarClient } from "@alchemy/auth/lib/payments";
import { createDb, syncIndexes } from "@alchemy/db";
import { agentBuildId } from "@alchemy/infra/bundle-hash";
import { MAX_CONCURRENT_UPLOADS_PER_USER } from "@alchemy/shared/api";
import { WAKE_REQUESTS_PER_MINUTE } from "@alchemy/shared/waker";
import { BillingService } from "./billing/service";
import { type AppConfig, loadConfig } from "./config";
import { ENV } from "./env.server";
import { createFeatureServices } from "./feature-services";
import {
	createMailSinkTransport,
	createResendTransport,
	createVerificationSender,
} from "./lib/email";
import { createLogger, errorMessage } from "./lib/logger";
import { TokenBucketLimiter } from "./lib/rate-limit";
import { UploadSlots } from "./lib/upload-slots";
import { Notifier } from "./notifications/notifier";
import { JobQueue } from "./provisioner/queue";
import { ServerBus } from "./realtime/bus";
import { Scheduler } from "./scheduler/scheduler";
import { ApiKeyService } from "./services/api-keys";
import { ModrinthClient } from "./services/modrinth";
import { ServerStore } from "./services/server-store";
import {
	type AgentHookObservers,
	createAgentHooks,
} from "./tunnel/agent-hooks";
import { TunnelHub } from "./tunnel/hub";
import type { AppDeps } from "./types";

const log = createLogger("services");

/** Wire every long-lived service. Connects to MongoDB. */
export async function createServices(
	config: AppConfig = loadConfig(ENV)
): Promise<AppDeps> {
	const db = await createDb({ DATABASE_URL: config.databaseUrl });
	await syncIndexes();

	const bus = new ServerBus();
	// v4 F4: the build agents are compared against (outdated detection).
	if (!config.agentBuildId) {
		try {
			config.agentBuildId = agentBuildId(config.repoRoot);
		} catch (error) {
			log.warn("agent build id unavailable; outdated detection is off", {
				error: errorMessage(error),
			});
		}
	}
	const store = new ServerStore(bus, {
		agentBuildId: config.agentBuildId,
		dnsZone: config.dnsZone,
	});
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
	const email = config.e2e.mailSinkUrl
		? createMailSinkTransport(config.e2e.mailSinkUrl)
		: createResendTransport(config.resendApiKey, config.emailFrom);
	const sendVerificationEmail = createVerificationSender(email, config.nodeEnv);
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
			cookieSameSite: config.authCookieSameSite,
			desktopOrigins: config.corsOrigins.slice(1),
			nativeOrigins: config.nativeAppOrigins,
			nodeEnv: config.nodeEnv,
			polarProducts: config.polarProducts,
			...(sendVerificationEmail ? { sendVerificationEmail } : {}),
			webhooks: billing.webhookHandlers(),
		}
	);
	let hub: TunnelHub | null = null;
	const observers: AgentHookObservers = {};
	hub = new TunnelHub(
		createAgentHooks({
			bus,
			getHub: () => hub as TunnelHub,
			observers,
			queue,
			secret: config.betterAuthSecret,
			store,
		})
	);
	const features = createFeatureServices(
		{ billing, bus, config, email, hub, queue, store },
		observers
	);
	return {
		...features,
		apiKeys: ApiKeyService.fromAuth(auth),
		auth,
		billing,
		bus,
		config,
		email,
		hub,
		limits: createLimits(),
		modrinth: new ModrinthClient({
			userAgent: `alchemy-game-cloud/2.0 (${config.publicWebUrl})`,
		}),
		notifier: new Notifier({
			allowPrivateHosts: config.e2e.allowPrivateHosts,
			email,
			logEmailsWithoutTransport: config.nodeEnv === "development",
			secret: config.betterAuthSecret,
			webUrl: config.publicWebUrl,
		}),
		queue,
		scheduler: new Scheduler({
			billing,
			bus,
			hub,
			offsite: features.offsite,
			queue,
			store,
		}),
		store,
		uploads: new UploadSlots(MAX_CONCURRENT_UPLOADS_PER_USER),
	};
}

const HOUR_SECONDS = 3600;
const AUTH_FAILURES_PER_MINUTE = 10;
/** v4 F5: subdomain availability checks per user and minute. */
const SUBDOMAIN_CHECKS_PER_MINUTE = 30;

/** Per-key token buckets (in-memory; one API instance). */
export function createLimits(): AppDeps["limits"] {
	return {
		// v3 H10: 10 failed authentications per IP and minute, then 429.
		authFailures: new TokenBucketLimiter({
			capacity: AUTH_FAILURES_PER_MINUTE,
			refillPerSecond: AUTH_FAILURES_PER_MINUTE / 60,
		}),
		checkout: new TokenBucketLimiter({
			capacity: 10,
			refillPerSecond: 10 / HOUR_SECONDS,
		}),
		commands: new TokenBucketLimiter({ capacity: 20, refillPerSecond: 2 }),
		files: new TokenBucketLimiter({ capacity: 60, refillPerSecond: 5 }),
		invites: new TokenBucketLimiter({
			capacity: 20,
			refillPerSecond: 20 / HOUR_SECONDS,
		}),
		notificationTests: new TokenBucketLimiter({
			capacity: 5,
			refillPerSecond: 5 / 60,
		}),
		subdomains: new TokenBucketLimiter({
			capacity: SUBDOMAIN_CHECKS_PER_MINUTE,
			refillPerSecond: SUBDOMAIN_CHECKS_PER_MINUTE / 60,
		}),
		// v5 B3/M5: waitlist sign-ups, per client IP.
		waitlist: new TokenBucketLimiter({
			capacity: 10,
			refillPerSecond: 10 / HOUR_SECONDS,
		}),
		wake: new TokenBucketLimiter({
			capacity: WAKE_REQUESTS_PER_MINUTE,
			refillPerSecond: WAKE_REQUESTS_PER_MINUTE / 60,
		}),
	};
}
