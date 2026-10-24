import type { Metadata } from "next";
import { headers } from "next/headers";
import { type ReactNode, Suspense } from "react";

import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";
import { ServerPanelShell } from "@/components/panel/server-panel-shell";
import { authClient } from "@/lib/auth-client";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Server panel",
};

const SESSION_TIMEOUT_MS = 4000;

/**
 * Resolve the session on the server by forwarding the request cookies to the
 * API. Returns false when it can't be confirmed (no cookie visible to this
 * origin, API unreachable, timeout) — the client AuthGuard then decides.
 */
async function hasServerSession(): Promise<boolean> {
	const cookie = (await headers()).get("cookie");
	if (!cookie) {
		return false;
	}
	try {
		const { data } = await authClient.getSession({
			fetchOptions: {
				// Forward only the cookie; hop-by-hop request headers break fetch.
				headers: { cookie },
				signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
			},
		});
		return Boolean(data?.user);
	} catch {
		return false;
	}
}

export default async function ServerPanelLayout({
	children,
	params,
}: {
	children: ReactNode;
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const shell = <ServerPanelShell id={id}>{children}</ServerPanelShell>;
	if (await hasServerSession()) {
		return shell;
	}
	// Cookies may live on the API origin only (cross-site deployments), so fall
	// back to the client-side guard, which redirects to /login?next=<url>.
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>{shell}</AuthGuard>
		</Suspense>
	);
}
