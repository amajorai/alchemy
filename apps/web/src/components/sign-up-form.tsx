"use client";

import { Button } from "@alchemy/ui/components/button";
import { useForm } from "@tanstack/react-form";
import type { Route } from "next";
import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { toast } from "sonner";
import z from "zod";

import { authClient } from "@/lib/auth-client";
import { routes } from "@/lib/routes";

import { AuthField } from "./auth-field";
import Loader from "./loader";
import { LogoMark } from "./logo";

const submitSelector = (state: {
	canSubmit: boolean;
	isSubmitting: boolean;
}) => ({
	canSubmit: state.canSubmit,
	isSubmitting: state.isSubmitting,
});

const schema = z.object({
	email: z.email("Invalid email address"),
	name: z.string().min(2, "Name must be at least 2 characters"),
	password: z.string().min(8, "Password must be at least 8 characters"),
});

export default function SignUpForm({
	onSwitchToSignIn,
	redirectTo = routes.dashboard,
}: {
	onSwitchToSignIn: () => void;
	redirectTo?: Route;
}) {
	const router = useRouter();
	const { isPending } = authClient.useSession();

	const form = useForm({
		defaultValues: { email: "", name: "", password: "" },
		onSubmit: async ({ value }) => {
			await authClient.signUp.email(
				{ email: value.email, name: value.name, password: value.password },
				{
					onError: (error) => {
						toast.error(error.error.message || error.error.statusText);
					},
					onSuccess: () => {
						router.push(redirectTo);
						toast.success("Account created");
					},
				}
			);
		},
		validators: { onSubmit: schema },
	});

	const onSubmit = useCallback(
		(event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			event.stopPropagation();
			form.handleSubmit();
		},
		[form]
	);

	if (isPending) {
		return <Loader />;
	}

	return (
		<div className="mx-auto mt-16 w-full max-w-sm">
			<LogoMark className="mx-auto mb-8 size-7" />
			<h1 className="mb-2 text-center font-semibold text-2xl tracking-[-0.04em]">
				Create your account
			</h1>
			<p className="mb-8 text-center text-muted-foreground text-sm">
				Deploy your first game server in about a minute.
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
							label="Password"
							type="password"
						/>
					)}
				</form.Field>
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
