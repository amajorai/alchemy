import type { AccountDeletionStatusDto } from "@alchemy/shared/account-deletion";
import type { ConsentStatusDto } from "@alchemy/shared/legal";
import { openBrowserAsync } from "expo-web-browser";
import {
	Button,
	Input,
	Label,
	Spinner,
	Surface,
	TextField,
	useToast,
} from "heroui-native";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Share, Text, View } from "react-native";

import { api, errorMessage } from "@/lib/api";
import {
	acceptTermsBody,
	accountSettingsUrl,
	canConfirmDeletion,
	consentRequired,
	deletionScheduledMessage,
	exportFileName,
	LEGAL_LINKS,
	parseConsent,
	parseDeletionStatus,
	webAppUrl,
} from "@/lib/v5";

import { ENV } from "../src/env";

/**
 * v5 account data: legal links and re-consent (B6), data export and
 * account deletion (H7; Apple requires in-app account deletion). Every
 * call tolerates pre-v5 APIs: missing routes or fields hide the matching
 * parts instead of failing the screen.
 */

function useOpenUrl() {
	const { toast } = useToast();
	return useCallback(
		async (url: string | null) => {
			if (!url) {
				return;
			}
			try {
				await openBrowserAsync(url);
			} catch (error) {
				toast.show({
					description: errorMessage(error),
					label: "Couldn't open the page",
					variant: "danger",
				});
			}
		},
		[toast]
	);
}

function LegalLink({ label, path }: { label: string; path: string }) {
	const openUrl = useOpenUrl();
	const url = webAppUrl(ENV.EXPO_PUBLIC_WEB_URL, path);
	const open = useCallback(() => openUrl(url), [openUrl, url]);
	if (!url) {
		return <Text className="text-muted text-xs">{label}</Text>;
	}
	return (
		<Pressable
			accessibilityHint="Opens the document in the browser"
			accessibilityRole="link"
			className="active:opacity-70"
			hitSlop={6}
			onPress={open}
		>
			<Text className="text-accent text-xs underline">{label}</Text>
		</Pressable>
	);
}

/** Terms of Service and Privacy Policy links on the web app. */
export function LegalLinks() {
	return (
		<View className="flex-row flex-wrap gap-x-4 gap-y-1">
			{LEGAL_LINKS.map((link) => (
				<LegalLink key={link.path} label={link.label} path={link.path} />
			))}
		</View>
	);
}

/** Prompt to accept updated terms (v5 B6: `account.consent.required`). */
function ConsentCard({
	consent,
	onAccepted,
}: {
	consent: ConsentStatusDto;
	onAccepted: () => void;
}) {
	const { toast } = useToast();
	const [saving, setSaving] = useState(false);
	const accept = useCallback(async () => {
		setSaving(true);
		try {
			await api.acceptTerms(acceptTermsBody(consent).version);
			toast.show({ label: "Thanks, terms accepted", variant: "success" });
			onAccepted();
		} catch (error) {
			toast.show({
				description: errorMessage(error),
				label: "Couldn't save your consent",
				variant: "danger",
			});
		} finally {
			setSaving(false);
		}
	}, [consent, onAccepted, toast]);
	return (
		<View
			accessibilityRole="alert"
			className="gap-2 rounded-md border border-warning/40 p-3"
		>
			<Text className="font-medium text-sm text-warning">
				Our terms have changed
			</Text>
			<Text className="text-muted text-xs">
				Please review and accept the updated Terms of Service and Privacy Policy
				(version {consent.currentVersion}). Until then you can manage your
				servers, but not create or pay for new ones.
			</Text>
			<LegalLinks />
			<Button isDisabled={saving} onPress={accept} size="sm" variant="primary">
				{saving ? (
					<Spinner color="default" size="sm" />
				) : (
					<Button.Label>I accept the updated terms</Button.Label>
				)}
			</Button>
		</View>
	);
}

/** Shares `GET /api/account/export` through the system share sheet. */
function ExportButton({ userId }: { userId: string }) {
	const { toast } = useToast();
	const [exporting, setExporting] = useState(false);
	const exportData = useCallback(async () => {
		setExporting(true);
		try {
			const json = await api.exportAccount();
			await Share.share({ message: json, title: exportFileName(userId) });
		} catch (error) {
			toast.show({
				description: errorMessage(error),
				label: "Couldn't export your data",
				variant: "danger",
			});
		} finally {
			setExporting(false);
		}
	}, [toast, userId]);
	return (
		<Button
			accessibilityHint="Downloads your account data as JSON and opens the share sheet"
			isDisabled={exporting}
			onPress={exportData}
			variant="secondary"
		>
			{exporting ? (
				<Spinner color="default" size="sm" />
			) : (
				<Button.Label>Export my data</Button.Label>
			)}
		</Button>
	);
}

function ScheduledDeletion({
	onChanged,
	status,
}: {
	onChanged: (status: AccountDeletionStatusDto | null) => void;
	status: AccountDeletionStatusDto;
}) {
	const { toast } = useToast();
	const [canceling, setCanceling] = useState(false);
	const cancel = useCallback(async () => {
		setCanceling(true);
		try {
			const next = parseDeletionStatus(await api.cancelAccountDeletion());
			onChanged(next);
			toast.show({ label: "Deletion canceled", variant: "success" });
		} catch (error) {
			toast.show({
				description: errorMessage(error),
				label: "Couldn't cancel the deletion",
				variant: "danger",
			});
		} finally {
			setCanceling(false);
		}
	}, [onChanged, toast]);
	return (
		<View
			accessibilityRole="alert"
			className="gap-2 rounded-md border border-danger/40 p-3"
		>
			<Text className="font-medium text-danger text-sm">
				Account deletion scheduled
			</Text>
			<Text className="text-muted text-xs">
				{deletionScheduledMessage(status)}
			</Text>
			<Button
				isDisabled={canceling}
				onPress={cancel}
				size="sm"
				variant="secondary"
			>
				{canceling ? (
					<Spinner color="default" size="sm" />
				) : (
					<Button.Label>Cancel deletion</Button.Label>
				)}
			</Button>
		</View>
	);
}

