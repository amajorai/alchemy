import type { Metadata } from "next";
import { Suspense } from "react";

import Loader from "@/components/loader";

import { LoginView } from "./login-view";
import { NO_INDEX } from "@/lib/site";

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
