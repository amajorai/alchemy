import { API_ROUTES, type ApiRoute, toHonoPath } from "@alchemy/shared/openapi";

interface CompiledRoute {
	pattern: RegExp;
	route: ApiRoute;
}

const PARAM = /:\w+/g;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

function compile(route: ApiRoute): CompiledRoute {
	const source = toHonoPath(route.path)
		.split(PARAM)
		.map((part) => part.replace(REGEX_SPECIAL, String.raw`\$&`))
		.join("[^/]+");
	return { pattern: new RegExp(`^${source}/?$`), route };
}

/** Static routes before parametrized ones, so `/members/invites` wins over `/members/:id`. */
const COMPILED: CompiledRoute[] = API_ROUTES.map(compile).sort(
	(a, b) =>
		(a.route.path.match(/\{/g)?.length ?? 0) -
		(b.route.path.match(/\{/g)?.length ?? 0)
);

/** The registry entry (`@alchemy/shared/openapi`) of a request, if any. */
export function findApiRoute(method: string, path: string): ApiRoute | null {
	const upper = method.toUpperCase();
	for (const entry of COMPILED) {
		if (entry.route.method === upper && entry.pattern.test(path)) {
			return entry.route;
		}
	}
	return null;
}

/**
 * Whether API keys are refused on this request (v4 F3): routes the
 * registry marks `session` / `operator`, plus every account and admin
 * route not listed there.
 */
export function requiresSession(method: string, path: string): boolean {
	const route = findApiRoute(method, path);
	if (route) {
		return route.auth === "session" || route.auth === "operator";
	}
	return (
		path.startsWith("/api/admin/") ||
		path.startsWith("/api/account/api-keys") ||
		path.startsWith("/api/account/sftp")
	);
}
