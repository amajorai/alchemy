"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";

import Loader from "@/components/loader";
import { authClient } from "@/lib/auth-client";
import { routes } from "@/lib/routes";

/**
 * Client-side auth gate. Redirects to `/login?next=<current url>` when there
 * is no session. Wrap in <Suspense> (uses useSearchParams).
 */
export function AuthGuard({ children }: { children: React.ReactNode }) {
	const { data: session, isPending } = authClient.useSession();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();

	useEffect(() => {
		if (!(isPending || session)) {
			const qs = searchParams.toString();
			router.replace(routes.login(qs ? `${pathname}?${qs}` : pathname));
		}
	}, [isPending, session, pathname, searchParams, router]);

	if (isPending || !session) {
		return <Loader />;
	}
	return <>{children}</>;
}
