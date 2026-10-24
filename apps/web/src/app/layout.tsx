import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";

import "../index.css";
import Header from "@/components/header";
import Providers from "@/components/providers";
import { gameNamesSentence, READY_IN } from "@/lib/copy";

const geistSans = Geist({
	subsets: ["latin"],
	variable: "--font-geist-sans",
});

const geistMono = Geist_Mono({
	subsets: ["latin"],
	variable: "--font-geist-mono",
});

export const metadata: Metadata = {
	description: `Deploy ${gameNamesSentence()} servers in ${READY_IN}. Isolated machines, scale-to-zero hibernation and a full control panel.`,
	title: {
		default: "Alchemy — Game servers that deploy like Vercel",
		template: "%s · Alchemy",
	},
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
					<div className="grid min-h-svh grid-rows-[auto_1fr]">
						<Header />
						<main
							className="flex min-w-0 flex-col outline-none"
							id="main"
							tabIndex={-1}
						>
							{children}
						</main>
					</div>
				</Providers>
			</body>
		</html>
	);
}
