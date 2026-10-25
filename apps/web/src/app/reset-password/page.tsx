import type { Metadata } from "next";
import { Suspense } from "react";

import { ResetPasswordForm } from "@/components/auth/reset-password-form";
import Loader from "@/components/loader";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	// The token is in the query; never index or leak it via referrers.
	referrer: "no-referrer",
	robots: NO_INDEX,
	title: "Choose a new password",
};

export default function ResetPasswordPage() {
	return (
		<Suspense fallback={<Loader />}>
			<ResetPasswordForm />
		</Suspense>
	);
}
