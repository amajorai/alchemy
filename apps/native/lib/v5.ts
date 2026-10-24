import {
	type AccountDeletionStatusDto,
	AccountDeletionStatusDtoSchema,
	deletionConfirmationMatches,
} from "@alchemy/shared/account-deletion";
import {
	CLIENT_CAPABILITIES_HEADER,
	CLIENT_CAPABILITIES_QUERY,
	formatClientCapabilities,
	type GameServerDto,
	hasStaticIp,
} from "@alchemy/shared/api";
import {
	type ConsentStatusDto,
	ConsentStatusDtoSchema,
	LEGAL_DOCUMENTS,
	LEGAL_VERSION,
	type SignUpConsent,
} from "@alchemy/shared/legal";
import { LocationIdSchema, networkZoneOf } from "@alchemy/shared/plans";

/**
 * v5 helpers for the native app: client capabilities, the Static IP
 * address notice, the Minecraft EULA prompt (accepted in the web panel),
 * web deep links, legal consent and account deletion. Pure functions over
 * optional v5 DTO fields, so DTOs from older APIs (fields absent) render
 * exactly as before.
 */

const TRAILING_SLASHES = /\/+$/;
const LEADING_SLASHES = /^\/+/;
const DAY_MS = 86_400_000;

/** `X-Alchemy-Client-Capabilities: plans-v5` for every REST request. */
export function capabilityHeaders(): Record<string, string> {
	return { [CLIENT_CAPABILITIES_HEADER]: formatClientCapabilities() };
}

/** Append `?caps=plans-v5` (or `&caps=`) to a WebSocket URL. */
export function withCapabilitiesQuery(url: string): string {
	const separator = url.includes("?") ? "&" : "?";
	return `${url}${separator}${CLIENT_CAPABILITIES_QUERY}=${encodeURIComponent(
		formatClientCapabilities()
	)}`;
}

/**
 * Absolute `http(s)` URL of a web app path, or null without a usable web
 * URL (`EXPO_PUBLIC_WEB_URL` unset or malformed).
 */
export function webAppUrl(
	webUrl: string | undefined,
	path: string
): string | null {
	const base = webUrl?.trim().replace(TRAILING_SLASHES, "");
	if (!base) {
		return null;
	}
	try {
		const url = new URL(path.replace(LEADING_SLASHES, ""), `${base}/`);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.toString()
			: null;
	} catch {
		return null;
	}
}

/** The server's page in the web panel. */
export function serverPanelUrl(
	server: Pick<GameServerDto, "id">,
	webUrl: string | undefined
): string | null {
	return webAppUrl(webUrl, `/servers/${encodeURIComponent(server.id)}`);
}

/** Account settings on the web (export, deletion, consent). */
export function accountSettingsUrl(webUrl: string | undefined): string | null {
	return webAppUrl(webUrl, "/account");
}

/** Documents a user accepts at sign-up (B6), linked on the web app. */
export const LEGAL_LINKS: readonly { label: string; path: string }[] = [
	LEGAL_DOCUMENTS.terms,
	LEGAL_DOCUMENTS.privacy,
].map((doc) => ({ label: doc.title, path: doc.path }));

/**
 * Notice next to the connect address when the server has no Static IP
 * add-on (v5 B2: `staticIp: false`); null for pre-v5 DTOs and servers with
 * the add-on, whose address never changes.
 */
export function addressNotice(
	server: Pick<GameServerDto, "staticIp" | "trial">
): string | null {
	if (hasStaticIp(server)) {
		return null;
	}
	return server.trial
		? "The address may change when the server wakes. Free servers don't have a static IP; share the hostname."
		: "The address may change when the server wakes. Share the hostname, or add a static IP in the web panel.";
}

/** One line about the address while hibernated (power section). */
export function hibernatedAddressLine(
	server: Pick<GameServerDto, "staticIp">
): string {
	return hasStaticIp(server)
		? "Hibernated servers keep their files and address."
		: "Hibernated servers keep their files; the IP address may change on wake.";
}

export interface EulaNoticeView {
	/** The EULA itself. */
	eulaUrl: string;
	message: string;
	title: string;
}

const DEFAULT_EULA_URL = "https://aka.ms/MinecraftEULA";

