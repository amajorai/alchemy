import { GAME_LIST } from "@alchemy/shared/games";
import { LEGAL_DOCUMENT_LIST } from "@alchemy/shared/legal";
import type { MetadataRoute } from "next";

import { routes } from "@/lib/routes";
import { SITE_URL } from "@/lib/site";

/** Public marketing pages (v5 H9); empty without NEXT_PUBLIC_SITE_URL. */
export default function sitemap(): MetadataRoute.Sitemap {
	if (!SITE_URL) {
		return [];
	}
	const paths: { path: string; priority: number }[] = [
		{ path: routes.home, priority: 1 },
		{ path: routes.pricing, priority: 0.9 },
		...GAME_LIST.map((game) => ({ path: routes.game(game.id), priority: 0.8 })),
		{ path: routes.support, priority: 0.5 },
		{ path: routes.platformStatus, priority: 0.3 },
		...LEGAL_DOCUMENT_LIST.map((doc) => ({ path: doc.path, priority: 0.2 })),
	];
	return paths.map(({ path, priority }) => ({
		changeFrequency: "weekly",
		priority,
		url: `${SITE_URL}${path === "/" ? "" : path}`,
	}));
}
