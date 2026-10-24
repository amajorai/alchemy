import type { Metadata } from "next";
import { Suspense } from "react";

import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";

import { DeployWizard } from "./deploy-wizard";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Deploy a server",
};

export default function DeployPage() {
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>
				<DeployWizard />
			</AuthGuard>
		</Suspense>
	);
}
