import type { Metadata } from "next";
import { Suspense } from "react";

import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";

import { DashboardView } from "./dashboard-view";

export const metadata: Metadata = { title: "Dashboard" };

export default function DashboardPage() {
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>
				<DashboardView />
			</AuthGuard>
		</Suspense>
	);
}
