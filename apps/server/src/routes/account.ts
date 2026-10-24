import type { AccountDto } from "@alchemy/shared/api";
import {
	CreateApiKeyInputSchema,
	UpdateApiKeyInputSchema,
	WsTicketInputSchema,
} from "@alchemy/shared/api-keys";
import { Hono } from "hono";

import { RequestAccountDeletionInputSchema } from "@alchemy/shared/account-deletion";
import { AcceptTermsInputSchema } from "@alchemy/shared/legal";

import { tooManyRequests } from "../lib/errors";
import { readJson } from "../lib/validate";
import { loadScopedServerAccess } from "../services/access";
import {
	accountDeletionStatus,
	cancelAccountDeletion,
	requestAccountDeletion,
} from "../services/account-deletion";
import { buildAccountExport } from "../services/account-export";
import { acceptTerms, userConsent } from "../services/account-state";
import { subdomainAvailability } from "../services/domains";
import { requireUser } from "../services/session";
import { issueWsTicket } from "../services/ws-tickets";
import type { AppDeps, AppEnv, SessionUser } from "../types";

const KEY_ID = /^[\w-]{1,64}$/;

/** Whether a user is a platform operator (ADMIN_EMAILS, verified email only). */
export function isOperator(
	config: Pick<AppDeps["config"], "adminEmails">,
	user: Pick<SessionUser, "email" | "emailVerified">
): boolean {
	return (
		Boolean(user.emailVerified) &&
		config.adminEmails.has((user.email ?? "").trim().toLowerCase())
	);
}

/**
 * v4 account routes: `/api/account` (+ trial, API keys, SFTP credential),
 * `/api/ws-ticket` and `/api/subdomains/:label/available`. API keys and
 * the SFTP credential need a session (`requireUser` refuses keys there).
 */
export function createAccountRoutes(deps: AppDeps) {
	const { apiKeys, bus, config, sftp, trial } = deps;
	const app = new Hono<AppEnv>();
	app.use("/api/account", requireUser(deps));
	app.use("/api/account/*", requireUser(deps));
	app.use("/api/ws-ticket", requireUser(deps));
	app.use("/api/subdomains/*", requireUser(deps));

	const accountDto = async (user: SessionUser): Promise<AccountDto> => ({
		consent: await userConsent(user.id),
		deletion: await accountDeletionStatus(user.id),
		isAdmin: isOperator(config, user),
		trial: await trial.status(user),
		user: {
			email: user.email,
			emailVerified: Boolean(user.emailVerified),
			id: user.id,
			name: user.name,
		},
	});

	app.get("/api/account", async (c) => c.json(await accountDto(c.var.user)));

	// ---- v5 B6: legal consent (session only) ----------------------------------

	app.post("/api/account/consent", async (c) => {
		const { version } = await readJson(c, AcceptTermsInputSchema);
		await acceptTerms(c.var.user.id, version);
		return c.json(await accountDto(c.var.user));
	});

	// ---- v5 H7: data export and account deletion (session only) --------------

	app.get("/api/account/export", async (c) => {
		const { user } = c.var;
		const body = await buildAccountExport(deps, user);
		c.header(
			"Content-Disposition",
			`attachment; filename="alchemy-account-${user.id}.json"`
		);
		c.header("Cache-Control", "no-store");
		return c.json(body);
	});

	app.get("/api/account/deletion", async (c) =>
		c.json(await accountDeletionStatus(c.var.user.id))
	);

	app.post("/api/account/deletion", async (c) => {
		const input = await readJson(c, RequestAccountDeletionInputSchema);
		const session = await deps.auth.api
			.getSession({ headers: c.req.raw.headers })
			.catch(() => null);
		const status = await requestAccountDeletion(deps, c.var.user, input, {
			keepSessionId: session?.session?.id ?? null,
		});
		return c.json(status);
	});

	app.delete("/api/account/deletion", async (c) =>
		c.json(await cancelAccountDeletion(c.var.user.id))
	);

	app.get("/api/account/trial", async (c) =>
		c.json(await trial.status(c.var.user))
	);

	// ---- API keys (session only) --------------------------------------------

	app.get("/api/account/api-keys", async (c) =>
		c.json({ keys: await apiKeys.list(c.var.user.id) })
	);

	app.post("/api/account/api-keys", async (c) => {
		const input = await readJson(c, CreateApiKeyInputSchema);
		const created = await apiKeys.create(c.var.user.id, input);
		return c.json(created, 201);
	});

	app.patch("/api/account/api-keys/:keyId", async (c) => {
		const keyId = c.req.param("keyId");
		const input = await readJson(c, UpdateApiKeyInputSchema);
		const updated = await apiKeys.update(
			c.var.user.id,
			KEY_ID.test(keyId) ? keyId : "",
			input
		);
		// Open sockets of the key re-check it (disabled / narrower scope).
		bus.publishKeyChange(updated.id);
		return c.json(updated);
	});

	app.delete("/api/account/api-keys/:keyId", async (c) => {
		const keyId = c.req.param("keyId");
		await apiKeys.remove(c.var.user.id, KEY_ID.test(keyId) ? keyId : "");
		bus.publishKeyChange(keyId);
		return c.json({ ok: true });
	});

	// ---- SFTP credential (session only) -------------------------------------

	app.get("/api/account/sftp", async (c) =>
		c.json(await sftp.credential(c.var.user.id))
	);

	app.post("/api/account/sftp", async (c) => {
		const wait = deps.limits.files.take(`sftp:${c.var.user.id}`, 10);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		return c.json(await sftp.rotate(c.var.user.id), 201);
	});

	app.delete("/api/account/sftp", async (c) => {
		await sftp.remove(c.var.user.id);
		return c.json({ ok: true });
	});

	// ---- WebSocket tickets --------------------------------------------------

	app.post("/api/ws-ticket", async (c) => {
		const { serverId } = await readJson(c, WsTicketInputSchema);
		const { principal } = c.var;
		await loadScopedServerAccess(serverId, c.var.user.id, principal?.scope);
		return c.json(
			await issueWsTicket({
				keyId: principal?.keyId ?? null,
				scope: principal?.scope ?? null,
				serverId,
				userId: c.var.user.id,
			}),
			201
		);
	});

	// ---- Subdomains (F5) ----------------------------------------------------

	app.get("/api/subdomains/:label/available", async (c) => {
		const wait = deps.limits.subdomains.take(c.var.user.id);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		return c.json(
			await subdomainAvailability(c.req.param("label"), config.dnsZone)
		);
	});

	return app;
}
