import type { Metadata } from "next";
import { Suspense } from "react";

import { AdminView } from "@/components/admin/admin-view";
import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";

export const metadata: Metadata = {
	robots: { follow: false, index: false },
	title: "Operator",
};

export default function AdminPage() {
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>
				<AdminView />
			</AuthGuard>
		</Suspense>
	);
}
