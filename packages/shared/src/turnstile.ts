import { z } from "zod";

/**
 * Cloudflare Turnstile (v4 F10/F12), optional. With `TURNSTILE_SECRET_KEY`
 * on the API server and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` on the web app,
 * the deploy wizard (trial servers) and the public "Wake now" button
 * render the widget and send its token; the API verifies it with
 * {@link TURNSTILE_VERIFY_URL} (`POST`, form or JSON body
 * `{secret, response, remoteip, idempotency_key?}` -> {@link TurnstileVerifyResponseSchema}).
 * Without the secret the check is skipped and `CatalogFeatures.turnstileSiteKey`
 * is null, so clients do not render the widget.
 */

export const TURNSTILE_VERIFY_URL =
	"https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Script clients load to render the widget. */
export const TURNSTILE_SCRIPT_URL =
	"https://challenges.cloudflare.com/turnstile/v0/api.js";
/** Tokens are at most 2048 characters and valid for 300 s, once. */
export const TURNSTILE_TOKEN_MAX_CHARS = 2048;
export const TURNSTILE_VERIFY_TIMEOUT_MS = 5000;
/** Expected `action` values (set on the widget, checked in the response). */
export const TURNSTILE_ACTIONS = {
	createServer: "create_server",
	/** v5: `POST /api/waitlist`. */
	joinWaitlist: "join_waitlist",
	publicWake: "public_wake",
} as const;

export const TurnstileTokenSchema = z
	.string()
	.min(1)
	.max(TURNSTILE_TOKEN_MAX_CHARS);

export const TurnstileVerifyResponseSchema = z.object({
	action: z.string().optional(),
	"error-codes": z.array(z.string()).default([]),
	hostname: z.string().optional(),
	success: z.boolean(),
});
export type TurnstileVerifyResponse = z.infer<
	typeof TurnstileVerifyResponseSchema
>;
