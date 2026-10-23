"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import SignInForm from "@/components/sign-in-form";
import SignUpForm from "@/components/sign-up-form";
import { authClient } from "@/lib/auth-client";
import { safeNextPath } from "@/lib/routes";

export function LoginView() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const next = safeNextPath(searchParams.get("next"));
	const [mode, setMode] = useState<"sign-in" | "sign-up">(
		searchParams.get("mode") === "sign-up" ? "sign-up" : "sign-in"
	);
	const { data: session, isPending } = authClient.useSession();
	const showSignIn = useCallback(() => setMode("sign-in"), []);
	const showSignUp = useCallback(() => setMode("sign-up"), []);

	useEffect(() => {
		if (!isPending && session) {
			router.replace(next);
		}
	}, [isPending, session, next, router]);

	return (
		<div className="px-4 pb-16">
			{searchParams.get("next") ? (
				<p className="mx-auto mt-10 max-w-md text-center text-muted-foreground text-sm">
					Sign in to continue.
				</p>
			) : null}
			{mode === "sign-in" ? (
				<SignInForm onSwitchToSignUp={showSignUp} redirectTo={next} />
			) : (
				<SignUpForm onSwitchToSignIn={showSignIn} redirectTo={next} />
			)}
		</div>
	);
}
