import {
	Button,
	Checkbox,
	FieldError,
	Input,
	Label,
	Spinner,
	Surface,
	TextField,
} from "heroui-native";
import { useCallback, useEffect, useState } from "react";
import {
	AccessibilityInfo,
	KeyboardAvoidingView,
	Modal,
	Platform,
	Pressable,
	Text,
	View,
} from "react-native";

import { authClient } from "@/lib/auth-client";
import {
	initialTwoFactorMethod,
	submitTwoFactorCode,
	TRUST_DEVICE_LABEL,
	type TwoFactorChallenge,
	type TwoFactorMethod,
	type TwoFactorVerifier,
	twoFactorCopy,
} from "@/lib/two-factor";

const verifier: TwoFactorVerifier = {
	verifyBackupCode: (body) => authClient.twoFactor.verifyBackupCode(body),
	verifyTotp: (body) => authClient.twoFactor.verifyTotp(body),
};

const KEYBOARD_BEHAVIOR = Platform.OS === "ios" ? "padding" : undefined;

interface TwoFactorPromptProps {
	/** The pending sign-in; null keeps the modal closed. */
	challenge: TwoFactorChallenge | null;
	/** Closed without signing in; `message` explains why (expired challenge). */
	onCancel: (message?: string) => void;
	/** The second factor was accepted and the session cookie stored. */
	onVerified: () => void;
}

/**
 * v6 L8: the second step of signing in for users with two-factor
 * authentication. Accepts the authenticator (TOTP) code or a backup code,
 * optionally trusting this device for 30 days.
 */
export function TwoFactorPrompt({
	challenge,
	onCancel,
	onVerified,
}: TwoFactorPromptProps) {
	const [method, setMethod] = useState<TwoFactorMethod>("totp");
	const [code, setCode] = useState("");
	const [trustDevice, setTrustDevice] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);

	useEffect(() => {
		if (challenge) {
			setMethod(initialTwoFactorMethod(challenge));
			setCode("");
			setTrustDevice(false);
			setError(null);
			setIsSubmitting(false);
		}
	}, [challenge]);

	const copy = twoFactorCopy(method);

	const switchMethod = useCallback(() => {
		setMethod((current) => (current === "totp" ? "backup" : "totp"));
		setCode("");
		setError(null);
	}, []);

	const cancel = useCallback(() => {
		if (!isSubmitting) {
			onCancel();
		}
	}, [isSubmitting, onCancel]);

	const submit = useCallback(async () => {
		if (isSubmitting) {
			return;
		}
		setIsSubmitting(true);
		setError(null);
		const result = await submitTwoFactorCode(verifier, {
			code,
			method,
			trustDevice,
		});
		setIsSubmitting(false);
		if (result.status === "verified") {
			onVerified();
			return;
		}
		if (result.status === "failed" && result.restart) {
			onCancel(result.message);
			return;
		}
		setError(result.message);
		// VoiceOver ignores live regions, so announce the failure explicitly.
		AccessibilityInfo.announceForAccessibility(result.message);
	}, [code, isSubmitting, method, onCancel, onVerified, trustDevice]);

	return (
		<Modal
			animationType="fade"
			onRequestClose={cancel}
			transparent
			visible={challenge !== null}
		>
			<KeyboardAvoidingView
				behavior={KEYBOARD_BEHAVIOR}
				className="flex-1 justify-center bg-black/70 p-4"
			>
				<Surface
					accessibilityViewIsModal
					className="gap-4 rounded-lg p-4"
					variant="secondary"
				>
					<View className="gap-1">
						<Text
							accessibilityRole="header"
							className="font-medium text-foreground text-lg"
						>
							Two-factor authentication
						</Text>
						<Text className="text-muted text-sm">{copy.title}</Text>
					</View>

					<TextField isInvalid={error !== null}>
						<Label>{copy.label}</Label>
						<Input
							autoCapitalize="none"
							autoComplete={method === "totp" ? "one-time-code" : "off"}
							autoCorrect={false}
							autoFocus
							keyboardType={method === "totp" ? "number-pad" : "default"}
							onChangeText={setCode}
							onSubmitEditing={submit}
							placeholder={copy.placeholder}
							returnKeyType="go"
							textContentType={method === "totp" ? "oneTimeCode" : "none"}
							value={code}
						/>
						<FieldError
							accessibilityLiveRegion="polite"
							isInvalid={error !== null}
						>
							{error}
						</FieldError>
					</TextField>

					<View className="flex-row items-center gap-3">
						<Checkbox
							accessibilityLabel={TRUST_DEVICE_LABEL}
							isSelected={trustDevice}
							onSelectedChange={setTrustDevice}
						/>
						<Text className="flex-1 text-foreground text-sm">
							{TRUST_DEVICE_LABEL}
						</Text>
					</View>

					<Pressable
						accessibilityRole="button"
						className="self-start active:opacity-70"
						hitSlop={6}
						onPress={switchMethod}
					>
						<Text className="text-accent text-sm underline">
							{copy.switchLabel}
						</Text>
					</Pressable>

					<View className="flex-row justify-end gap-2">
						<Button isDisabled={isSubmitting} onPress={cancel} variant="ghost">
							<Button.Label>Cancel</Button.Label>
						</Button>
						<Button
							accessibilityLabel={isSubmitting ? "Verifying" : "Verify"}
							accessibilityState={{
								busy: isSubmitting,
								disabled: isSubmitting,
							}}
							isDisabled={isSubmitting}
							onPress={submit}
						>
							{isSubmitting ? (
								<Spinner color="default" size="sm" />
							) : (
								<Button.Label>Verify</Button.Label>
							)}
						</Button>
					</View>
				</Surface>
			</KeyboardAvoidingView>
		</Modal>
	);
}
