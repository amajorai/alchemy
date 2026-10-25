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
				<div className="mx-auto w-full max-w-4xl px-4 py-10 sm:px-6 sm:py-12">
					<div className="border-b pb-6">
						<h1 className="font-semibold text-3xl tracking-[-0.04em]">
							Account
						</h1>
						<p className="mt-1.5 text-muted-foreground text-sm">
							Sign-in security, credentials that work across all your servers,
							and your data.
						</p>
					</div>
					<AccountNav />
					<div className="mt-6">{children}</div>
				</div>
			</AuthGuard>
		</Suspense>
	);
}
