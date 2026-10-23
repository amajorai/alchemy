import type { GameServerDto, ServerStatus } from "@alchemy/shared/api";
import type { PowerState } from "@alchemy/shared/protocol";

export type StatusTone = "success" | "warning" | "danger" | "info" | "muted";

export interface StatusView {
	label: string;
	/** Whether the state is transient (shows a pulsing dot). */
	pulse: boolean;
	tone: StatusTone;
}

const STATUS_VIEWS: Record<ServerStatus, StatusView> = {
	active: { label: "Online", pulse: false, tone: "success" },
	deleted: { label: "Deleted", pulse: false, tone: "muted" },
	deleting: { label: "Deleting", pulse: true, tone: "danger" },
	error: { label: "Error", pulse: false, tone: "danger" },
	hibernated: { label: "Hibernated", pulse: false, tone: "info" },
	hibernating: { label: "Hibernating", pulse: true, tone: "info" },
	installing: { label: "Installing", pulse: true, tone: "warning" },
	pending_payment: { label: "Awaiting payment", pulse: false, tone: "muted" },
	provisioning: { label: "Provisioning", pulse: true, tone: "warning" },
	queued: { label: "Queued", pulse: true, tone: "warning" },
	suspended: { label: "Suspended", pulse: false, tone: "danger" },
	unreachable: { label: "Unreachable", pulse: true, tone: "danger" },
	waking: { label: "Waking", pulse: true, tone: "warning" },
};

const POWER_VIEWS: Record<PowerState, StatusView> = {
	crashed: { label: "Crashed", pulse: false, tone: "danger" },
	installing: { label: "Installing", pulse: true, tone: "warning" },
	running: { label: "Running", pulse: false, tone: "success" },
	starting: { label: "Starting", pulse: true, tone: "warning" },
	stopped: { label: "Stopped", pulse: false, tone: "muted" },
	stopping: { label: "Stopping", pulse: true, tone: "warning" },
};

/** Combined human status: infra status, refined by the game power state when the VM is up. */
export function getStatusView(
	status: ServerStatus,
	powerState: PowerState | null
): StatusView {
	if (status === "active" && powerState) {
		return POWER_VIEWS[powerState];
	}
	return STATUS_VIEWS[status];
}

/** Statuses where infra work is in flight; UIs should poll faster and disable actions. */
export const TRANSITIONAL_STATUSES: ReadonlySet<ServerStatus> = new Set([
	"queued",
	"provisioning",
	"installing",
	"hibernating",
	"waking",
	"deleting",
]);

export function isTransitional(server: Pick<GameServerDto, "status">) {
	return TRANSITIONAL_STATUSES.has(server.status);
}

/** Ordered provisioning milestones used by progress views. */
export const PROVISION_STEPS: { status: ServerStatus; label: string }[] = [
	{ label: "Payment confirmed", status: "queued" },
	{ label: "Creating Hetzner VM, volume and firewall", status: "provisioning" },
	{ label: "Installing game files", status: "installing" },
	{ label: "Server online", status: "active" },
];

/** Index of the current provisioning step (0..PROVISION_STEPS.length), -1 while unpaid. */
export function provisionStepIndex(status: ServerStatus): number {
	switch (status) {
		case "pending_payment":
			return -1;
		case "queued":
			return 0;
		case "provisioning":
			return 1;
		case "installing":
			return 2;
		default:
			return PROVISION_STEPS.length;
	}
}
