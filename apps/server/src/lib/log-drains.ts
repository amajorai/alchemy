import type {
	LogDrainConfig,
	LogDrainKind,
} from "@alchemy/shared/observability";
import type { DrainContext } from "evlog";
import { createAxiomDrain } from "evlog/axiom";
import { createOTLPDrain } from "evlog/otlp";
import { createDrainPipeline } from "evlog/pipeline";
import { createSentryDrain } from "evlog/sentry";

/**
 * v6 OBS-1: ship evlog wide events to the drains named in LOG_DRAIN, next
 * to the journal (stdout) and, outside production, the fs drain. OTLP and
 * Axiom get batched (50 events or 5 s); Sentry gets error-level events
 * only (error tracking), sent one by one.
 */

type Drain = (ctx: DrainContext) => void | Promise<void>;

export interface LogDrains {
	/** Every configured drain composed (null when LOG_DRAIN is unset). */
	drain: Drain | null;
	/** Deliver what is buffered (SIGTERM). */
	flush: () => Promise<void>;
	kinds: readonly LogDrainKind[];
}

const BATCH_SIZE = 50;
const BATCH_INTERVAL_MS = 5000;
const MAX_BUFFERED_EVENTS = 5000;
const ERROR_LEVELS = new Set(["error", "fatal"]);

/** Only error-level events (Sentry is error tracking, not a log store). */
export function errorsOnly(drain: Drain): Drain {
	return (ctx) =>
		ERROR_LEVELS.has(String(ctx.event.level)) ? drain(ctx) : undefined;
}

type BatchDrain = (events: DrainContext[]) => Promise<void>;

function batched(send: BatchDrain) {
	return createDrainPipeline<DrainContext>({
		batch: { intervalMs: BATCH_INTERVAL_MS, size: BATCH_SIZE },
		maxBufferSize: MAX_BUFFERED_EVENTS,
		retry: { backoff: "exponential", maxAttempts: 3 },
	})(send);
}

const blank = (value: string | undefined): string | undefined =>
	value?.trim() ? value.trim() : undefined;

/** Optional overrides for tests (the real adapters otherwise). */
export interface LogDrainFactories {
	axiom?: (env: Record<string, string | undefined>) => BatchDrain;
	otlp?: (env: Record<string, string | undefined>) => BatchDrain;
	sentry?: (env: Record<string, string | undefined>) => Drain;
}

const DEFAULT_FACTORIES: Required<LogDrainFactories> = {
	axiom: (env) =>
		createAxiomDrain({
			apiKey: blank(env.AXIOM_TOKEN),
			dataset: blank(env.AXIOM_DATASET),
		}),
	otlp: (env) =>
		createOTLPDrain({
			endpoint: blank(env.OTEL_EXPORTER_OTLP_ENDPOINT),
			serviceName: blank(env.OTEL_SERVICE_NAME) ?? "alchemy-server",
		}),
	sentry: (env) =>
		createSentryDrain({
			dsn: blank(env.SENTRY_DSN),
			environment: blank(env.SENTRY_ENVIRONMENT),
			release: blank(env.SENTRY_RELEASE),
		}),
};

/** Build the drains of `config` (from `parseLogDrains`, already validated). */
export function createLogDrains(
	config: Pick<LogDrainConfig, "kinds">,
	env: Record<string, string | undefined>,
	factories: LogDrainFactories = {}
): LogDrains {
	const make = { ...DEFAULT_FACTORIES, ...factories };
	const drains: Drain[] = [];
	const pipelines: { flush: () => Promise<void> }[] = [];
	for (const kind of config.kinds) {
		if (kind === "sentry") {
			drains.push(errorsOnly(make.sentry(env)));
			continue;
		}
		const pipeline = batched(make[kind](env));
		pipelines.push(pipeline);
		drains.push(pipeline);
	}
	const drain: Drain | null =
		drains.length === 0
			? null
			: async (ctx) => {
					// One failing sink never stops the others.
					await Promise.allSettled(drains.map((each) => each(ctx)));
				};
	return {
		drain,
		flush: async () => {
			await Promise.allSettled(pipelines.map((pipeline) => pipeline.flush()));
		},
		kinds: config.kinds,
	};
}

let active: LogDrains | null = null;

/** Register the process's drains (index.ts) so the HTTP middleware can add them. */
export function setActiveLogDrains(drains: LogDrains | null): void {
	active = drains;
}

/** The external drain of this process, if any. */
export function activeLogDrain(): Drain | null {
	return active?.drain ?? null;
}

/** Compose the fs drain (development) with the external drains. */
export function composeDrains(
	...drains: readonly (Drain | null | undefined)[]
): Drain | undefined {
	const present = drains.filter((drain): drain is Drain => Boolean(drain));
	if (present.length === 0) {
		return;
	}
	if (present.length === 1) {
		return present[0];
	}
	return async (ctx) => {
		await Promise.allSettled(present.map((drain) => drain(ctx)));
	};
}
