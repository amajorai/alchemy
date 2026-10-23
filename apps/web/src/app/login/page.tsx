import type { Metadata } from "next";
import { Suspense } from "react";

import Loader from "@/components/loader";

import { LoginView } from "./login-view";

export const metadata: Metadata = { title: "Sign in" };

export default function LoginPage() {
	return (
		<Suspense fallback={<Loader />}>
			<LoginView />
		</Suspense>
	);
}
