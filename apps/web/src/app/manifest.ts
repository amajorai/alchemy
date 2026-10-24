import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
	return {
		background_color: "#000000",
		description:
			"Game servers that deploy like Vercel: Minecraft, Counter-Strike 2 and Team Fortress 2.",
		display: "standalone",
		icons: [{ sizes: "any", src: "/favicon.ico", type: "image/x-icon" }],
		name: "Alchemy Game Cloud",
		short_name: "Alchemy",
		start_url: "/dashboard",
		theme_color: "#000000",
	};
}
