import { JoinWaitlistInputSchema } from "@alchemy/shared/availability";
import {
	LEGAL_DOCUMENT_LIST,
	LEGAL_VERSION,
	type LegalIndexDto,
	showLegalTemplateBanner,
} from "@alchemy/shared/legal";
import { TURNSTILE_ACTIONS } from "@alchemy/shared/turnstile";
import { Hono } from "hono";

import { clientIp, rateLimitKey } from "../lib/client-ip";
import { tooManyRequests } from "../lib/errors";
import { readJson } from "../lib/validate";
import { joinWaitlist, validateWaitlistInput } from "../services/waitlist";
import type { AppDeps } from "../types";

/**
 * v5 public routes: live plan stock (B3), the waitlist (B3/M5) and the
 * legal index (B6).
 */
export function createPlatformRoutes(
	deps: Pick<AppDeps, "availability" | "config" | "limits" | "turnstile">
) {
	const app = new Hono();

	app.get("/api/plans/availability", async (c) => {
		c.header("Cache-Control", "public, max-age=60");
		return c.json(await deps.availability.availability());
	});

	app.post("/api/waitlist", async (c) => {
		const ip = clientIp(c);
		const wait = deps.limits.waitlist.take(rateLimitKey(ip));
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const input = await readJson(c, JoinWaitlistInputSchema);
		await deps.turnstile.assert(
			input.turnstileToken,
			TURNSTILE_ACTIONS.joinWaitlist,
			ip
		);
		validateWaitlistInput(input);
		await joinWaitlist(input);
		// Always the same answer: never reveals whether the email was listed.
		return c.json({ ok: true as const });
	});

	app.get("/api/legal", (c) => {
		const body: LegalIndexDto = {
			documents: LEGAL_DOCUMENT_LIST.map((doc) => ({ ...doc })),
			templateBanner: showLegalTemplateBanner({
				config: deps.config.legal,
				production: deps.config.nodeEnv === "production",
			}),
			version: LEGAL_VERSION,
		};
		c.header("Cache-Control", "public, max-age=300");
		return c.json(body);
	});

	return app;
}
