import {
	FORGOT_PASSWORD_PATH,
	PASSWORD_RESET_PATH,
} from "@alchemy/shared/account-security";
import type { LegalDocumentId } from "@alchemy/shared/legal";
import type { Route } from "next";

/**
 * Route builders. Dynamic routes are cast to `Route` so `typedRoutes` stays
 * happy even for paths with query strings or routes owned by other modules.
 */
export const routes = {
	/** Personal API keys (v4 F3). */
	accountApiKeys: "/account/api-keys" as Route,
	/** Account audit log with CSV download (v6 L8). */
	accountAudit: "/account/audit" as Route,
	/** Data export and account deletion (v5 H7). */
	accountData: "/account/data" as Route,
	/** Two-factor authentication and sessions (v6 L8). */
	accountSecurity: "/account/security" as Route,
	/** SFTP password (v4 F9). */
	accountSftp: "/account/sftp" as Route,
	/** Operator fleet view (v4 F4), only for `AccountDto.isAdmin`. */
	admin: "/admin" as Route,
	dashboard: "/dashboard" as Route,
	deploy: (params?: { game?: string; plan?: string }) => {
		const search = new URLSearchParams();
		if (params?.game) {
			search.set("game", params.game);
		}
		if (params?.plan) {
			search.set("plan", params.plan);
		}
		const qs = search.toString();
		return (qs ? `/deploy?${qs}` : "/deploy") as Route;
	},
	/** "Forgot password?" (v6 U6). */
	forgotPassword: FORGOT_PASSWORD_PATH as Route,
	game: (gameId: string) => `/games/${gameId}` as Route,
	home: "/" as Route,
	/** Invitation accept page (F5); the token is the last path segment. */
	invite: (token: string) => `/invite/${encodeURIComponent(token)}` as Route,
	/** Legal documents (v5 B6), `/legal/terms` etc. */
	legal: (doc: LegalDocumentId) => `/legal/${doc}` as Route,
	login: (next?: string) =>
		(next ? `/login?next=${encodeURIComponent(next)}` : "/login") as Route,
	/** Public platform status (v6 L12). */
	platformStatus: "/status" as Route,
	pricing: "/pricing" as Route,
	/** Public status page (v4 F12). */
	publicStatus: (label: string) => `/s/${encodeURIComponent(label)}` as Route,
	/** Where the mailed reset link lands (v6 U6). */
	resetPassword: PASSWORD_RESET_PATH as Route,
	server: (id: string) => `/servers/${id}` as Route,
	success: (serverId: string) =>
		`/success?serverId=${encodeURIComponent(serverId)}` as Route,
	/** Support channels and troubleshooting (v5 H8). */
	support: "/support" as Route,
};

/** Only allow same-origin relative redirects (prevents open redirects via ?next=). */
export function safeNextPath(next: string | null | undefined): Route {
	if (
		!next?.startsWith("/") ||
		next.startsWith("//") ||
		next.startsWith("/\\")
	) {
		return routes.dashboard;
	}
	return next as Route;
}
