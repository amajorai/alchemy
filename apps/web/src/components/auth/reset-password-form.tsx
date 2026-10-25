"use client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { useForm } from "@tanstack/react-form";
import { LinkIcon } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";

import { AuthField, FormError } from "@/components/auth-field";
import {
	isInvalidResetTokenError,
	type ResetPasswordField,
	resetLinkState,
	validateResetPassword,
} from "@/lib/account-security";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage, firstInvalidField } from "@/lib/auth-form";
import { routes } from "@/lib/routes";

import { AuthShell } from "./auth-shell";

const FIELD_ORDER: readonly ResetPasswordField[] = [
	"newPassword",
	"confirmPassword",
];

const submitSelector = (state: {
	canSubmit: boolean;
	isSubmitting: boolean;
}) => ({
	canSubmit: state.canSubmit,
	isSubmitting: state.isSubmitting,
});

const linkClass =
	"rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

/** Expired, used or malformed link: offer a fresh one. */
function InvalidLink({ missing }: { missing: boolean }) {
	return (
		<AuthShell
			footer={
				<Link className={linkClass} href={routes.login()}>
					Back to sign in
				</Link>
			}
			title={
				missing ? "Reset link missing" : "This link is invalid or has expired"
			}
		>
			<Alert variant="destructive">
				<LinkIcon />
				<AlertTitle>
					{missing
						? "Open the link from your email"
						: "Invalid or expired link"}
				</AlertTitle>
				<AlertDescription>
					{missing
						? "This page needs the link we emailed you. It may have been cut off when copied."
						: "Each link works once and expires after 1 hour. Send a new link to continue."}
				</AlertDescription>
			</Alert>
			<Button
				className="mt-4 w-full"
				nativeButton={false}
				render={<Link href={routes.forgotPassword} />}
				size="lg"
			>
				Send a new link
			</Button>
		</AuthShell>
	);
}

/**
 * `/reset-password` (v6 U6): Better Auth's mailed link lands here with
 * `?token=` (or `?error=INVALID_TOKEN`). A successful reset signs out every
 * session, so it ends on the sign-in page.
 */
export function ResetPasswordForm() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const link = useMemo(() => resetLinkState(searchParams), [searchParams]);
	const token = link.kind === "ready" ? link.token : "";
	const [formError, setFormError] = useState<string | null>(null);
	const [expired, setExpired] = useState(false);

	const validate = useCallback(
		({
			value,
		}: {
			value: { confirmPassword: string; newPassword: string };
		}) => {
			const result = validateResetPassword({ ...value, token });
			if (result.ok) {
				return;
			}
			const fields: Partial<Record<ResetPasswordField, { message: string }>> =
				{};
			for (const name of FIELD_ORDER) {
				const message = result.errors[name];
				if (message) {
					fields[name] = { message };
				}
			}
			return { fields };
		},
		[token]
	);

	const form = useForm({
		defaultValues: { confirmPassword: "", newPassword: "" },
		onSubmit: async ({ value }) => {
			const result = validateResetPassword({ ...value, token });
			if (!result.ok) {
				return;
			}
			const { error } = await authClient.resetPassword({
				newPassword: result.newPassword,
				token: result.token,
			});
			if (error) {
				if (isInvalidResetTokenError(error)) {
					setExpired(true);
					return;
				}
				setFormError(authErrorMessage(error));
				return;
			}
			toast.success("Password updated. Sign in with your new password.");
			router.replace(routes.login());
		},
		validators: { onSubmit: validate },
	});

	const onSubmit = useCallback(
		async (event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			event.stopPropagation();
			setFormError(null);
			await form.handleSubmit();
			const invalid = firstInvalidField(FIELD_ORDER, form.state.fieldMeta);
			if (invalid) {
				document.getElementById(invalid)?.focus();
			}
		},
		[form]
	);

	if (link.kind !== "ready" || expired) {
		return <InvalidLink missing={link.kind === "missing"} />;
	}

	return (
		<AuthShell
			description="Choose a new password. Every device signed in to your account will be signed out."
			footer={
				<Link className={linkClass} href={routes.login()}>
					Back to sign in
				</Link>
			}
			title="Choose a new password"
		>
			<form className="space-y-4" noValidate onSubmit={onSubmit}>
				<form.Field name="newPassword">
					{(field) => (
						<AuthField
							autoComplete="new-password"
							field={field}
							hint="At least 8 characters."
							label="New password"
							type="password"
						/>
					)}
				</form.Field>
				<form.Field name="confirmPassword">
					{(field) => (
						<AuthField
							autoComplete="new-password"
							field={field}
							label="Confirm new password"
							type="password"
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
							{isSubmitting ? "Saving…" : "Set new password"}
						</Button>
					)}
				</form.Subscribe>
			</form>
		</AuthShell>
	);
}
