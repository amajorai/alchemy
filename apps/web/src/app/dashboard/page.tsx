import type { Metadata } from "next";
import { Suspense } from "react";

import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";

import { DashboardView } from "./dashboard-view";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Dashboard",
};

export default function DashboardPage() {
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>
				<DashboardView />
			</AuthGuard>
		</Suspense>
	);
}
