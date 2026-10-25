import { RequestAccountDeletionInputSchema } from "@alchemy/shared/account-deletion";
import {
	AccountAuditQuerySchema,
	type AccountSessionsResponse,
	auditCsv,
	type RevokeOtherSessionsResponse,
} from "@alchemy/shared/account-security";
import type { AccountDto } from "@alchemy/shared/api";
import {
	CreateApiKeyInputSchema,
	UpdateApiKeyInputSchema,
	WsTicketInputSchema,
} from "@alchemy/shared/api-keys";
import { AcceptTermsInputSchema } from "@alchemy/shared/legal";
import { Hono } from "hono";

import { tooManyRequests, unauthorized } from "../lib/errors";
import { readJson, readQuery } from "../lib/validate";
import { loadScopedServerAccess } from "../services/access";
import {
	accountAuditForCsv,
	auditCsvFilename,
	listAccountAudit,
} from "../services/account-audit";
import {
	accountDeletionStatus,
	cancelAccountDeletion,
	requestAccountDeletion,
} from "../services/account-deletion";
import { buildAccountExport } from "../services/account-export";
import {
	accountSecurity,
	listAccountSessions,
	logAccountEvent,
	revokeAccountSession,
	revokeOtherAccountSessions,
} from "../services/account-security";
import { acceptTerms, userConsent } from "../services/account-state";
import { subdomainAvailability } from "../services/domains";
import { requireUser } from "../services/session";
import { issueWsTicket } from "../services/ws-tickets";
import type { AppDeps, AppEnv, SessionUser } from "../types";

const KEY_ID = /^[\w-]{1,64}$/;
const SET_COOKIE = "set-cookie";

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
		// v6 L8: two-factor state for the Security card.
		security: await accountSecurity(deps, user.id),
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
		await logAccountEvent(c.var.user.id, "account.deletion_requested");
		return c.json(status);
	});

	app.delete("/api/account/deletion", async (c) => {
		const status = await cancelAccountDeletion(c.var.user.id);
		await logAccountEvent(c.var.user.id, "account.deletion_canceled");
		return c.json(status);
	});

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
		await logAccountEvent(c.var.user.id, "account.api_key_created", {
			keyId: created.apiKey.id,
			name: created.apiKey.name,
		});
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
		await logAccountEvent(c.var.user.id, "account.api_key_revoked", { keyId });
		return c.json({ ok: true });
	});

	// ---- v6 L8: sessions (session only) ---------------------------------------

	/** The id of the session making the request (re-read, never cached). */
	const currentSessionId = async (headers: Headers): Promise<string> => {
		const session = await deps.auth.api
			.getSession({ headers, query: { disableCookieCache: true } })
			.catch(() => null);
		const id = session?.session?.id;
		if (!id) {
			throw unauthorized();
		}
		return String(id);
	};

	/** Better Auth's sign-out (clears the session and cache cookies); best effort. */
	const signOutResponse = async (
		headers: Headers
	): Promise<Response | null> => {
		const { signOut } = deps.auth.api as {
			signOut?: (input: {
				asResponse: true;
				headers: Headers;
			}) => Promise<Response>;
		};
		if (!signOut) {
			return null;
		}
		return await signOut({ asResponse: true, headers }).catch(() => null);
	};

	app.get("/api/account/sessions", async (c) => {
		const current = await currentSessionId(c.req.raw.headers);
		const body: AccountSessionsResponse = {
			sessions: await listAccountSessions(c.var.user.id, current),
		};
		c.header("Cache-Control", "no-store");
		return c.json(body);
	});

	app.post("/api/account/sessions/revoke-others", async (c) => {
		const current = await currentSessionId(c.req.raw.headers);
		const revoked = await revokeOtherAccountSessions(c.var.user.id, current);
		// v6: open sockets of the revoked sessions close at once.
		bus.publishSessionsRevoked(c.var.user.id);
		await logAccountEvent(c.var.user.id, "account.sessions_revoked", {
			count: revoked,
		});
		return c.json({ revoked } satisfies RevokeOtherSessionsResponse);
	});

	app.delete("/api/account/sessions/:sessionId", async (c) => {
		const current = await currentSessionId(c.req.raw.headers);
		const removed = await revokeAccountSession(
			c.var.user.id,
			c.req.param("sessionId"),
			current
		);
		bus.publishSessionsRevoked(c.var.user.id);
		await logAccountEvent(c.var.user.id, "account.session_revoked", {
			current: removed.current,
			device: removed.device,
			sessionId: removed.id,
		});
		if (removed.current) {
			// Revoking this session signs the caller out: clear the cookies too.
			const response = await signOutResponse(c.req.raw.headers);
			for (const cookie of response?.headers.getSetCookie() ?? []) {
				c.header(SET_COOKIE, cookie, { append: true });
			}
		}
		return c.json({ ok: true });
	});

	// ---- v6 L8: account audit log (session only) ------------------------------

	app.get("/api/account/audit", async (c) => {
		const query = readQuery(c, AccountAuditQuerySchema);
		const userId = c.var.user.id;
		c.header("Cache-Control", "no-store");
		if (query.format === "csv") {
			const entries = await accountAuditForCsv(userId, query);
			c.header(
				"Content-Disposition",
				`attachment; filename="${auditCsvFilename()}"`
			);
			c.header("Content-Type", "text/csv; charset=utf-8");
			return c.body(auditCsv(entries));
		}
		return c.json(await listAccountAudit(userId, query));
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
				sessionId: principal?.sessionId ?? null,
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
