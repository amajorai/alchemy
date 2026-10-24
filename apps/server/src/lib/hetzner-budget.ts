import type { ProvisionAction } from "@alchemy/shared/api";

import { createLogger } from "./logger";

const log = createLogger("hetzner-budget");

/** Hetzner allows 3600 requests per hour and project. */
export const HETZNER_REQUESTS_PER_HOUR = 3600;
/** A reading older than this is refreshed before the next job is claimed. */
export const BUDGET_STALE_MS = 60_000;

/** Actions admitted while the budget is below its reserve (wakes first). */
export const LOW_BUDGET_ACTIONS: readonly ProvisionAction[] = ["wake"];

export interface BudgetReading {
	at: number;
	/** `RateLimit-Limit` (requests per hour). */
	limit: number | null;
	/** `RateLimit-Remaining`. */
	remaining: number;
	/** `RateLimit-Reset` (epoch seconds) as a date; null when absent. */
	resetAt: Date | null;
}

function headerNumber(headers: Headers, name: string): number | null {
	const raw = headers.get(name);
	if (raw === null || raw.trim() === "") {
		return null;
	}
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * v5 M3: the customer project's Hetzner API budget, read from the
 * `RateLimit-Remaining` header of every Hetzner response the control plane
 * sees (and refreshed with a cheap request before jobs are claimed). Below
 * `reserve` remaining requests the provisioner only starts wakes, so a
 * burst of deploys or redeploys never leaves players unable to wake their
 * servers.
 */
export class HetznerBudget {
	private reading: BudgetReading | null = null;
	private readonly now: () => number;
	readonly reserve: number;

	constructor(options: { now?: () => number; reserve: number }) {
		this.now = options.now ?? Date.now;
		this.reserve = options.reserve;
	}

	/** Record a response's `RateLimit-*` headers (ignored when absent). */
	observe(headers: Headers): void {
		const remaining = headerNumber(headers, "ratelimit-remaining");
		if (remaining === null) {
			return;
		}
		const reset = headerNumber(headers, "ratelimit-reset");
		const previous = this.reading;
		this.reading = {
			at: this.now(),
			limit: headerNumber(headers, "ratelimit-limit"),
			remaining,
			resetAt: reset === null ? null : new Date(reset * 1000),
		};
		const low = remaining < this.reserve;
		if (low && (previous === null || previous.remaining >= this.reserve)) {
			log.warn("hetzner api budget low: only wakes are started", {
				remaining,
				reserve: this.reserve,
			});
		}
	}

	/** The latest reading (null before the first). */
	current(): BudgetReading | null {
		return this.reading;
	}

	/** Whether the reading is missing or older than {@link BUDGET_STALE_MS}. */
	isStale(): boolean {
		return (
			this.reading === null || this.now() - this.reading.at > BUDGET_STALE_MS
		);
	}

	/**
	 * Actions the provisioner may start now: all of them (null) unless the
	 * fresh budget is below the reserve, then only wakes. A reading past its
	 * reset time no longer limits.
	 */
	admittedActions(): readonly ProvisionAction[] | null {
		const { reading } = this;
		if (!reading || reading.remaining >= this.reserve) {
			return null;
		}
		if (reading.resetAt && reading.resetAt.getTime() <= this.now()) {
			return null;
		}
		return LOW_BUDGET_ACTIONS;
	}
}
