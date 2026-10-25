import { useForm } from "@tanstack/react-form";
import { openBrowserAsync } from "expo-web-browser";
import {
	Button,
	FieldError,
	Input,
	type InputRef,
	Label,
	Spinner,
	Surface,
	TextField,
	useToast,
} from "heroui-native";
import { useCallback, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import z from "zod";

import { TwoFactorPrompt } from "@/components/two-factor-prompt";
import { authClient } from "@/lib/auth-client";
import {
	forgotPasswordUrl,
	type TwoFactorChallenge,
	twoFactorChallengeOf,
} from "@/lib/two-factor";

import { ENV } from "../src/env";

const signInSchema = z.object({
	email: z
		.string()
		.trim()
		.min(1, "Email is required")
		.email("Enter a valid email address"),
	password: z
		.string()
		.min(1, "Password is required")
		.min(8, "Use at least 8 characters"),
});

function getErrorMessage(error: unknown): string | null {
	if (!error) {
		return null;
	}

	if (typeof error === "string") {
		return error;
	}

	if (Array.isArray(error)) {
		for (const issue of error) {
			const message = getErrorMessage(issue);
			if (message) {
				return message;
			}
		}
		return null;
	}

	if (typeof error === "object" && error !== null) {
		const maybeError = error as { message?: unknown };
		if (typeof maybeError.message === "string") {
			return maybeError.message;
		}
	}

	return null;
}

/** v6 U6: opens `<web>/forgot-password` (hidden without a web URL). */
function ForgotPasswordLink() {
	const { toast } = useToast();
	const url = forgotPasswordUrl(ENV.EXPO_PUBLIC_WEB_URL);
	const open = useCallback(async () => {
		if (!url) {
			return;
		}
		try {
			await openBrowserAsync(url);
		} catch {
			toast.show({ label: "Couldn't open the page", variant: "danger" });
		}
	}, [toast, url]);
	if (!url) {
		return null;
	}
	return (
		<Pressable
			accessibilityHint="Opens the password reset page in the browser"
			accessibilityRole="link"
			className="self-end active:opacity-70"
			hitSlop={6}
			onPress={open}
		>
			<Text className="text-accent text-sm underline">Forgot password?</Text>
		</Pressable>
	);
}

function SignIn() {
	const passwordInputRef = useRef<InputRef | null>(null);
	const { toast } = useToast();
	const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(null);
	const focusPassword = useCallback(() => {
		passwordInputRef.current?.focus();
	}, []);

	const form = useForm({
		defaultValues: {
			email: "",
			password: "",
		},
		onSubmit: async ({ value, formApi }) => {
			await authClient.signIn.email(
				{
					email: value.email.trim(),
					password: value.password,
				},
				{
					onError(error) {
						toast.show({
							label: error.error?.message || "Failed to sign in",
							variant: "danger",
						});
					},
					onSuccess(context) {
						// v6 L8: users with 2FA get a challenge instead of a session.
						const pending = twoFactorChallengeOf(context.data);
						if (pending) {
							setChallenge(pending);
							return;
						}
						formApi.reset();
						toast.show({
							label: "Signed in successfully",
							variant: "success",
						});
					},
				}
			);
		},
		validators: {
			onSubmit: signInSchema,
		},
	});

	const onTwoFactorVerified = useCallback(() => {
		setChallenge(null);
		form.reset();
		toast.show({ label: "Signed in successfully", variant: "success" });
	}, [form, toast]);

	const onTwoFactorCancel = useCallback(
		(message?: string) => {
			setChallenge(null);
			if (message) {
				toast.show({ label: message, variant: "danger" });
			}
		},
		[toast]
	);

	return (
		<Surface className="rounded-lg p-4" variant="secondary">
			<Text className="mb-4 font-medium text-foreground">Sign In</Text>

			<form.Subscribe
				// biome-ignore lint/performance/noJsxPropsBind: selector type is inferred from the form instance
				selector={(state) => ({
					isSubmitting: state.isSubmitting,
					validationError: getErrorMessage(state.errorMap.onSubmit),
				})}
			>
				{({ isSubmitting, validationError }) => {
					const formError = validationError;

					return (
						<>
							<FieldError className="mb-3" isInvalid={!!formError}>
								{formError}
							</FieldError>

							<View className="gap-3">
								<form.Field name="email">
									{(field) => (
										<TextField>
											<Label>Email</Label>
											<Input
												autoCapitalize="none"
												autoComplete="email"
												blurOnSubmit={false}
												keyboardType="email-address"
												onBlur={field.handleBlur}
												onChangeText={field.handleChange}
												onSubmitEditing={focusPassword}
												placeholder="email@example.com"
												returnKeyType="next"
												textContentType="emailAddress"
												value={field.state.value}
											/>
										</TextField>
									)}
								</form.Field>

								<form.Field name="password">
									{(field) => (
										<TextField>
											<Label>Password</Label>
											<Input
												autoComplete="password"
												onBlur={field.handleBlur}
												onChangeText={field.handleChange}
												onSubmitEditing={form.handleSubmit}
												placeholder="••••••••"
												ref={passwordInputRef}
												returnKeyType="go"
												secureTextEntry
												textContentType="password"
												value={field.state.value}
											/>
										</TextField>
									)}
								</form.Field>

								<ForgotPasswordLink />

								<Button
									accessibilityLabel={isSubmitting ? "Signing in" : "Sign In"}
									accessibilityState={{
										busy: isSubmitting,
										disabled: isSubmitting,
									}}
									className="mt-1"
									isDisabled={isSubmitting}
									onPress={form.handleSubmit}
								>
									{isSubmitting ? (
										<Spinner color="default" size="sm" />
									) : (
										<Button.Label>Sign In</Button.Label>
									)}
								</Button>
							</View>
						</>
					);
				}}
			</form.Subscribe>

			<TwoFactorPrompt
				challenge={challenge}
				onCancel={onTwoFactorCancel}
				onVerified={onTwoFactorVerified}
			/>
		</Surface>
	);
}

export { SignIn };
