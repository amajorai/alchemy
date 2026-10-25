import { type Auth, createAuth } from "@alchemy/auth";
import type { PolarClient } from "@alchemy/auth/lib/payments";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import { LEGAL_VERSION } from "@alchemy/shared/legal";
import mongoose from "mongoose";

import { createApp } from "../../src/app";
import { BillingService } from "../../src/billing/service";
import type { AppConfig, BillingMode } from "../../src/config";
import { createFeatureServices } from "../../src/feature-services";
import { createLimits } from "../../src/lib/limits";
import { UploadSlots } from "../../src/lib/upload-slots";
import type { Notifier } from "../../src/notifications/notifier";
import { JobQueue } from "../../src/provisioner/queue";
import { ServerBus } from "../../src/realtime/bus";
import { Scheduler } from "../../src/scheduler/scheduler";
import { ApiKeyService } from "../../src/services/api-keys";
import type { DomainResolver } from "../../src/services/domains";
import { ModrinthClient } from "../../src/services/modrinth";
import { ServerStore } from "../../src/services/server-store";
import {
	type AgentHookObservers,
	createAgentHooks,
} from "../../src/tunnel/agent-hooks";
import { TunnelHub } from "../../src/tunnel/hub";
import type { AppDeps } from "../../src/types";

export const TEST_USER_HEADER = "x-test-user";
/** v6: the fake session's id (default `s-<userId>`). */
export const TEST_SESSION_HEADER = "x-test-session";

export interface TestUser {
	email: string;
	emailVerified: boolean;
	id: string;
	name: string;
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
	const betterAuthSecret = overrides.betterAuthSecret ?? "s".repeat(32);
	const platformSecrets = overrides.platformSecrets ?? [
		{ value: betterAuthSecret, version: 0 },
	];
	return {
		adminEmails: new Set<string>(),
		adminToken: null,
		agentBuildId: null,
		agentIpBinding: false,
		aiModel: "test",
		alchemyState: { kind: "local", url: null },
		authCookieSameSite: "lax",
		backupS3: null,
		betterAuthSecret,
		betterAuthUrl: "https://api.test",
		billingMode: "disabled",
		corsOrigins: ["https://app.test"],
		curseforgeApiKey: null,
		databaseUrl: "mongodb://unused",
		dnsZone: null,
		e2e: { allowPrivateHosts: false, mailSinkUrl: null, testRoutes: false },
		emailFrom: null,
		gameFirewallIds: null,
		googleApiKey: null,
		hcloudToken: null,
		hetznerLimits: {},
		hetznerRateLimitReserve: 300,
		infraHostKeys: false,
		legal: {},
		localDataRoot: "/tmp/.alchemy-local",
		logDrains: { kinds: [], missing: [], unknown: [] },
		maxServersPerUser: 5,
		metricsToken: null,
		nativeAppOrigins: ["alchemy://"],
		// "production" keeps the evlog fs drain off in tests.
		nodeEnv: "production",
		opsAlertWebhookUrl: null,
		platformHcloudToken: null,
		platformSecrets,
		polarAccessToken: null,
		polarProducts: {},
		polarServer: "sandbox",
		polarSuccessUrl: "https://app.test/success",
		polarWebhookSecret: null,
		port: 0,
		provisionerDrainMs: 60_000,
		provisionerDriver: "local",
		provisionerGlobalConcurrency: 4,
		provisionerMaxConcurrentJobs: 4,
		publicApiUrl: "https://api.test",
		publicWebUrl: "https://app.test",
		repoRoot: "/tmp",
		resendApiKey: null,
		runtimeSecret: platformSecrets.at(-1)?.value ?? betterAuthSecret,
		sshKeys: null,
		stableIp: true,
		support: { discordUrl: null, email: null, statusPageUrl: null },
		trialEnabled: true,
		turnstile: { secretKey: null, siteKey: null },
		wakerLocations: [],
		wakerServerIds: {},
		wakerToken: null,
		wakerTokenPrevious: null,
		...overrides,
	};
}

/** Insert a Better Auth user row; returns the session user. */
export async function createUser(
	name: string,
	fields: Partial<TestUser> = {},
	{ consent = true }: { consent?: boolean } = {}
): Promise<TestUser> {
	const _id = new mongoose.Types.ObjectId();
	const user: TestUser = {
		email: `${name}@example.test`,
		emailVerified: true,
		id: _id.toString(),
		name,
		...fields,
	};
	await mongoose.connection.collection("user").insertOne({
		_id,
		createdAt: new Date(),
		email: user.email,
		emailVerified: user.emailVerified,
		name: user.name,
		// v5 B6: test users accepted the current terms unless told otherwise.
		...(consent
			? { termsAcceptedAt: new Date(), termsVersion: LEGAL_VERSION }
			: {}),
		updatedAt: new Date(),
	});
	return user;
}

