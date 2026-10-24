import type { Metadata } from "next";
import { Suspense } from "react";

import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";

import { SuccessView } from "./success-view";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Setting up your server",
};

export default function SuccessPage() {
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>
				<SuccessView />
			</AuthGuard>
		</Suspense>
	);
}
