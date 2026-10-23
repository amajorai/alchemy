import type { Route } from "next";

/**
 * Route builders. Dynamic routes are cast to `Route` so `typedRoutes` stays
 * happy even for paths with query strings or routes owned by other modules.
 */
export const routes = {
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
	game: (gameId: string) => `/games/${gameId}` as Route,
	home: "/" as Route,
	/** Invitation accept page (F5); the token is the last path segment. */
	invite: (token: string) => `/invite/${encodeURIComponent(token)}` as Route,
	login: (next?: string) =>
		(next ? `/login?next=${encodeURIComponent(next)}` : "/login") as Route,
	pricing: "/pricing" as Route,
	server: (id: string) => `/servers/${id}` as Route,
	success: (serverId: string) =>
		`/success?serverId=${encodeURIComponent(serverId)}` as Route,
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

export const DOCS_URL =
	process.env.NEXT_PUBLIC_DOCS_URL ?? "http://localhost:4000";