export interface TestAppOptions {
	billingMode?: BillingMode;
	config?: Partial<AppConfig>;
	fetch?: typeof fetch;
	/** v5: Hetzner API requests (needs `config.hcloudToken`). */
	hetznerFetch?: typeof fetch;
	/** Replace the tunnel hub (e.g. a scripted fake agent). */
	hub?: TunnelHub;
	/** Event notifications (v3 F1); null disables the routes. */
	notifier?: Notifier | null;
	polar?: PolarClient | null;
	products?: Record<string, string>;
	/** v4 F5: DNS lookups of the domain verifier. */
	resolver?: DomainResolver;
	/** v4 F2: bucket requests. */
	s3Fetch?: typeof fetch;
}

let cachedAuth: { auth: Auth; client: unknown } | null = null;

/** A real Better Auth instance on the current mongoose connection (API key tests). */
export function realAuth(config: AppConfig): Auth {
	const client = mongoose.connection.getClient();
	if (cachedAuth && cachedAuth.client === client) {
		return cachedAuth.auth;
	}
	const auth = createAuth(
		{
			BETTER_AUTH_SECRET: config.betterAuthSecret,
			BETTER_AUTH_URL: config.betterAuthUrl,
			CORS_ORIGIN: config.corsOrigins[0] ?? config.betterAuthUrl,
			POLAR_SUCCESS_URL: config.polarSuccessUrl,
		},
		client.db(),
		{ nodeEnv: "test" }
	);
	cachedAuth = { auth, client };
	return auth;
}

/** The real Hono app with a fake Better Auth (session from `x-test-user`). */
export function createTestApp(options: TestAppOptions = {}) {
	const users = new Map<string, TestUser>();
	const auth = {
		api: {
			getSession: ({ headers }: { headers: Headers }) => {
				const id = headers.get(TEST_USER_HEADER);
				const user = id ? users.get(id) : undefined;
				return Promise.resolve(
					user
						? {
								// A real `session` row id only when the test names one
								// (v6: session sockets re-check their row).
								session: {
									id: headers.get(TEST_SESSION_HEADER) ?? undefined,
									userId: user.id,
								},
								user: {
									...user,
									createdAt: new Date(),
									image: null,
									updatedAt: new Date(),
								},
							}
						: null
				);
			},
		},
		handler: () => new Response("auth", { status: 404 }),
		options: { emailAndPassword: { enabled: true } },
	} as unknown as Auth;
	const config = testConfig({
		billingMode: options.billingMode ?? "disabled",
		...options.config,
	});
	const bus = new ServerBus();
	const store = new ServerStore(bus, {
		agentBuildId: config.agentBuildId,
		dnsZone: config.dnsZone,
	});
	const queue = new JobQueue();
	let realHub: TunnelHub | null = null;
	const observers: AgentHookObservers = {};
	realHub =
		options.hub ??
		new TunnelHub(
			createAgentHooks({
				bus,
				getHub: () => realHub as TunnelHub,
				observers,
				queue,
				secret: config.runtimeSecret,
				store,
			})
		);
	const hub = realHub;
	const billing = new BillingService({
		mode: config.billingMode,
		polar: options.polar ?? null,
		products: options.products ?? {},
		queue,
		store,
		successUrl: config.polarSuccessUrl,
	});
	const features = createFeatureServices(
		{ billing, bus, config, email: null, hub, queue, store },
		observers,
		{
			fetch: options.fetch,
			hetznerFetch: options.hetznerFetch,
			resolver: options.resolver,
			s3Fetch: options.s3Fetch,
		}
	);
	const deps: AppDeps = {
		...features,
		// API keys use a real Better Auth instance (apiKey plugin) on the test Mongo.
		apiKeys: ApiKeyService.fromAuth(() => realAuth(config)),
		auth,
		billing,
		bus,
		config,
		email: null,
		hub,
		limits: createLimits(),
		modrinth: new ModrinthClient({ fetch: options.fetch }),
		notifier: options.notifier ?? null,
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
		uploads: new UploadSlots(3),
	};
	const app = createApp(deps);

	const request = (
		user: TestUser | null,
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {}
	) => {
		if (user) {
			users.set(user.id, user);
		}
		const init: RequestInit = {
			headers: {
				...(user ? { [TEST_USER_HEADER]: user.id } : {}),
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...headers,
			},
			method,
		};
		if (body !== undefined) {
			init.body = typeof body === "string" ? body : JSON.stringify(body);
		}
		return app.request(path, init);
	};

	return {
		app,
		deps,
		/** Register a user with the fake session store. */
		login: (user: TestUser) => users.set(user.id, user),
		request,
	};
}

export function createGameServer(
	userId: string,
	fields: Record<string, unknown> = {}
): Promise<GameServerDoc> {
	return GameServer.create({
		autoWake: { enabled: true },
		desiredState: "running",
		// v5 B7: test servers accepted their game's EULA unless told otherwise.
		eula: { acceptedAt: new Date(), acceptedBy: userId },
		gameId: "minecraft-java",
		location: "fsn1",
		name: "Test server",
		planId: "ember",
		slug: `mc-${Math.random().toString(36).slice(2, 10)}`,
		status: "active",
		userId,
		...fields,
	});
}
