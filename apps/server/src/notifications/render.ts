import {
	NOTIFICATION_EVENT_INFO,
	NOTIFICATION_SEVERITY_COLORS,
	type NotificationEvent,
	type NotificationPayload,
	type NotificationSeverity,
} from "@alchemy/shared/notifications";

import { type EmailMessage, escapeHtml } from "../lib/email";

/** What happened, before it is addressed to a channel. */
export interface NotificationEventInput {
	data: Record<string, unknown>;
	event: NotificationEvent;
	message: string;
	occurredAt: Date;
	server: { id: string; name: string };
	/** Overrides the event's default severity (e.g. `disk.low` at 98%). */
	severity?: NotificationSeverity;
	test?: boolean;
}

const BRAND = "Alchemy Game Cloud";
const DISCORD_DESCRIPTION_MAX = 4000;
const DISCORD_FIELD_MAX = 1024;

/** The webhook body (also the source for Discord and email). */
export function buildPayload(
	id: string,
	input: NotificationEventInput
): NotificationPayload {
	const info = NOTIFICATION_EVENT_INFO[input.event];
	return {
		data: input.data,
		event: input.event,
		id,
		message: input.message,
		occurredAt: input.occurredAt.toISOString(),
		server: input.server,
		severity: input.severity ?? info.severity,
		test: input.test === true,
		title: `${input.test ? "[Test] " : ""}${info.label}: ${input.server.name}`,
		version: 1,
	};
}

/** Panel link of a server. */
export function panelUrl(webUrl: string, serverId: string): string {
	return `${webUrl}/servers/${encodeURIComponent(serverId)}`;
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Discord execute-webhook body: one embed coloured by severity, no mentions. */
export function discordBody(
	payload: NotificationPayload,
	webUrl: string
): Record<string, unknown> {
	const info = NOTIFICATION_EVENT_INFO[payload.event];
	return {
		allowed_mentions: { parse: [] },
		embeds: [
			{
				color: NOTIFICATION_SEVERITY_COLORS[payload.severity],
				description: clip(payload.message, DISCORD_DESCRIPTION_MAX),
				fields: [
					{
						inline: true,
						name: "Server",
						value: clip(payload.server.name, DISCORD_FIELD_MAX),
					},
					{ inline: true, name: "Event", value: info.label },
				],
				footer: {
					text: payload.test ? `${BRAND} · test notification` : BRAND,
				},
				timestamp: payload.occurredAt,
				title: clip(payload.title, 256),
				url: panelUrl(webUrl, payload.server.id),
			},
		],
		username: BRAND,
	};
}

/** Email rendering of a notification. */
export function notificationEmail(
	to: string,
	payload: NotificationPayload,
	webUrl: string
): EmailMessage {
	const url = panelUrl(webUrl, payload.server.id);
	const text = `${payload.message}\n\nServer: ${payload.server.name}\nTime: ${payload.occurredAt}\n\nOpen the panel: ${url}\n\nYou receive this because a notification channel of this server sends email here.`;
	const html = `<p>${escapeHtml(payload.message)}</p><p>Server: <strong>${escapeHtml(payload.server.name)}</strong><br>Time: ${escapeHtml(payload.occurredAt)}</p><p><a href="${escapeHtml(url)}">Open the panel</a></p><p style="color:#666">You receive this because a notification channel of this server sends email here.</p>`;
	return { html, subject: payload.title, text, to };
}

/** Email to the owner when a channel was disabled after repeated failures. */
export function channelDisabledEmail(input: {
	channelLabel: string;
	lastError: string | null;
	serverId: string;
	serverName: string;
	to: string;
	webUrl: string;
}): EmailMessage {
	const url = `${panelUrl(input.webUrl, input.serverId)}/settings`;
	const reason = input.lastError
		? ` The last error was: ${input.lastError}`
		: "";
	const subject = `Notifications for "${input.serverName}" were disabled`;
	const text = `The notification channel ${input.channelLabel} of "${input.serverName}" failed repeatedly and was disabled.${reason}\n\nFix the destination and re-enable it: ${url}`;
	const html = `<p>The notification channel <strong>${escapeHtml(input.channelLabel)}</strong> of <strong>${escapeHtml(input.serverName)}</strong> failed repeatedly and was disabled.${escapeHtml(reason)}</p><p><a href="${escapeHtml(url)}">Fix the destination and re-enable it</a></p>`;
	return { html, subject, text, to: input.to };
}