/**
 * Prompt for a Minecraft server whose EULA has not been accepted (v5 B7:
 * `eula.required`). Accepting happens in the web panel, so the app only
 * explains and links there. Validated by hand: `eula` may be anything an
 * older or newer API sends.
 */
export function eulaNotice(
	server: Pick<GameServerDto, "eula">
): EulaNoticeView | null {
	const eula: unknown = server.eula;
	if (typeof eula !== "object" || eula === null) {
		return null;
	}
	const { required, url } = eula as { required?: unknown; url?: unknown };
	if (required !== true) {
		return null;
	}
	return {
		eulaUrl:
			typeof url === "string" && url.startsWith("https://")
				? url
				: DEFAULT_EULA_URL,
		message:
			"The server's owner must accept the Minecraft EULA before it can start, restart or redeploy. Open the server in the web panel to accept it.",
		title: "Minecraft EULA not accepted",
	};
}

/** `AccountDto.consent` when present and well-formed (v5 B6), else null. */
export function parseConsent(account: unknown): ConsentStatusDto | null {
	if (typeof account !== "object" || account === null) {
		return null;
	}
	const parsed = ConsentStatusDtoSchema.safeParse(
		(account as { consent?: unknown }).consent
	);
	return parsed.success ? parsed.data : null;
}

/** Whether the user must accept a new version of the terms. */
export function consentRequired(consent: ConsentStatusDto | null): boolean {
	return consent?.required === true;
}

/** `AccountDeletionStatusDto` from an API body, or null when unknown. */
export function parseDeletionStatus(
	body: unknown
): AccountDeletionStatusDto | null {
	const parsed = AccountDeletionStatusDtoSchema.safeParse(body);
	return parsed.success ? parsed.data : null;
}

/** Whether the typed confirmation matches the signed-in email. */
export function canConfirmDeletion(
	typedEmail: string,
	accountEmail: string | null | undefined
): boolean {
	return (
		typeof accountEmail === "string" &&
		accountEmail.length > 0 &&
		deletionConfirmationMatches(typedEmail, accountEmail)
	);
}

/** "Your account is deleted in 13 days." for a scheduled deletion. */
export function deletionScheduledMessage(
	status: AccountDeletionStatusDto,
	now: number = Date.now()
): string | null {
	if (status.state !== "scheduled") {
		return null;
	}
	const at = status.purgeAt ? Date.parse(status.purgeAt) : Number.NaN;
	const teardown =
		status.pendingServerTeardowns > 0
			? ` ${status.pendingServerTeardowns} server${status.pendingServerTeardowns === 1 ? " is" : "s are"} still being removed.`
			: "";
	if (!Number.isFinite(at)) {
		return `Your account is scheduled for deletion.${teardown}`;
	}
	const days = Math.max(0, Math.ceil((at - now) / DAY_MS));
	const when = days === 0 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`;
	return `Your account and its data are deleted ${when}. You can cancel until then.${teardown}`;
}

/** File name for the data export share sheet. */
export function exportFileName(userId: string, now: Date = new Date()): string {
	const day = now.toISOString().slice(0, 10);
	return `alchemy-account-${userId}-${day}.json`;
}

/** Consent fields sent with Better Auth's `signUp.email` body (v5 B6). */
export function signUpConsent(): SignUpConsent {
	return { acceptTerms: true, termsVersion: LEGAL_VERSION };
}

/** `POST /api/account/consent` body accepting the version the API reported. */
export function acceptTermsBody(consent: ConsentStatusDto | null): {
	version: string;
} {
	return { version: consent?.currentVersion ?? LEGAL_VERSION };
}

function zoneOf(location: string): string | null {
	const parsed = LocationIdSchema.safeParse(location);
	return parsed.success ? networkZoneOf(parsed.data) : null;
}

/**
 * Whether a waker serves `location`: one is listed for it, or (v5 H5: one
 * waker per network zone) for another location of the same zone. An
 * unknown list serves nothing.
 */
export function wakerServes(
	location: string,
	wakerLocations: readonly string[] | undefined
): boolean {
	if (!wakerLocations) {
		return false;
	}
	if (wakerLocations.includes(location)) {
		return true;
	}
	const zone = zoneOf(location);
	return (
		zone !== null &&
		wakerLocations.some((candidate) => zoneOf(candidate) === zone)
	);
}
