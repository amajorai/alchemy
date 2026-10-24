import type { Metadata } from "next";
import { Suspense } from "react";

import Loader from "@/components/loader";
import { NO_INDEX } from "@/lib/site";
import { LoginView } from "./login-view";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Sign in",
};

export default function LoginPage() {
	return (
		<Suspense fallback={<Loader />}>
			<LoginView />
		</Suspense>
	);
}
