import type { Metadata } from "next";
import { type ReactNode, Suspense } from "react";

import { AccountNav } from "@/components/account/account-nav";
import { AuthGuard } from "@/components/auth-guard";
import Loader from "@/components/loader";

export const metadata: Metadata = {
	robots: { follow: false, index: false },
	title: "Account",
};

export default function AccountLayout({ children }: { children: ReactNode }) {
	return (
		<Suspense fallback={<Loader />}>
			<AuthGuard>
				<div className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6">
					<h1 className="font-semibold text-2xl tracking-tight">Account</h1>
					<AccountNav />
					<div className="mt-6 max-w-3xl">{children}</div>
				</div>
			</AuthGuard>
		</Suspense>
	);
}
