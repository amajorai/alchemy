import type { NotificationChannelDto } from "@alchemy/shared/api";
import {
	DELIVERABLE_NOTIFICATION_KINDS,
	type DeliverableNotificationKind,
	isValidNotificationTarget,
	NOTIFICATION_EVENTS,
	NOTIFICATION_MAX_FAILURES,
	NOTIFICATION_TARGET_MAX_CHARS,
	type NotificationChannelInput,
	type NotificationEvent,
	type NotificationKind,
	type UpdateNotificationChannelInput,
} from "@alchemy/shared/notifications";

export const KIND_INFO: Record<
	NotificationKind,
	{ hint: string; label: string; placeholder: string; targetLabel: string }
> = {
	discord: {
		hint: "In Discord: Server Settings → Integrations → Webhooks → New Webhook → Copy Webhook URL.",
		label: "Discord",
		placeholder: "https://discord.com/api/webhooks/…",
		targetLabel: "Webhook URL",
	},
	email: {
		hint: "Notifications are sent to this address.",
		label: "Email",
		placeholder: "ops@example.com",
		targetLabel: "Email address",
	},
	slack: {
		hint: "In Slack: Apps → Incoming Webhooks → Add New Webhook to Workspace → pick a channel → Copy Webhook URL.",
		label: "Slack",
		placeholder: "https://hooks.slack.com/services/…",
		targetLabel: "Webhook URL",
	},
	webhook: {
		hint: "We POST a JSON body signed with the X-Alchemy-Signature header (HMAC-SHA256).",
		label: "Webhook",
		placeholder: "https://example.com/hooks/alchemy",
		targetLabel: "HTTPS endpoint",
	},
};

export interface ChannelDraft {
	enabled: boolean;
	events: NotificationEvent[];
	/** New channels use a deliverable kind; a stored channel keeps its kind. */
	kind: NotificationKind;
	name: string;
	/** Edit mode: empty keeps the stored target. */
	target: string;
}

export type ChannelDraftErrors = Partial<
	Record<"events" | "name" | "target", string>
>;

export function newChannelDraft(): ChannelDraft {
	return {
		enabled: true,
		events: [...NOTIFICATION_EVENTS],
		kind: "discord",
		name: "",
		target: "",
	};
}

export function draftFromChannel(
	channel: NotificationChannelDto
): ChannelDraft {
	return {
		enabled: channel.enabled,
		events: [...channel.events],
		kind: channel.kind,
		name: channel.name ?? "",
		target: "",
	};
}

const NAME_MAX = 64;

/** Client-side checks mirroring `NotificationChannelInputSchema`. */
export function validateChannelDraft(
	draft: ChannelDraft,
	mode: "create" | "edit"
): ChannelDraftErrors {
	const errors: ChannelDraftErrors = {};
	const target = draft.target.trim();
	if (mode === "create" || target) {
		if (!target) {
			errors.target = `Enter the ${KIND_INFO[draft.kind].targetLabel.toLowerCase()}`;
		} else if (target.length > NOTIFICATION_TARGET_MAX_CHARS) {
			errors.target = "That is too long";
		} else if (!isValidNotificationTarget(draft.kind, target)) {
			errors.target = targetErrorFor(draft.kind);
		}
	}
	if (draft.events.length === 0) {
		errors.events = "Pick at least one event";
	}
	if (draft.name.trim().length > NAME_MAX) {
		errors.name = `Up to ${NAME_MAX} characters`;
	}
	return errors;
}

function targetErrorFor(kind: NotificationKind): string {
	switch (kind) {
		case "discord":
			return "Paste a Discord webhook URL (https://discord.com/api/webhooks/…)";
		case "slack":
			return "Paste a Slack incoming-webhook URL";
		case "email":
			return "Enter a valid email address";
		default:
			return "Enter an https:// URL";
	}
}

export function isDeliverableKind(
	kind: NotificationKind
): kind is DeliverableNotificationKind {
	return (DELIVERABLE_NOTIFICATION_KINDS as readonly string[]).includes(kind);
}

export function createInputFromDraft(
	draft: ChannelDraft
): NotificationChannelInput {
	const { kind } = draft;
	if (!isDeliverableKind(kind)) {
		// Every kind is deliverable since v6 (Slack); kept for future reserved kinds.
		throw new Error(`${String(kind)} channels can't be created yet`);
	}
	const name = draft.name.trim();
	return {
		enabled: draft.enabled,
		events: [...draft.events],
		kind,
		target: draft.target.trim(),
		...(name ? { name } : {}),
	};
}

/** Only the fields that changed; `name: null` clears the label. */
export function updateInputFromDraft(
	channel: NotificationChannelDto,
	draft: ChannelDraft
): UpdateNotificationChannelInput {
	const input: UpdateNotificationChannelInput = {};
	const name = draft.name.trim();
	if ((channel.name ?? "") !== name) {
		input.name = name || null;
	}
	const target = draft.target.trim();
	if (target) {
		input.target = target;
	}
	if (!sameEvents(channel.events, draft.events)) {
		input.events = [...draft.events];
	}
	if (channel.enabled !== draft.enabled) {
		input.enabled = draft.enabled;
	}
	return input;
}

function sameEvents(
	a: readonly NotificationEvent[],
	b: readonly NotificationEvent[]
): boolean {
	const set = new Set(a);
	return a.length === b.length && b.every((event) => set.has(event));
}

/** Add or remove `event`, keeping the catalog order. */
export function toggleEvent(
	events: readonly NotificationEvent[],
	event: NotificationEvent,
	on: boolean
): NotificationEvent[] {
	const next = new Set(events);
	if (on) {
		next.add(event);
	} else {
		next.delete(event);
	}
	return NOTIFICATION_EVENTS.filter((item) => next.has(item));
}

export interface ChannelStatus {
	label: string;
	tone: "ok" | "paused" | "failing" | "disabled";
}

export function channelStatus(channel: NotificationChannelDto): ChannelStatus {
	if (channel.disabledReason === "too_many_failures") {
		return {
			label: `Turned off after ${NOTIFICATION_MAX_FAILURES} failed deliveries`,
			tone: "disabled",
		};
	}
	if (channel.disabledReason === "creator_lost_permission") {
		return {
			label: "Turned off: the member who added it lost access",
			tone: "disabled",
		};
	}
	if (!channel.enabled) {
		return { label: "Paused", tone: "paused" };
	}
	if (channel.failCount > 0) {
		return {
			label: `${channel.failCount} failed ${channel.failCount === 1 ? "delivery" : "deliveries"} in a row`,
			tone: "failing",
		};
	}
	return { label: "Active", tone: "ok" };
}

/** "All events" or "3 events". */
export function eventsSummary(events: readonly NotificationEvent[]): string {
	if (events.length >= NOTIFICATION_EVENTS.length) {
		return "All events";
	}
	return `${events.length} event${events.length === 1 ? "" : "s"}`;
}
