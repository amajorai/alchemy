"use client";

import { Button } from "@alchemy/ui/components/button";
import { useForm } from "@tanstack/react-form";
import type { Route } from "next";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import z from "zod";

import { needsTwoFactor, twoFactorPath } from "@/lib/account-security";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage, firstInvalidField } from "@/lib/auth-form";
import { routes } from "@/lib/routes";

import { AuthField, FormError } from "./auth-field";
import Loader from "./loader";
import { LogoMark } from "./logo";

const submitSelector = (state: {
	canSubmit: boolean;
	isSubmitting: boolean;
}) => ({
	canSubmit: state.canSubmit,
	isSubmitting: state.isSubmitting,
});

const FIELD_ORDER = ["email", "password"] as const;

const schema = z.object({
	email: z.email("Invalid email address"),
	password: z.string().min(8, "Password must be at least 8 characters"),
});

export default function SignInForm({
	onSwitchToSignUp,
	redirectTo = routes.dashboard,
}: {
	onSwitchToSignUp: () => void;
	redirectTo?: Route;
}) {
	const router = useRouter();
	const { isPending } = authClient.useSession();
	/** Server-side failure shown inline above the submit button (v3 U6). */
	const [formError, setFormError] = useState<string | null>(null);

	const form = useForm({
		defaultValues: { email: "", password: "" },
		onSubmit: async ({ value }) => {
			await authClient.signIn.email(
				{ email: value.email, password: value.password },
				{
					onError: (error) => {
						setFormError(authErrorMessage(error.error));
					},
					onSuccess: (context) => {
						// v6 L8: accounts with 2FA get a challenge instead of a session.
						if (needsTwoFactor(context.data)) {
							router.push(twoFactorPath(redirectTo));
							return;
						}
						router.push(redirectTo);
						toast.success("Signed in");
					},
				}
			);
		},
		validators: { onSubmit: schema },
	});

	const onSubmit = useCallback(
		async (event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			event.stopPropagation();
			setFormError(null);
			await form.handleSubmit();
			// Move focus to the first field that failed validation.
			const invalid = firstInvalidField(FIELD_ORDER, form.state.fieldMeta);
			if (invalid) {
				document.getElementById(invalid)?.focus();
			}
		},
		[form]
	);

	if (isPending) {
		return <Loader />;
	}

	return (
		<div className="mx-auto mt-16 w-full max-w-sm">
			<LogoMark className="mx-auto mb-8 size-7" />
			<h1 className="mb-2 text-center font-semibold text-2xl tracking-[-0.03em]">
				Welcome back
			</h1>
			<p className="mb-8 text-center text-muted-foreground text-sm">
				Sign in to manage your servers.
			</p>
			<form className="space-y-4" noValidate onSubmit={onSubmit}>
				<form.Field name="email">
					{(field) => (
						<AuthField
							autoComplete="email"
							field={field}
							label="Email"
							type="email"
						/>
					)}
				</form.Field>
				<form.Field name="password">
					{(field) => (
						<AuthField
							autoComplete="current-password"
							field={field}
							label="Password"
							type="password"
						/>
					)}
				</form.Field>
				<div className="-mt-2 flex justify-end">
					<Link
						className="rounded-sm text-muted-foreground text-xs outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
						href={routes.forgotPassword}
					>
						Forgot password?
					</Link>
				</div>
				<FormError message={formError} />
				<form.Subscribe selector={submitSelector}>
					{({ canSubmit, isSubmitting }) => (
						<Button
							className="w-full"
							disabled={!canSubmit || isSubmitting}
							size="lg"
							type="submit"
						>
							{isSubmitting ? "Signing in…" : "Sign in"}
						</Button>
					)}
				</form.Subscribe>
			</form>
			<div className="mt-6 border-t pt-4 text-center">
				<Button
					className="text-muted-foreground hover:text-foreground"
					onClick={onSwitchToSignUp}
					variant="link"
				>
					Need an account? Sign up
				</Button>
			</div>
		</div>
	);
}
