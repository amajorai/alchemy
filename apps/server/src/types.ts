import type { Auth } from "@alchemy/auth";
import type { EvlogVariables } from "evlog/hono";

import type { BillingService } from "./billing/service";
import type { AppConfig } from "./config";
import type { EmailTransport } from "./lib/email";
import type { TokenBucketLimiter } from "./lib/rate-limit";
import type { UploadSlots } from "./lib/upload-slots";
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
		/** Checkout reopen (F7c), per user. */
		checkout: TokenBucketLimiter;
		/** Console commands (REST + WS + AI tool). */
		commands: TokenBucketLimiter;
		/** File mutations and uploads. */
		files: TokenBucketLimiter;
		/** Invitations, per owner. */
		invites: TokenBucketLimiter;
		/** Waker wake requests, per server. */
		wake: TokenBucketLimiter;
	};
	modrinth: ModrinthClient;
	queue: JobQueue;
	/** Scheduled tasks (F2); set once the services are wired. */
	scheduler: Scheduler;
	store: ServerStore;
	/** Concurrent multipart uploads per user (F7a). */
	uploads: UploadSlots;
}
