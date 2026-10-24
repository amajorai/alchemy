import {
	TURNSTILE_VERIFY_TIMEOUT_MS,
	TURNSTILE_VERIFY_URL,
	TurnstileVerifyResponseSchema,
} from "@alchemy/shared/turnstile";

import { ApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("turnstile");

export const turnstileFailed = (message = "Verification failed, try again") =>
	new ApiHttpError(400, "turnstile_failed", message);

/**
 * Cloudflare Turnstile (v4 F10/F12). Without a secret every check passes
 * (the widget is not rendered either: `CatalogFeatures.turnstileSiteKey`).
 */
export class TurnstileVerifier {
	private readonly secret: string | null;
	private readonly fetchImpl: typeof fetch;

	constructor(secret: string | null, fetchImpl: typeof fetch = fetch) {
		this.secret = secret;
		this.fetchImpl = fetchImpl;
	}

	get enabled(): boolean {
		return this.secret !== null;
	}

	/** Throw 400 `turnstile_failed` unless `token` is valid for `action`. */
	async assert(
		token: string | undefined,
		action: string,
		remoteIp: string
	): Promise<void> {
		if (!this.secret) {
			return;
		}
		if (!token) {
			throw turnstileFailed("Complete the verification first");
		}
		let body: unknown;
		try {
			const response = await this.fetchImpl(TURNSTILE_VERIFY_URL, {
				body: JSON.stringify({
					response: token,
					secret: this.secret,
					...(remoteIp ? { remoteip: remoteIp } : {}),
				}),
				headers: { "content-type": "application/json" },
				method: "POST",
				signal: AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS),
			});
			body = await response.json();
		} catch (error) {
			log.warn("turnstile verification unavailable", {
				error: errorMessage(error),
			});
			throw turnstileFailed("Verification is unavailable, try again shortly");
		}
		const parsed = TurnstileVerifyResponseSchema.safeParse(body);
		if (!(parsed.success && parsed.data.success)) {
			throw turnstileFailed();
		}
		if (parsed.data.action && parsed.data.action !== action) {
			throw turnstileFailed();
		}
	}
}
