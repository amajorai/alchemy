import type { Metadata } from "next";

import { SiteFooter } from "@/components/site-footer";
import { StatusBoard } from "@/components/status/status-board";
import { statusViewModel } from "@/lib/status";
import { fetchPlatformStatus } from "@/lib/status-server";

/**
 * Rendered per request: a build-time prerender has no API to reach and would
 * serve "Status unavailable" until the first revalidation. The fetch itself
 * is still cached as long as the API caches (30 s, `fetchPlatformStatus`).
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	description:
		"Live status of the Alchemy Game Cloud dashboard, server creation and wake on connect.",
	title: "Status",
};

export default async function StatusPage() {
	const status = await fetchPlatformStatus();
	return (
		<>
			<div className="mx-auto w-full max-w-3xl px-4 py-12 sm:px-6 sm:py-16">
				<h1 className="font-semibold text-3xl tracking-[-0.04em]">
					Platform status
				</h1>
				<p className="mt-1.5 text-muted-foreground text-sm">
					Your servers run on their own machines and keep running during most
					platform incidents.
				</p>
				<div className="mt-8">
					{status ? (
						<StatusBoard model={statusViewModel(status)} />
					) : (
						<div className="rounded-xl border px-5 py-6" role="status">
							<h2 className="font-medium">Status unavailable</h2>
							<p className="mt-1 text-muted-foreground text-sm">
								We couldn't reach the status service. If the dashboard isn't
								loading either, the platform may be down; try again in a minute.
							</p>
						</div>
					)}
				</div>
			</div>
			<SiteFooter />
		</>
	);
}
