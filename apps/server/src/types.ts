import type { Auth } from "@alchemy/auth";
import type { EvlogVariables } from "evlog/hono";

import type { BillingService } from "./billing/service";
import type { AppConfig } from "./config";
import type { TokenBucketLimiter } from "./lib/rate-limit";
import type { JobQueue } from "./provisioner/queue";
import type { ServerBus } from "./realtime/bus";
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
	hub: TunnelHub;
	limits: {
		/** Console commands (REST + WS + AI tool). */
		commands: TokenBucketLimiter;
		/** File mutations and uploads. */
		files: TokenBucketLimiter;
	};
	queue: JobQueue;
	store: ServerStore;
}