function DeleteAccountForm({
	email,
	onScheduled,
}: {
	email: string;
	onScheduled: (status: AccountDeletionStatusDto | null) => void;
}) {
	const { toast } = useToast();
	const openUrl = useOpenUrl();
	const [open, setOpen] = useState(false);
	const [typed, setTyped] = useState("");
	const [deleting, setDeleting] = useState(false);
	const webUrl = accountSettingsUrl(ENV.EXPO_PUBLIC_WEB_URL);
	const confirmed = canConfirmDeletion(typed, email);

	const toggle = useCallback(() => {
		setOpen((value) => !value);
		setTyped("");
	}, []);
	const openWeb = useCallback(() => openUrl(webUrl), [openUrl, webUrl]);
	const remove = useCallback(async () => {
		if (!confirmed) {
			return;
		}
		setDeleting(true);
		try {
			const status = await api.requestAccountDeletion(typed.trim());
			onScheduled(parseDeletionStatus(status));
			setOpen(false);
			toast.show({ label: "Account deletion scheduled", variant: "success" });
		} catch (error) {
			toast.show({
				description: errorMessage(error),
				label: "Couldn't delete your account",
				variant: "danger",
			});
		} finally {
			setDeleting(false);
		}
	}, [confirmed, onScheduled, toast, typed]);

	if (!open) {
		return (
			<View className="gap-2">
				<Button onPress={toggle} variant="danger-soft">
					<Button.Label>Delete account</Button.Label>
				</Button>
				{webUrl ? (
					<Pressable
						accessibilityRole="link"
						className="self-start active:opacity-70"
						hitSlop={6}
						onPress={openWeb}
					>
						<Text className="text-muted text-xs underline">
							Or manage your account on the web
						</Text>
					</Pressable>
				) : null}
			</View>
		);
	}

	return (
		<View className="gap-3 rounded-md border border-danger/40 p-3">
			<Text className="font-medium text-danger text-sm">
				Delete your account
			</Text>
			<Text className="text-muted text-xs">
				Every server you own is destroyed right away, including its files and
				backups, and its subscription is canceled. Your account and data are
				deleted after a grace period, during which you can still sign in, export
				your data or cancel. Download anything you want to keep first.
			</Text>
			<TextField>
				<Label>Type {email} to confirm</Label>
				<Input
					accessibilityLabel="Confirm your email address"
					autoCapitalize="none"
					autoComplete="off"
					autoCorrect={false}
					keyboardType="email-address"
					onChangeText={setTyped}
					placeholder={email}
					value={typed}
				/>
			</TextField>
			<View className="flex-row flex-wrap gap-2">
				<Button
					isDisabled={!confirmed || deleting}
					onPress={remove}
					size="sm"
					variant="danger"
				>
					{deleting ? (
						<Spinner color="default" size="sm" />
					) : (
						<Button.Label>Delete my account</Button.Label>
					)}
				</Button>
				<Button onPress={toggle} size="sm" variant="secondary">
					<Button.Label>Keep my account</Button.Label>
				</Button>
			</View>
		</View>
	);
}

/** Consent, export and deletion for the signed-in user. */
export function AccountData({
	email,
	userId,
}: {
	email: string;
	userId: string;
}) {
	const [consent, setConsent] = useState<ConsentStatusDto | null>(null);
	const [deletion, setDeletion] = useState<AccountDeletionStatusDto | null>(
		null
	);

	const load = useCallback(async (signal?: AbortSignal) => {
		const [account, status] = await Promise.allSettled([
			api.getAccount(signal),
			api.getAccountDeletion(signal),
		]);
		if (signal?.aborted) {
			return;
		}
		setConsent(
			account.status === "fulfilled" ? parseConsent(account.value) : null
		);
		setDeletion(
			status.status === "fulfilled" ? parseDeletionStatus(status.value) : null
		);
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		load(controller.signal);
		return () => controller.abort();
	}, [load]);

	const reload = useCallback(() => {
		load();
	}, [load]);

	// A body this build can't parse: read the status again instead of guessing.
	const onDeletionChanged = useCallback(
		(status: AccountDeletionStatusDto | null) => {
			if (status) {
				setDeletion(status);
			} else {
				reload();
			}
		},
		[reload]
	);

	const scheduled = deletion?.state === "scheduled";

	return (
		<Surface className="gap-3 rounded-lg p-4" variant="secondary">
			<Text className="font-semibold text-foreground">Your data</Text>
			{consent && consentRequired(consent) ? (
				<ConsentCard consent={consent} onAccepted={reload} />
			) : null}
			{scheduled && deletion ? (
				<ScheduledDeletion onChanged={onDeletionChanged} status={deletion} />
			) : null}
			<ExportButton userId={userId} />
			{scheduled ? null : (
				<DeleteAccountForm email={email} onScheduled={onDeletionChanged} />
			)}
			<LegalLinks />
		</Surface>
	);
}
