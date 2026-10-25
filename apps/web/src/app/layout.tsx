import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";

import "../index.css";
import { AccountNotices } from "@/components/account-notices";
import Header from "@/components/header";
import Providers from "@/components/providers";
import { gameNamesSentence } from "@/lib/copy";
import { SITE_URL } from "@/lib/site";

const geistSans = Geist({
	subsets: ["latin"],
	variable: "--font-geist-sans",
});

const geistMono = Geist_Mono({
	subsets: ["latin"],
	variable: "--font-geist-mono",
});

const DESCRIPTION = `Deploy ${gameNamesSentence()} servers, each on its own virtual machine, with scale-to-zero hibernation and a full control panel.`;

export const metadata: Metadata = {
	applicationName: "Alchemy Game Cloud",
	description: DESCRIPTION,
	// v5 H9: absolute canonical/OG URLs once NEXT_PUBLIC_SITE_URL is set.
	...(SITE_URL ? { metadataBase: new URL(SITE_URL) } : {}),
	openGraph: {
		description: DESCRIPTION,
		siteName: "Alchemy Game Cloud",
		title: "Alchemy — Game servers that deploy like Vercel",
		type: "website",
	},
	title: {
		default: "Alchemy — Game servers that deploy like Vercel",
		template: "%s · Alchemy",
	},
	twitter: { card: "summary_large_image" },
};

export const viewport: Viewport = {
	themeColor: [
		{ color: "#ffffff", media: "(prefers-color-scheme: light)" },
		{ color: "#000000", media: "(prefers-color-scheme: dark)" },
	],
};

export default function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<html lang="en" suppressHydrationWarning>
			<body
				className={`${geistSans.variable} ${geistMono.variable} font-sans antialiased`}
			>
				<Providers>
					<a
						className="sr-only rounded-md bg-foreground font-medium text-background text-sm focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:px-3 focus:py-2 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background"
						href="#main"
					>
						Skip to content
					</a>
					<div className="grid min-h-svh grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr]">
						<Header />
						<main
							className="flex min-w-0 flex-col outline-none"
							id="main"
							tabIndex={-1}
						>
							<AccountNotices />
							{children}
						</main>
					</div>
				</Providers>
			</body>
		</html>
	);
}
