import type { GameServerDto } from "@alchemy/shared/api";
import {
	type CustomDomainStatus,
	isReservedSubdomain,
	isValidSubdomainSyntax,
	SUBDOMAIN_MAX_CHARS,
	SUBDOMAIN_MIN_CHARS,
	type SubdomainAvailability,
} from "@alchemy/shared/domains";
import type { GameDefinition, GameId } from "@alchemy/shared/games";
import {
	EXTRA_PORT_PRESET_IDS,
	EXTRA_PORT_PRESETS,
	type ExtraPort,
	type ExtraPortInput,
	type ExtraPortPreset,
	type ExtraPortProtocol,
	validateExtraPorts,
} from "@alchemy/shared/ports";
import { PUBLIC_STATUS_WEB_PATH } from "@alchemy/shared/public-status";

/**
 * Settings helpers for the network cards (v4 F5 subdomains and custom
 * domains, F13 extra ports, F12 public status links).
 */

// ---------------------------------------------------------------------------
// Subdomain
// ---------------------------------------------------------------------------

const SUBDOMAIN_UNSAFE_CHARS = /[^a-z0-9-]/g;
const ALT_UNSAFE_CHARS = /[[\]"<>]/g;

/** Lowercase and drop characters a label can never contain. */
export function normalizeSubdomainInput(value: string): string {
	return value
		.toLowerCase()
		.replace(SUBDOMAIN_UNSAFE_CHARS, "")
		.slice(0, SUBDOMAIN_MAX_CHARS);
}

/** Confirmation text for removing the subdomain (it is also the /s/ label). */
export function subdomainReleaseNotice(
	label: string,
	publicStatusEnabled: boolean
): string {
	const base =
		"Players using this address can no longer connect through it, and someone else can claim the name.";
	if (!publicStatusEnabled) {
		return base;
	}
	return `${base} Your public status page (/s/${label}) and any embedded badges will stop working, and the status page will be turned off.`;
}

/** Message for a label checked locally (before asking the API); null when it looks fine. */
export function localSubdomainError(label: string): string | null {
	if (label.length < SUBDOMAIN_MIN_CHARS) {
		return `Use at least ${SUBDOMAIN_MIN_CHARS} characters`;
	}
	if (!isValidSubdomainSyntax(label)) {
		return "Use lowercase letters, digits and single hyphens (not at the ends)";
	}
	if (isReservedSubdomain(label)) {
		return "This name is reserved";
	}
	return null;
}

const UNAVAILABLE_MESSAGES: Record<
	NonNullable<SubdomainAvailability["reason"]>,
	string
> = {
	invalid: "Not a valid name",
	reserved: "This name is reserved",
	taken: "Already taken",
};

export type SubdomainCheck =
	| { state: "idle" }
	| { state: "unchanged" }
	| { state: "invalid"; message: string }
	| { state: "checking" }
	| { state: "available"; hostname: string | null }
	| { state: "unavailable"; message: string };

/** Combine the local check and the availability answer into one field state. */
export function subdomainCheck(
	label: string,
	current: string | null,
	availability: SubdomainAvailability | undefined,
	checking: boolean
): SubdomainCheck {
	if (!label) {
		return { state: "idle" };
	}
	if (label === current) {
		return { state: "unchanged" };
	}
	const local = localSubdomainError(label);
	if (local) {
		return { message: local, state: "invalid" };
	}
	if (checking || availability?.label !== label) {
		return { state: "checking" };
	}
	if (availability.available) {
		return { hostname: availability.hostname, state: "available" };
	}
	return {
		message: UNAVAILABLE_MESSAGES[availability.reason ?? "invalid"],
		state: "unavailable",
	};
}

export const DOMAIN_STATUS_LABELS: Record<CustomDomainStatus, string> = {
	failed: "Failed",
	misconfigured: "Not pointing here",
	pending: "Waiting for DNS",
	verified: "Verified",
};

// ---------------------------------------------------------------------------
// Extra ports
// ---------------------------------------------------------------------------

/** Presets offered for a game. */
export function presetsFor(gameId: GameId): ExtraPortPreset[] {
	return EXTRA_PORT_PRESET_IDS.filter((id) =>
		(EXTRA_PORT_PRESETS[id].games as readonly GameId[]).includes(gameId)
	);
}

/** Stored ports back to the PATCH input shape. */
export function portInputs(ports: readonly ExtraPort[]): ExtraPortInput[] {
	return ports.map((port) =>
		port.preset
			? { preset: port.preset }
			: { label: port.label, port: port.port, protocol: port.protocol }
	);
}

export function inputKey(input: ExtraPortInput): string {
	return "preset" in input
		? `preset:${input.preset}`
		: `${input.port}/${input.protocol}`;
}

export function hasPreset(
	inputs: readonly ExtraPortInput[],
	preset: ExtraPortPreset
): boolean {
	return inputs.some((input) => "preset" in input && input.preset === preset);
}

export function togglePreset(
	inputs: readonly ExtraPortInput[],
	preset: ExtraPortPreset,
	enabled: boolean
): ExtraPortInput[] {
	const rest = inputs.filter(
		(input) => !("preset" in input && input.preset === preset)
	);
	return enabled ? [...rest, { preset }] : rest;
}

export interface CustomPortDraft {
	label: string;
	port: string;
	protocol: ExtraPortProtocol;
}

/**
 * Add a custom port to the list and validate the result against the game
 * (range, reserved ports, clashes, the max of five).
 */
export function addCustomPort(
	game: Pick<GameDefinition, "id" | "ports">,
	inputs: readonly ExtraPortInput[],
	draft: CustomPortDraft
): { ok: true; inputs: ExtraPortInput[] } | { ok: false; message: string } {
	const label = draft.label.trim() || `Port ${draft.port}`;
	const port = Number(draft.port);
	if (!Number.isInteger(port)) {
		return { message: "Enter a port number", ok: false };
	}
	const next: ExtraPortInput[] = [
		...inputs,
		{ label, port, protocol: draft.protocol },
	];
	const result = validateExtraPorts(game, next);
	return result.ok
		? { inputs: next, ok: true }
		: { message: result.message, ok: false };
}

export function portsChanged(
	saved: readonly ExtraPort[],
	inputs: readonly ExtraPortInput[]
): boolean {
	const a = portInputs(saved).map(inputKey).sort().join(",");
	const b = inputs.map(inputKey).sort().join(",");
	return a !== b;
}

/** `19132/udp` style label for a resolved port. */
export function portLabel(port: Pick<ExtraPort, "port" | "protocol">): string {
	return `${port.port}/${port.protocol}`;
}

// ---------------------------------------------------------------------------
// Public status
// ---------------------------------------------------------------------------

/** Path of the public status page, or null without a vanity label. */
export function publicStatusPath(
	server: Pick<GameServerDto, "subdomain">
): string | null {
	return server.subdomain
		? `${PUBLIC_STATUS_WEB_PATH}/${encodeURIComponent(server.subdomain)}`
		: null;
}

/** Markdown + HTML snippets to embed the status badge. */
export function badgeEmbedCode(
	badgeUrl: string,
	pageUrl: string,
	name: string
): { html: string; markdown: string } {
	const alt = name.replace(ALT_UNSAFE_CHARS, "");
	return {
		html: `<a href="${pageUrl}"><img src="${badgeUrl}" alt="${alt} status"></a>`,
		markdown: `[![${alt} status](${badgeUrl})](${pageUrl})`,
	};
}
