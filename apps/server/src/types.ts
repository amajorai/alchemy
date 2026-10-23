import type { Auth } from "@alchemy/auth";
import type { EvlogVariables } from "evlog/hono";

import type { BillingService } from "./billing/service";
import type { AppConfig } from "./config";
import type { EmailTransport } from "./lib/email";
import type { TokenBucketLimiter } from "./lib/rate-limit";
import type { UploadSlots } from "./lib/upload-slots";
import type { Notifier } from "./notifications/notifier";
import type { JobQueue } from "./provisioner/queue";
import type { ServerBus } from "./realtime/bus";
import type { Scheduler } from "./scheduler/scheduler";
import type { ModrinthClient } from "./services/modrinth";
import type { ServerStore } from "./services/server-store";
import type { TunnelHub } from "./tunnel/hub";

export type SessionUser = Auth["$Infer"]["Session"]["user"];

export interface AppEnv {
	Variables: EvlogVariables["Variables"] & { user: SessionUser };
}

export interface AppDeps {
	auth: Auth;
	billing: BillingService;
	bus: ServerBus;
	config: AppConfig;
	/** Invitation emails; null when RESEND_API_KEY / EMAIL_FROM are unset. */
	email: EmailTransport | null;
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
		/** Waker wake requests, per server. */
		wake: TokenBucketLimiter;
	};
	modrinth: ModrinthClient;
	/** Event notifications (v3 F1); null disables the notification routes. */
	notifier: Notifier | null;
	queue: JobQueue;
	/** Process-level state for /health/ready (v3 H12); set by index.ts. */
	runtime?: RuntimeState;
	/** Scheduled tasks (F2); set once the services are wired. */
	scheduler: Scheduler;
	store: ServerStore;
	/** Concurrent multipart uploads per user (F7a). */
	uploads: UploadSlots;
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
		provisioner?: LoopSource;
		scheduler?: LoopSource;
		usage?: LoopSource;
	};
	/** Process start (a loop that never ticked is stale after 3x its interval). */
	startedAt: Date;
}
