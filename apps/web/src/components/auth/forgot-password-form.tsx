"use client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { useForm } from "@tanstack/react-form";
import { MailCheck } from "lucide-react";
import Link from "next/link";
import { useCallback, useState } from "react";

import { AuthField, FormError } from "@/components/auth-field";
import {
	FORGOT_PASSWORD_CONFIRMATION,
	passwordResetRedirectUrl,
	validateForgotPassword,
} from "@/lib/account-security";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage } from "@/lib/auth-form";
import { routes } from "@/lib/routes";

import { AuthShell } from "./auth-shell";

const submitSelector = (state: {
	canSubmit: boolean;
	isSubmitting: boolean;
}) => ({
	canSubmit: state.canSubmit,
	isSubmitting: state.isSubmitting,
});

const validateEmail = ({ value }: { value: { email: string } }) => {
	const result = validateForgotPassword(value.email);
	return result.ok
		? undefined
		: { fields: { email: { message: result.errors.email } } };
};

/**
 * "Forgot password?" (v6 U6). Always shows the same confirmation, whether
 * or not an account exists, so the form can't be used to find accounts.
 */
export function ForgotPasswordForm({
	defaultEmail = "",
}: {
	defaultEmail?: string;
}) {
	const [sentTo, setSentTo] = useState<string | null>(null);
	const [formError, setFormError] = useState<string | null>(null);

	const form = useForm({
		defaultValues: { email: defaultEmail },
		onSubmit: async ({ value }) => {
			const result = validateForgotPassword(value.email);
			if (!result.ok) {
				return;
			}
			const { error } = await authClient.requestPasswordReset({
				email: result.email,
				redirectTo: passwordResetRedirectUrl(window.location.origin),
			});
			// Rate limits and outages are worth saying; anything else (an
			// unknown address included) gets the neutral confirmation.
			if (error && (error.status === 429 || error.status >= 500)) {
				setFormError(
					error.status === 429
						? "Too many requests. Wait a few minutes and try again."
						: authErrorMessage(error)
				);
				return;
			}
			setSentTo(result.email);
		},
		validators: { onSubmit: validateEmail },
	});

	const onSubmit = useCallback(
		async (event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			event.stopPropagation();
			setFormError(null);
			await form.handleSubmit();
			if (form.state.fieldMeta.email?.errors?.some(Boolean)) {
				document.getElementById("email")?.focus();
			}
		},
		[form]
	);
	const onSendAgain = useCallback(() => setSentTo(null), []);

	const footer = (
		<Link
			className="rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
			href={routes.login()}
		>
			Back to sign in
		</Link>
	);

	if (sentTo) {
		return (
			<AuthShell footer={footer} title="Check your email">
				<Alert role="status">
					<MailCheck />
					<AlertTitle>Reset link sent</AlertTitle>
					<AlertDescription>
						<p>{FORGOT_PASSWORD_CONFIRMATION}</p>
						<p className="mt-2">
							Nothing arrived? Check spam, or{" "}
							<Button
								className="h-auto p-0 align-baseline"
								onClick={onSendAgain}
								variant="link"
							>
								send another link
							</Button>
							.
						</p>
					</AlertDescription>
				</Alert>
			</AuthShell>
		);
	}

	return (
		<AuthShell
			description="Enter your email and we'll send you a link to choose a new password."
			footer={footer}
			title="Reset your password"
		>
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
				<FormError message={formError} />
				<form.Subscribe selector={submitSelector}>
					{({ canSubmit, isSubmitting }) => (
						<Button
							className="w-full"
							disabled={!canSubmit || isSubmitting}
							size="lg"
							type="submit"
						>
							{isSubmitting ? "Sending…" : "Send reset link"}
						</Button>
					)}
				</form.Subscribe>
			</form>
		</AuthShell>
	);
}
