import { browser } from "wxt/browser";

/** User-configurable endpoints, persisted in `browser.storage.local`. */
export interface ExtensionSettings {
	/** Base URL of the API server (Hono), e.g. https://api.example.com */
	apiUrl: string;
	/** Base URL of the web dashboard, e.g. https://app.example.com */
	webUrl: string;
}

const TRAILING_SLASHES = /\/+$/;

export const DEFAULT_SETTINGS: ExtensionSettings = {
	apiUrl: import.meta.env.WXT_API_URL || "http://localhost:3000",
	webUrl: import.meta.env.WXT_WEB_URL || "http://localhost:3001",
};

const STORAGE_KEY = "settings";

/** Normalise a user-entered base URL; returns null when it is not http(s). */
export function normalizeBaseUrl(input: string): string | null {
	const trimmed = input.trim();
	if (!trimmed) {
		return null;
	}
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			return null;
		}
		return `${url.origin}${url.pathname}`.replace(TRAILING_SLASHES, "");
	} catch {
		return null;
	}
}

export async function getSettings(): Promise<ExtensionSettings> {
	const stored = await browser.storage.local.get(STORAGE_KEY);
	const value = stored[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
	return {
		apiUrl:
			normalizeBaseUrl(value?.apiUrl ?? "") ??
			normalizeBaseUrl(DEFAULT_SETTINGS.apiUrl) ??
			DEFAULT_SETTINGS.apiUrl,
		webUrl:
			normalizeBaseUrl(value?.webUrl ?? "") ??
			normalizeBaseUrl(DEFAULT_SETTINGS.webUrl) ??
			DEFAULT_SETTINGS.webUrl,
	};
}

export async function saveSettings(settings: ExtensionSettings): Promise<void> {
	await browser.storage.local.set({ [STORAGE_KEY]: settings });
}

export function onSettingsChanged(callback: () => void): () => void {
	const listener = (
		changes: Record<string, unknown>,
		areaName: string
	): void => {
		if (areaName === "local" && STORAGE_KEY in changes) {
			callback();
		}
	};
	browser.storage.onChanged.addListener(listener);
	return () => browser.storage.onChanged.removeListener(listener);
}

/**
 * The extension never signs in by itself: it reuses the web app's Better
 * Auth session cookie, so password reset and two-factor authentication
 * (v6 U6/L8) happen on the web sign-in page this opens.
 */
export function signInUrl(webUrl: string): string {
	return `${webUrl.replace(TRAILING_SLASHES, "")}/login`;
}

/** Match pattern for an origin, as used by host permissions. */
export function originPattern(baseUrl: string): string {
	return `${new URL(baseUrl).origin}/*`;
}
