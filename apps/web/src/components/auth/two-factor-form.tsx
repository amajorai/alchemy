"use client";

import { TRUSTED_DEVICE_DAYS } from "@alchemy/shared/account-security";
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import { useForm } from "@tanstack/react-form";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import { AuthField, FormError } from "@/components/auth-field";
import { parseTwoFactorCode, type TwoFactorMode } from "@/lib/account-security";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage } from "@/lib/auth-form";
import { routes, safeNextPath } from "@/lib/routes";

import { AuthShell } from "./auth-shell";

const submitSelector = (state: {
	canSubmit: boolean;
	isSubmitting: boolean;
}) => ({
	canSubmit: state.canSubmit,
	isSubmitting: state.isSubmitting,
});

const COPY: Record<
	TwoFactorMode,
	{ description: string; hint: string; label: string; switchLabel: string }
> = {
	backup: {
		description:
			"Enter one of the backup codes you saved when you turned on two-factor authentication. Each code works once.",
		hint: "Looks like xxxxx-xxxxx.",
		label: "Backup code",
		switchLabel: "Use your authenticator app",
	},
	totp: {
		description: "Enter the 6-digit code from your authenticator app.",
		hint: "The code changes every 30 seconds.",
		label: "Authentication code",
		switchLabel: "Use a backup code",
	},
};

/**
 * `/sign-in/two-factor` (v6 L8): the second step of signing in for
 * accounts with 2FA. Better Auth keeps the pending sign-in in a short-lived
 * cookie; verifying the code creates the session.
 */
export function TwoFactorForm() {
	const router = useRouter();
	const searchParams = useSearchParams();
	const next = safeNextPath(searchParams.get("next"));
	const trustId = useId();
	const [mode, setMode] = useState<TwoFactorMode>("totp");
	const [trustDevice, setTrustDevice] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);

	const validate = useCallback(
		({ value }: { value: { code: string } }) => {
			const result = parseTwoFactorCode(mode, value.code);
			return result.ok
				? undefined
				: { fields: { code: { message: result.error } } };
		},
		[mode]
	);

	const form = useForm({
		defaultValues: { code: "" },
		onSubmit: async ({ value }) => {
			const result = parseTwoFactorCode(mode, value.code);
			if (!result.ok) {
				return;
			}
			const input = { code: result.code, trustDevice };
			const { error } =
				mode === "totp"
					? await authClient.twoFactor.verifyTotp(input)
					: await authClient.twoFactor.verifyBackupCode(input);
			if (error) {
				setFormError(
					authErrorMessage(
						error,
						mode === "totp"
							? "That code didn't work. Check the time on your phone and try again."
							: "That backup code didn't work."
					)
				);
				return;
			}
			toast.success("Signed in");
			router.replace(next);
		},
		validators: { onSubmit: validate },
	});

	const onSubmit = useCallback(
		async (event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			event.stopPropagation();
			setFormError(null);
			await form.handleSubmit();
			if (form.state.fieldMeta.code?.errors?.some(Boolean)) {
				document.getElementById("code")?.focus();
			}
		},
		[form]
	);
	const onSwitchMode = useCallback(() => {
		setMode((current) => (current === "totp" ? "backup" : "totp"));
		setFormError(null);
		form.reset();
		document.getElementById("code")?.focus();
	}, [form]);
	const onTrustChange = useCallback(
		(checked: boolean) => setTrustDevice(checked),
		[]
	);

	const copy = COPY[mode];
	return (
		<AuthShell
			description={copy.description}
			footer={
				<Link
					className="rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
					href={routes.login(next === routes.dashboard ? undefined : next)}
				>
					Back to sign in
				</Link>
			}
			title="Two-factor authentication"
		>
			<form className="space-y-4" noValidate onSubmit={onSubmit}>
				<form.Field name="code">
					{(field) => (
						<AuthField
							autoComplete="one-time-code"
							autoFocus
							field={field}
							hint={copy.hint}
							inputMode={mode === "totp" ? "numeric" : "text"}
							key={mode}
							label={copy.label}
						/>
					)}
				</form.Field>
				<div className="flex items-center gap-2.5">
					<Checkbox
						checked={trustDevice}
						id={trustId}
						onCheckedChange={onTrustChange}
					/>
					<label className="text-sm" htmlFor={trustId}>
						Trust this device for {TRUSTED_DEVICE_DAYS} days
					</label>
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
							{isSubmitting ? "Verifying…" : "Verify"}
						</Button>
					)}
				</form.Subscribe>
			</form>
			<div className="mt-3 text-center">
				<Button
					className="text-muted-foreground hover:text-foreground"
					onClick={onSwitchMode}
					variant="link"
				>
					{copy.switchLabel}
				</Button>
			</div>
		</AuthShell>
	);
}
