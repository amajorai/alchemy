import type { CatalogFeatures, GameServerDto } from "@alchemy/shared/api";

import { docsHref } from "@/lib/site";

/** Support channels and diagnostics (v5 H8). */

export interface SupportChannels {
	discordUrl: string | null;
	email: string | null;
	statusPageUrl: string | null;
	troubleshootingUrl: string | null;
}

/** Channels from the catalog features (absent on older APIs = none). */
export function supportChannels(
	features: Pick<
		CatalogFeatures,
		"statusPageUrl" | "supportDiscordUrl" | "supportEmail"
	>
): SupportChannels {
	return {
		discordUrl: features.supportDiscordUrl ?? null,
		email: features.supportEmail?.trim() || null,
		statusPageUrl: features.statusPageUrl ?? null,
		troubleshootingUrl: docsHref("/docs/troubleshooting"),
	};
}

/** Whether any way to reach a human is configured. */
export function hasContactChannel(channels: SupportChannels): boolean {
	return Boolean(channels.email || channels.discordUrl);
}

/**
 * A plain-text block for support requests ("Get help"): identifiers and
 * state only, never variables or secrets.
 */
export function diagnosticsBlock(
	server: Pick<
		GameServerDto,
		| "agentConnected"
		| "agentOutdated"
		| "gameId"
		| "id"
		| "lastSeenAt"
		| "location"
		| "planId"
		| "powerState"
		| "slug"
		| "status"
		| "statusMessage"
		| "staticIp"
	>,
	context: { now?: Date; userAgent?: string } = {}
): string {
	const lines = [
		"Alchemy Game Cloud diagnostics",
		`Server: ${server.id} (gs-${server.slug})`,
		`Game: ${server.gameId} · Plan: ${server.planId} · Region: ${server.location}`,
		`Status: ${server.status}${server.powerState ? ` · Game: ${server.powerState}` : ""}`,
		`Agent: ${server.agentConnected ? "connected" : "offline"}${server.agentOutdated ? " (outdated)" : ""}`,
		`Static IP: ${server.staticIp === false ? "no" : "yes"}`,
		`Last seen: ${server.lastSeenAt ?? "never"}`,
	];
	if (server.statusMessage) {
		lines.push(`Message: ${server.statusMessage}`);
	}
	if (context.userAgent) {
		lines.push(`Browser: ${context.userAgent}`);
	}
	lines.push(`Time: ${(context.now ?? new Date()).toISOString()}`);
	return lines.join("\n");
}

/** `mailto:` link with the diagnostics in the body. */
export function supportMailto(
	email: string,
	subject: string,
	body: string
): string {
	return `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
