import type { Auth } from "@alchemy/auth";
import type { ApiKeyScope } from "@alchemy/shared/api-keys";
import type { EvlogVariables } from "evlog/hono";

import type { BillingService } from "./billing/service";
import type { AppConfig } from "./config";
import type { EmailTransport } from "./lib/email";
import type { HetznerReader } from "./lib/hetzner-api";
import type { HetznerAvailability } from "./lib/hetzner-availability";
import type { HetznerBudget } from "./lib/hetzner-budget";
import type { TokenBucketLimiter } from "./lib/rate-limit";
import type { UploadSlots } from "./lib/upload-slots";
import type { Notifier } from "./notifications/notifier";
import type { JobQueue } from "./provisioner/queue";
import type { ServerBus } from "./realtime/bus";
import type { Scheduler } from "./scheduler/scheduler";
import type { ApiKeyService } from "./services/api-keys";
import type { CapacityGauge } from "./services/capacity-gauge";
import type { DomainService } from "./services/domains";
import type { FleetService } from "./services/fleet";
import type { MetricsService } from "./services/metrics";
import type { ModpackService } from "./services/modpacks";
import type { ModrinthClient } from "./services/modrinth";
import type { OffsiteBackupService } from "./services/offsite-backups";
import type { PluginSources } from "./services/plugin-sources";
import type { ServerStore } from "./services/server-store";
import type { SftpService } from "./services/sftp";
import type { TrialService } from "./services/trial";
import type { TurnstileVerifier } from "./services/turnstile";
import type { VersionCatalog } from "./services/versions";
import type { TunnelHub } from "./tunnel/hub";

export type SessionUser = Auth["$Infer"]["Session"]["user"];

/**
 * Who authenticated a request (v4 F3): a session (`keyId` null) or a
 * personal API key with its scope (intersected with live access).
 */
export interface Principal {
	keyId: string | null;
	scope: ApiKeyScope | null;
	/** v6: the Better Auth session of a session request (absent for keys). */
	sessionId?: string | null;
	userId: string;
}

export interface AppEnv {
	Variables: EvlogVariables["Variables"] & {
		principal?: Principal;
		user: SessionUser;
	};
}

export interface AppDeps {
	/** v4 F3: personal API keys (Better Auth apiKey plugin). */
	apiKeys: ApiKeyService;
	auth: Auth;
	/** v5 B3: live Hetzner stock per plan × location. */
	availability: HetznerAvailability;
	billing: BillingService;
	bus: ServerBus;
	/** v5 B5: Hetzner account limits gauge. */
	capacity: CapacityGauge;
	config: AppConfig;
	/** v4 F5: custom domains. */
	domains: DomainService;
	/** Invitation emails; null when RESEND_API_KEY / EMAIL_FROM are unset. */
	email: EmailTransport | null;
	/** v4 F4: fleet view and rollouts. */
	fleet: FleetService;
	/**
	 * v5 M3: the customer project's API reader and request budget; null
	 * without a Hetzner token (local driver).
	 */
	hetzner: { budget: HetznerBudget; reader: HetznerReader } | null;
	hub: TunnelHub;
	limits: {
		/** Failed agent / waker authentications, per client IP (v3 H10). */
		authFailures: TokenBucketLimiter;
		/** Checkout reopen (F7c), per user. */
		checkout: TokenBucketLimiter;
		/** Console commands (REST + WS + AI tool). */
		commands: TokenBucketLimiter;
		/** File mutations and uploads. */
		files: TokenBucketLimiter;
		/** Invitations, per owner. */
		invites: TokenBucketLimiter;
		/** Notification test deliveries, per user (v3 F1). */
		notificationTests: TokenBucketLimiter;
		/** v4 F5: subdomain availability checks, per user. */
		subdomains: TokenBucketLimiter;
		/** v5: waitlist sign-ups, per client IP. */
		waitlist: TokenBucketLimiter;
		/** Waker wake requests, per server. */
		wake: TokenBucketLimiter;
	};
	/** v4 F11: per-minute metrics history. */
	metrics: MetricsService;
	/** v4 F6: modpack search proxies (Modrinth, CurseForge, FTB). */
	modpacks: ModpackService;
	modrinth: ModrinthClient;
	/** Event notifications (v3 F1); null disables the notification routes. */
	notifier: Notifier | null;
	/** v4 F2: backup records and offsite copies (disabled without BACKUP_S3_*). */
	offsite: OffsiteBackupService;
	/** v4 F6: Hangar / Spiget plugin sources. */
	plugins: PluginSources;
	queue: JobQueue;
	/** Process-level state for /health/ready (v3 H12); set by index.ts. */
	runtime?: RuntimeState;
	/** Scheduled tasks (F2); set once the services are wired. */
	scheduler: Scheduler;
	/** v4 F9: SFTP credentials and logins. */
	sftp: SftpService;
	store: ServerStore;
	/** v4 F10: free trials. */
	trial: TrialService;
	/** v4 F10/F12: Cloudflare Turnstile (no-op without a secret). */
	turnstile: TurnstileVerifier;
	/** Concurrent multipart uploads per user (F7a). */
	uploads: UploadSlots;
	/** v4 F7: Minecraft version lists. */
	versions: VersionCatalog;
}

/** A periodic loop reported by /health/ready (stale after 3x its interval). */
export interface LoopSource {
	readonly intervalMs: number;
	readonly lastTickAt: Date | null;
}

/** Boot-time state the readiness probe reads (v3 H12). */
export interface RuntimeState {
	/** SIGTERM received: the provisioner drains and readiness fails. */
	draining: boolean;
	/** Loops running in this process; absent ones are not checked. */
	loops: {
		/** v5 platform chores. */
		maintenance?: LoopSource;
		provisioner?: LoopSource;
		scheduler?: LoopSource;
		usage?: LoopSource;
		/** v6 OBS-3: platform watchdog (alerts, status samples). */
		watchdog?: LoopSource;
	};
	/** Process start (a loop that never ticked is stale after 3x its interval). */
	startedAt: Date;
}
