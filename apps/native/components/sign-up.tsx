import { useForm } from "@tanstack/react-form";
import {
	Button,
	Checkbox,
	FieldError,
	Input,
	type InputRef,
	Label,
	Spinner,
	Surface,
	TextField,
	useToast,
} from "heroui-native";
import { useCallback, useRef } from "react";
import { Text, View } from "react-native";
import z from "zod";

import { LegalLinks } from "@/components/account-data";
import { authClient } from "@/lib/auth-client";
import { signUpConsent } from "@/lib/v5";

const signUpSchema = z.object({
	email: z
		.string()
		.trim()
		.min(1, "Email is required")
		.email("Enter a valid email address"),
	name: z
		.string()
		.trim()
		.min(1, "Name is required")
		.min(2, "Name must be at least 2 characters"),
	password: z
		.string()
		.min(1, "Password is required")
		.min(8, "Use at least 8 characters"),
	/** v5 B6: required consent to the Terms of Service and Privacy Policy. */
	terms: z.boolean().refine((value) => value, {
		message: "Accept the Terms of Service and Privacy Policy to continue",
	}),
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

export function SignUp() {
	const emailInputRef = useRef<InputRef | null>(null);
	const passwordInputRef = useRef<InputRef | null>(null);
	const { toast } = useToast();
	const focusEmail = useCallback(() => {
		emailInputRef.current?.focus();
	}, []);
	const focusPassword = useCallback(() => {
		passwordInputRef.current?.focus();
	}, []);

	const form = useForm({
		defaultValues: {
			email: "",
			name: "",
			password: "",
			terms: false,
		},
		onSubmit: async ({ value, formApi }) => {
			// Consent fields are Better Auth `additionalFields` the server
			// validates (v5 B6); a variable keeps them out of the literal check.
			const body = {
				email: value.email.trim(),
				name: value.name.trim(),
				password: value.password,
				...signUpConsent(),
			};
			await authClient.signUp.email(body, {
				onError(error) {
					toast.show({
						label: error.error?.message || "Failed to sign up",
						variant: "danger",
					});
				},
				onSuccess() {
					formApi.reset();
					toast.show({
						label: "Account created successfully",
						variant: "success",
					});
				},
			});
		},
		validators: {
			onSubmit: signUpSchema,
		},
	});

	return (
		<Surface className="rounded-lg p-4" variant="secondary">
			<Text className="mb-4 font-medium text-foreground">Create Account</Text>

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
								<form.Field name="name">
									{(field) => (
										<TextField>
											<Label>Name</Label>
											<Input
												autoComplete="name"
												blurOnSubmit={false}
												onBlur={field.handleBlur}
												onChangeText={field.handleChange}
												onSubmitEditing={focusEmail}
												placeholder="John Doe"
												returnKeyType="next"
												textContentType="name"
												value={field.state.value}
											/>
										</TextField>
									)}
								</form.Field>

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
												ref={emailInputRef}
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
												autoComplete="new-password"
												onBlur={field.handleBlur}
												onChangeText={field.handleChange}
												onSubmitEditing={form.handleSubmit}
												placeholder="••••••••"
												ref={passwordInputRef}
												returnKeyType="go"
												secureTextEntry
												textContentType="newPassword"
												value={field.state.value}
											/>
										</TextField>
									)}
								</form.Field>

								<form.Field name="terms">
									{(field) => (
										<View className="flex-row items-start gap-3">
											<Checkbox
												accessibilityLabel="I accept the Terms of Service and Privacy Policy"
												isSelected={field.state.value}
												onSelectedChange={field.handleChange}
											/>
											<View className="flex-1 gap-1">
												<Text className="text-foreground text-sm">
													I accept the Terms of Service and Privacy Policy
												</Text>
												<LegalLinks />
											</View>
										</View>
									)}
								</form.Field>

								<Button
									className="mt-1"
									isDisabled={isSubmitting}
									onPress={form.handleSubmit}
								>
									{isSubmitting ? (
										<Spinner color="default" size="sm" />
									) : (
										<Button.Label>Create Account</Button.Label>
									)}
								</Button>
							</View>
						</>
					);
				}}
			</form.Subscribe>
		</Surface>
	);
}
