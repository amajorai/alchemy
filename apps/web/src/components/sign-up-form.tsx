"use client";

import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import { type AnyFieldApi, useForm } from "@tanstack/react-form";
import type { Route } from "next";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import z from "zod";

import { signUpConsentFields } from "@/lib/account-data";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage, firstInvalidField } from "@/lib/auth-form";
import { READY_IN } from "@/lib/copy";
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

const FIELD_ORDER = ["name", "email", "password", "acceptTerms"] as const;

const schema = z.object({
	acceptTerms: z.boolean().refine((value) => value, {
		message: "Accept the Terms of Service and Privacy Policy to continue",
	}),
	email: z.email("Invalid email address"),
	name: z.string().min(2, "Name must be at least 2 characters"),
	password: z.string().min(8, "Password must be at least 8 characters"),
});

const LEGAL_LINK =
	"underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** Required consent checkbox (v5 B6); the version is sent with the sign-up. */
function ConsentField({ field }: { field: AnyFieldApi }) {
	const onCheckedChange = useCallback(
		(checked: boolean) => field.handleChange(checked),
		[field]
	);
	const errors = (
		field.state.meta.errors as ({ message?: string } | undefined)[]
	)
		.map((error) => error?.message)
		.filter((message): message is string => Boolean(message));
	const errorId = `${field.name}-error`;
	return (
		<div className="grid gap-1.5">
			<div className="flex items-start gap-2.5">
				<Checkbox
					aria-describedby={errors.length ? errorId : undefined}
					aria-invalid={errors.length ? true : undefined}
					aria-required
					checked={field.state.value as boolean}
					className="mt-0.5"
					id={field.name}
					name={field.name}
					onCheckedChange={onCheckedChange}
				/>
				<label
					className="text-muted-foreground text-xs leading-relaxed"
					htmlFor={field.name}
				>
					I agree to the{" "}
					<Link
						className={LEGAL_LINK}
						href={routes.legal("terms")}
						rel="noopener"
						target="_blank"
					>
						Terms of Service
					</Link>{" "}
					and{" "}
					<Link
						className={LEGAL_LINK}
						href={routes.legal("acceptable-use")}
						rel="noopener"
						target="_blank"
					>
						Acceptable Use Policy
					</Link>
					, and I have read the{" "}
					<Link
						className={LEGAL_LINK}
						href={routes.legal("privacy")}
						rel="noopener"
						target="_blank"
					>
						Privacy Policy
					</Link>
					.
				</label>
			</div>
			{errors.length ? (
				<p className="text-destructive text-xs" id={errorId}>
					{errors.join(". ")}
				</p>
			) : null}
		</div>
	);
}

export default function SignUpForm({
	onSwitchToSignIn,
	redirectTo = routes.dashboard,
}: {
	onSwitchToSignIn: () => void;
	redirectTo?: Route;
}) {
	const router = useRouter();
	const { isPending } = authClient.useSession();
	/** Server-side failure shown inline above the submit button (v3 U6). */
	const [formError, setFormError] = useState<string | null>(null);
	/** Set when the API requires email verification before the first sign-in. */
	const [verifyEmail, setVerifyEmail] = useState<string | null>(null);

	const form = useForm({
		defaultValues: { acceptTerms: false, email: "", name: "", password: "" },
		onSubmit: async ({ value }) => {
			await authClient.signUp.email(
				{
					// Where the verification link lands (signed in) when verification is on.
					callbackURL: `${window.location.origin}${redirectTo}`,
					email: value.email,
					name: value.name,
					password: value.password,
					// v5 B6: the API stores the accepted legal version and time.
					...signUpConsentFields(),
				},
				{
					onError: (error) => {
						setFormError(authErrorMessage(error.error));
					},
					onSuccess: (context) => {
						const data = context.data as { token?: string | null } | null;
						if (!data?.token) {
							// No session yet: the account exists but must be verified first.
							setVerifyEmail(value.email);
							return;
						}
						router.push(redirectTo);
						toast.success("Account created");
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

	if (verifyEmail) {
		return (
			<div className="mx-auto mt-16 w-full max-w-sm text-center">
				<LogoMark className="mx-auto mb-8 size-7" />
				<h1 className="mb-2 font-semibold text-2xl tracking-[-0.04em]">
					Check your email
				</h1>
				<p className="mb-8 text-muted-foreground text-sm">
					We sent a verification link to{" "}
					<span className="text-foreground">{verifyEmail}</span>. Open it to
					finish creating your account; you will be signed in automatically.
				</p>
				<div className="border-t pt-4">
					<Button
						className="text-muted-foreground hover:text-foreground"
						onClick={onSwitchToSignIn}
						variant="link"
					>
						Already verified? Sign in
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="mx-auto mt-16 w-full max-w-sm">
			<LogoMark className="mx-auto mb-8 size-7" />
			<h1 className="mb-2 text-center font-semibold text-2xl tracking-[-0.04em]">
				Create your account
			</h1>
			<p className="mb-8 text-center text-muted-foreground text-sm">
				Deploy your first game server in {READY_IN}.
			</p>
			<form className="space-y-4" noValidate onSubmit={onSubmit}>
				<form.Field name="name">
					{(field) => (
						<AuthField autoComplete="name" field={field} label="Name" />
					)}
				</form.Field>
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
							autoComplete="new-password"
							field={field}
							hint="At least 8 characters."
							label="Password"
							type="password"
						/>
					)}
				</form.Field>
				<form.Field name="acceptTerms">
					{(field) => <ConsentField field={field} />}
				</form.Field>
				<FormError message={formError} />
				<form.Subscribe selector={submitSelector}>
					{({ canSubmit, isSubmitting }) => (
						<Button
							className="w-full"
							disabled={!canSubmit || isSubmitting}
							size="lg"
							type="submit"
						>
							{isSubmitting ? "Creating account…" : "Create account"}
						</Button>
					)}
				</form.Subscribe>
			</form>
			<div className="mt-6 border-t pt-4 text-center">
				<Button
					className="text-muted-foreground hover:text-foreground"
					onClick={onSwitchToSignIn}
					variant="link"
				>
					Already have an account? Sign in
				</Button>
			</div>
		</div>
	);
}
