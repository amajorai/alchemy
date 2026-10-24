import type {
	FleetAgentDto,
	FleetRedeployInput,
	FleetRolloutDto,
} from "@alchemy/shared/fleet";
import { MAX_FLEET_BATCH_SIZE } from "@alchemy/shared/fleet";

/** Operator fleet page helpers (v4 F4). */

const BUILD_ID_CHARS = 10;

export function shortBuildId(buildId: string | null | undefined): string {
	if (!buildId) {
		return "unknown";
	}
	return buildId.length > BUILD_ID_CHARS
		? buildId.slice(0, BUILD_ID_CHARS)
		: buildId;
}

export interface FleetFilters {
	egressMissing: boolean;
	outdatedOnly: boolean;
	q: string;
}

/** Client-side filter on top of the API's (search matches name, slug, owner, id). */
export function filterAgents(
	agents: readonly FleetAgentDto[],
	filters: FleetFilters
): FleetAgentDto[] {
	const q = filters.q.trim().toLowerCase();
	return agents.filter((agent) => {
		if (filters.outdatedOnly && !agent.outdated) {
			return false;
		}
		if (filters.egressMissing && agent.agent?.egress !== "missing") {
			return false;
		}
		if (!q) {
			return true;
		}
		return [
			agent.name,
			agent.slug,
			agent.serverId,
			agent.ownerEmail ?? "",
		].some((value) => value.toLowerCase().includes(q));
	});
}

export interface RedeployForm {
	batchIntervalSeconds: string;
	batchSize: string;
	canaryPercent: string;
	maxFailurePercent: string;
	outdatedOnly: boolean;
}

export const DEFAULT_REDEPLOY_FORM: RedeployForm = {
	batchIntervalSeconds: "300",
	batchSize: "10",
	canaryPercent: "5",
	maxFailurePercent: "20",
	outdatedOnly: true,
};

function inRange(value: string, min: number, max: number): number | null {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= min && parsed <= max
		? parsed
		: null;
}

/** Validate the redeploy dialog into `FleetRedeployInput` (dry run or real). */
export function buildRedeployInput(
	form: RedeployForm,
	dryRun: boolean
): { ok: true; input: FleetRedeployInput } | { ok: false; message: string } {
	const batchSize = inRange(form.batchSize, 1, MAX_FLEET_BATCH_SIZE);
	if (batchSize === null || !Number.isInteger(batchSize)) {
		return {
			message: `Batch size must be a whole number from 1 to ${MAX_FLEET_BATCH_SIZE}`,
			ok: false,
		};
	}
	const canaryPercent = inRange(form.canaryPercent, 0, 50);
	if (canaryPercent === null) {
		return { message: "Canary must be between 0 and 50%", ok: false };
	}
	const batchIntervalSeconds = inRange(form.batchIntervalSeconds, 0, 86_400);
	if (
		batchIntervalSeconds === null ||
		!Number.isInteger(batchIntervalSeconds)
	) {
		return { message: "Interval must be 0 to 86400 seconds", ok: false };
	}
	const maxFailurePercent = inRange(form.maxFailurePercent, 0, 100);
	if (maxFailurePercent === null) {
		return {
			message: "Failure threshold must be between 0 and 100%",
			ok: false,
		};
	}
	return {
		input: {
			batchIntervalSeconds,
			batchSize,
			canaryPercent,
			dryRun,
			maxFailurePercent,
			selector: { outdatedOnly: form.outdatedOnly },
		},
		ok: true,
	};
}

export interface RolloutProgress {
	done: number;
	failed: number;
	percent: number;
	total: number;
}

export function rolloutProgress(rollout: FleetRolloutDto): RolloutProgress {
	let succeeded = 0;
	let failed = 0;
	for (const batch of rollout.batches) {
		succeeded += batch.succeeded;
		failed += batch.failed;
	}
	const done = succeeded + failed;
	return {
		done,
		failed,
		percent: rollout.total > 0 ? Math.round((done / rollout.total) * 100) : 0,
		total: rollout.total,
	};
}

export function rolloutActions(status: FleetRolloutDto["status"]): {
	cancel: boolean;
	halt: boolean;
	resume: boolean;
} {
	return {
		cancel: status === "running" || status === "halted",
		halt: status === "running",
		resume: status === "halted",
	};
}

export function haltedReasonText(
	reason: FleetRolloutDto["haltedReason"]
): string | null {
	switch (reason) {
		case "failure_threshold":
			return "Halted: too many failures in the last batch";
		case "manual":
			return "Halted by an operator";
		default:
			return null;
	}
}
