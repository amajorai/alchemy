import { RootProvider } from "fumadocs-ui/provider/next";

import "./global.css";
import type { Metadata } from "next";
import { Inter } from "next/font/google";

import { appName } from "@/lib/shared";

const inter = Inter({
  subsets: ["latin"],
});

export const metadata: Metadata = {
  description:
    "Documentation for Alchemy Game Cloud: Minecraft, TF2 and CS2 servers on Hetzner with serverless hibernation.",
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_DOCS_URL ?? "http://localhost:4000",
  ),
  title: { default: appName, template: `%s | ${appName}` },
};

export default function Layout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={inter.className} suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
