import type { Metadata } from "next";
import { Suspense } from "react";

import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";

import { SuccessView } from "./success-view";

export const metadata: Metadata = { title: "Setting up your server" };

export default function SuccessPage() {
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>
				<SuccessView />
			</AuthGuard>
		</Suspense>
	);
}
