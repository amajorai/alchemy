/**
 * The assignments this waker currently answers for, keyed by Floating IP,
 * plus the per-IP wake debounce.
 */
import type {
	WakeDisabledReason,
	WakerAssignment,
} from "@alchemy/shared/waker";
import { WAKER_WAKE_DEBOUNCE_MS } from "@alchemy/shared/waker";

export interface AssignmentChange {
	added: WakerAssignment[];
	/** Same IP, different content (name, ports, state, …). */
	changed: WakerAssignment[];
	removed: WakerAssignment[];
}

export type AssignmentListener = (
	change: AssignmentChange,
	registry: AssignmentRegistry
) => void;

const sameAssignment = (a: WakerAssignment, b: WakerAssignment): boolean =>
	JSON.stringify(a) === JSON.stringify(b);

export class AssignmentRegistry {
	private readonly byAddress = new Map<string, WakerAssignment>();
	private readonly lastWake = new Map<string, number>();
	private readonly blockedUntil = new Map<string, number>();
	private readonly listeners = new Set<AssignmentListener>();
	private readonly debounceMs: number;

	constructor(options: { debounceMs?: number } = {}) {
		this.debounceMs = options.debounceMs ?? WAKER_WAKE_DEBOUNCE_MS;
	}

	get size(): number {
		return this.byAddress.size;
	}

	byIp(ip: string): WakerAssignment | undefined {
		return this.byAddress.get(ip);
	}

	ips(): string[] {
		return [...this.byAddress.keys()].sort();
	}

	list(): WakerAssignment[] {
		return [...this.byAddress.values()];
	}

	onChange(listener: AssignmentListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * Replace the whole set (one poll result). Duplicate IPs keep the first
	 * entry. Listeners only run when something actually changed.
	 */
	replace(assignments: readonly WakerAssignment[]): AssignmentChange {
		const next = new Map<string, WakerAssignment>();
		for (const assignment of assignments) {
			if (!next.has(assignment.ip)) {
				next.set(assignment.ip, assignment);
			}
		}
		const change: AssignmentChange = { added: [], changed: [], removed: [] };
		for (const [ip, previous] of this.byAddress) {
			if (!next.has(ip)) {
				change.removed.push(previous);
				this.lastWake.delete(ip);
				this.blockedUntil.delete(ip);
			}
		}
		for (const [ip, assignment] of next) {
			const previous = this.byAddress.get(ip);
			if (!previous) {
				change.added.push(assignment);
			} else if (!sameAssignment(previous, assignment)) {
				change.changed.push(assignment);
				if (assignment.serverId !== previous.serverId) {
					this.lastWake.delete(ip);
					this.blockedUntil.delete(ip);
				}
			}
		}
		this.byAddress.clear();
		for (const [ip, assignment] of next) {
			this.byAddress.set(ip, assignment);
		}
		if (
			change.added.length + change.changed.length + change.removed.length >
			0
		) {
			for (const listener of this.listeners) {
				listener(change, this);
			}
		}
		return change;
	}

	/** Locally mark an IP as waking (until the next poll says otherwise). */
	markWaking(ip: string): void {
		const assignment = this.byAddress.get(ip);
		if (assignment && assignment.state === "hibernated") {
			this.byAddress.set(ip, { ...assignment, state: "waking" });
		}
	}

	/**
	 * Locally mark an IP as `disabled` (the control plane rejected a wake
	 * with a reason, e.g. trial hours used up) until the next poll says
	 * otherwise, so the next players see why instead of "waking up".
	 */
	markDisabled(ip: string, reason: WakeDisabledReason): void {
		const assignment = this.byAddress.get(ip);
		if (assignment && assignment.state !== "disabled") {
			this.byAddress.set(ip, {
				...assignment,
				disabledReason: reason,
				state: "disabled",
			});
		}
	}

	/** Refuse wakes for `ip` until `until` (e.g. the control plane said rate_limited). */
	blockWakes(ip: string, until: number): void {
		this.blockedUntil.set(ip, until);
	}

	/**
	 * Whether a join on `ip` may POST a wake now. Records the attempt when it
	 * may, so concurrent joins within the debounce window POST only once.
	 */
	claimWake(ip: string, now = Date.now()): boolean {
		if (this.byAddress.get(ip)?.state !== "hibernated") {
			return false;
		}
		const blocked = this.blockedUntil.get(ip);
		if (blocked !== undefined && blocked > now) {
			return false;
		}
		const last = this.lastWake.get(ip);
		if (last !== undefined && now - last < this.debounceMs) {
			return false;
		}
		this.lastWake.set(ip, now);
		return true;
	}

	/** Forget a claimed wake (the POST failed before reaching the control plane). */
	releaseWake(ip: string): void {
		this.lastWake.delete(ip);
	}
}
