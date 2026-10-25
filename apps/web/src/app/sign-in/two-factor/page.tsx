import type { Metadata } from "next";
import { Suspense } from "react";

import { TwoFactorForm } from "@/components/auth/two-factor-form";
import Loader from "@/components/loader";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Two-factor authentication",
};

export default function TwoFactorPage() {
	return (
		<Suspense fallback={<Loader />}>
			<TwoFactorForm />
		</Suspense>
	);
}
