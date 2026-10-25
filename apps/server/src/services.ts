import { createAuth } from "@alchemy/auth";
import { createPolarClient } from "@alchemy/auth/lib/payments";
import { createDb, syncIndexes } from "@alchemy/db";
import { agentBuildId } from "@alchemy/infra/bundle-hash";
import { MAX_CONCURRENT_UPLOADS_PER_USER } from "@alchemy/shared/api";
import { BillingService } from "./billing/service";
import { type AppConfig, loadConfig } from "./config";
import { ENV } from "./env.server";
import { createFeatureServices } from "./feature-services";
import {
	createMailSinkTransport,
	createPasswordResetSender,
	createResendTransport,
	createVerificationSender,
} from "./lib/email";
import { createLimits } from "./lib/limits";
import { createLogger, errorMessage } from "./lib/logger";
import { UploadSlots } from "./lib/upload-slots";
import { Notifier } from "./notifications/notifier";
import { JobQueue } from "./provisioner/queue";
import { ServerBus } from "./realtime/bus";
import { Scheduler } from "./scheduler/scheduler";
import { recordAccountAuthEvent } from "./services/account-security";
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
	// v6 U6: the same mailer sends password reset links.
	const sendResetPassword = createPasswordResetSender(email, config.nodeEnv);
	const auth = createAuth(
		{
			BETTER_AUTH_SECRET: config.betterAuthSecret,
			// v7 L3a: versioned keyring (passed only when it is a real rotation).
			BETTER_AUTH_SECRETS: config.platformSecrets,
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
			// v6 L8: sign-ins, password and 2FA changes in the audit log.
			onAccountEvent: async (event) => {
				// v6: a password reset (or change) deletes sessions: open
				// sockets of those sessions re-check and close.
				if (event.type === "account.password_changed") {
					bus.publishSessionsRevoked(event.userId);
				}
				await recordAccountAuthEvent(event);
			},
			polarProducts: config.polarProducts,
			...(sendResetPassword ? { sendResetPassword } : {}),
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
			// v7 L3a: generated fallbacks stay stable across a rotation.
			secret: config.runtimeSecret,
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
			secret: config.platformSecrets,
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
