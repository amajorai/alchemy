"use client";

import { TWO_FACTOR_ISSUER } from "@alchemy/shared/account-security";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@alchemy/ui/components/dialog";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import {
	backupCodesRemainingLabel,
	formatTotpSecret,
	LOW_BACKUP_CODES,
	parseTwoFactorCode,
	totpSecretFromUri,
} from "@/lib/account-security";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage } from "@/lib/auth-form";
import { qrSvg } from "@/lib/qr";
import { queryKeys } from "@/lib/query-keys";
import { useAccount } from "@/lib/use-billing";

import { BackupCodes } from "./backup-codes";

type PasswordAction = "disable" | "enable" | "regenerate";

type Flow =
	| { step: "closed" }
	| { action: PasswordAction; step: "password" }
	| { backupCodes: string[]; step: "scan"; totpURI: string }
	| { backupCodes: string[]; reason: "enabled" | "regenerated"; step: "codes" };

const PASSWORD_COPY: Record<
	PasswordAction,
	{ confirm: string; description: string; title: string }
> = {
	disable: {
		confirm: "Turn off",
		description:
			"Signing in will only need your password. Your backup codes stop working.",
		title: "Turn off two-factor authentication?",
	},
	enable: {
		confirm: "Continue",
		description:
			"Confirm your password to set up an authenticator app such as 1Password, Google Authenticator or Authy.",
		title: "Turn on two-factor authentication",
	},
	regenerate: {
		confirm: "Generate new codes",
		description:
			"Your current backup codes stop working and you get a new set.",
		title: "Generate new backup codes?",
	},
};

/** Field + inline error, wired with `aria-describedby`. */
function DialogField({
	id,
	label,
	error,
	children,
	hint,
}: {
	id: string;
	label: string;
	error: string | null;
	hint?: string;
	children: React.ReactNode;
}) {
	return (
		<div className="grid gap-2">
			<Label htmlFor={id}>{label}</Label>
			{children}
			{hint ? (
				<p className="text-muted-foreground text-xs" id={`${id}-hint`}>
					{hint}
				</p>
			) : null}
			{error ? (
				<p className="text-destructive text-xs" id={`${id}-error`} role="alert">
					{error}
				</p>
			) : null}
		</div>
	);
}

function describedBy(id: string, error: string | null, hint?: boolean) {
	return (
		[hint ? `${id}-hint` : null, error ? `${id}-error` : null]
			.filter(Boolean)
			.join(" ") || undefined
	);
}

function PasswordStep({
	action,
	onDone,
	onCancel,
}: {
	action: PasswordAction;
	onDone: (flow: Flow) => void;
	onCancel: () => void;
}) {
	const id = useId();
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const copy = PASSWORD_COPY[action];
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setPassword(event.target.value),
		[]
	);
	const onSubmit = useCallback(
		async (event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			if (!password) {
				setError("Enter your password");
				return;
			}
			setPending(true);
			setError(null);
			try {
				if (action === "enable") {
					const { data, error: apiError } = await authClient.twoFactor.enable({
						password,
					});
					if (apiError || !data || !("totpURI" in data)) {
						setError(authErrorMessage(apiError, "Wrong password"));
						return;
					}
					onDone({
						backupCodes: data.backupCodes,
						step: "scan",
						totpURI: data.totpURI,
					});
				} else if (action === "disable") {
					const { error: apiError } = await authClient.twoFactor.disable({
						password,
					});
					if (apiError) {
						setError(authErrorMessage(apiError, "Wrong password"));
						return;
					}
					toast.success("Two-factor authentication is off");
					onDone({ step: "closed" });
				} else {
					const { data, error: apiError } =
						await authClient.twoFactor.generateBackupCodes({ password });
					if (apiError || !data) {
						setError(authErrorMessage(apiError, "Wrong password"));
						return;
					}
					onDone({
						backupCodes: data.backupCodes,
						reason: "regenerated",
						step: "codes",
					});
				}
			} finally {
				setPending(false);
			}
		},
		[action, onDone, password]
	);
	return (
		<form className="grid gap-4" noValidate onSubmit={onSubmit}>
			<DialogHeader>
				<DialogTitle>{copy.title}</DialogTitle>
				<DialogDescription>{copy.description}</DialogDescription>
			</DialogHeader>
			<DialogField error={error} id={id} label="Password">
				<Input
					aria-describedby={describedBy(id, error)}
					aria-invalid={error ? true : undefined}
					autoComplete="current-password"
					id={id}
					onChange={onChange}
					type="password"
					value={password}
				/>
			</DialogField>
			<DialogFooter>
				<Button onClick={onCancel} type="button" variant="ghost">
					Cancel
				</Button>
				<Button
					disabled={pending}
					type="submit"
					variant={action === "disable" ? "destructive" : "default"}
				>
					{pending ? <Loader2 className="animate-spin" /> : null}
					{copy.confirm}
				</Button>
			</DialogFooter>
		</form>
	);
}

function TotpQr({ uri }: { uri: string }) {
	const qr = useMemo(() => qrSvg(uri), [uri]);
	const titleId = useId();
	return (
		<svg
			aria-labelledby={titleId}
			className="size-44 rounded-lg"
			role="img"
			shapeRendering="crispEdges"
			viewBox={`0 0 ${qr.size} ${qr.size}`}
		>
			<title id={titleId}>
				QR code to add {TWO_FACTOR_ISSUER} to your authenticator app
			</title>
			{/* Scanners need dark modules on a light field, even in dark mode. */}
			<rect fill="#fff" height={qr.size} width={qr.size} />
			<path d={qr.path} fill="#000" />
		</svg>
	);
}

function ScanStep({
	totpURI,
	backupCodes,
	onDone,
	onCancel,
}: {
	totpURI: string;
	backupCodes: string[];
	onDone: (flow: Flow) => void;
	onCancel: () => void;
}) {
	const id = useId();
	const [code, setCode] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const secret = totpSecretFromUri(totpURI);
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setCode(event.target.value),
		[]
	);
	const onSubmit = useCallback(
		async (event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			const parsed = parseTwoFactorCode("totp", code);
			if (!parsed.ok) {
				setError(parsed.error);
				return;
			}
			setPending(true);
			setError(null);
			try {
				const { error: apiError } = await authClient.twoFactor.verifyTotp({
					code: parsed.code,
				});
				if (apiError) {
					setError(
						authErrorMessage(
							apiError,
							"That code didn't work. Check the time on your phone and try again."
						)
					);
					return;
				}
				onDone({ backupCodes, reason: "enabled", step: "codes" });
			} finally {
				setPending(false);
			}
		},
		[backupCodes, code, onDone]
	);
	return (
		<form className="grid gap-4" noValidate onSubmit={onSubmit}>
			<DialogHeader>
				<DialogTitle>Scan the QR code</DialogTitle>
				<DialogDescription>
					Scan it with your authenticator app, then enter the 6-digit code it
					shows.
				</DialogDescription>
			</DialogHeader>
			<div className="flex flex-col items-center gap-3">
				<TotpQr uri={totpURI} />
				{secret ? (
					<details className="w-full text-center text-muted-foreground text-xs">
						<summary className="cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
							Can't scan it? Enter this key instead
						</summary>
						<code className="mt-2 block break-all font-mono text-foreground text-sm">
							{formatTotpSecret(secret)}
						</code>
					</details>
				) : null}
			</div>
			<DialogField
				error={error}
				hint="The code changes every 30 seconds."
				id={id}
				label="Authentication code"
			>
				<Input
					aria-describedby={describedBy(id, error, true)}
					aria-invalid={error ? true : undefined}
					autoComplete="one-time-code"
					id={id}
					inputMode="numeric"
					onChange={onChange}
					value={code}
				/>
			</DialogField>
			<DialogFooter>
				<Button onClick={onCancel} type="button" variant="ghost">
					Cancel
				</Button>
				<Button disabled={pending} type="submit">
					{pending ? <Loader2 className="animate-spin" /> : null}
					Verify and turn on
				</Button>
			</DialogFooter>
		</form>
	);
}

/**
 * Account → Security → Two-factor authentication (v6 L8): enable with an
 * authenticator app (password, QR, verify, backup codes once), disable,
 * and regenerate backup codes.
 */
export function TwoFactorCard() {
	const account = useAccount();
	const queryClient = useQueryClient();
	const [flow, setFlow] = useState<Flow>({ step: "closed" });
	const security = account.data?.security;
	const email = account.data?.user.email ?? "";

	const close = useCallback(() => {
		setFlow({ step: "closed" });
		queryClient.invalidateQueries({ queryKey: queryKeys.account });
	}, [queryClient]);
	// The backup codes are shown once: on the codes step Escape, outside
	// presses and the X button must not close the dialog and lose them.
	// "I saved my codes" (which calls `close` directly) is the only way out.
	const isCodesStep = flow.step === "codes";
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || isCodesStep)) {
				close();
			}
		},
		[close, isCodesStep]
	);
	const onFlow = useCallback(
		(next: Flow) => {
			if (next.step === "closed") {
				close();
				return;
			}
			if (next.step === "codes" && next.reason === "enabled") {
				toast.success("Two-factor authentication is on");
				queryClient.invalidateQueries({ queryKey: queryKeys.account });
			}
			setFlow(next);
		},
		[close, queryClient]
	);
	const startEnable = useCallback(
		() => setFlow({ action: "enable", step: "password" }),
		[]
	);
	const startDisable = useCallback(
		() => setFlow({ action: "disable", step: "password" }),
		[]
	);
	const startRegenerate = useCallback(
		() => setFlow({ action: "regenerate", step: "password" }),
		[]
	);

	let body: React.ReactNode;
	if (account.isPending) {
		body = <Skeleton className="h-12" />;
	} else if (!security) {
		body = (
			<p className="text-muted-foreground text-sm">
				Two-factor authentication needs a newer control plane. Ask your operator
				to update the API.
			</p>
		);
	} else if (security.twoFactorEnabled) {
		const remaining = security.backupCodesRemaining;
		const low = remaining !== null && remaining <= LOW_BACKUP_CODES;
		body = (
			<div className="grid gap-3">
				<div className="flex flex-wrap items-center gap-2 text-sm">
					<Badge variant="secondary">
						<ShieldCheck /> On
					</Badge>
					<span className="text-muted-foreground">
						Authenticator app · {backupCodesRemainingLabel(remaining)}
					</span>
				</div>
				{low ? (
					<Alert>
						<ShieldAlert />
						<AlertTitle>Running low on backup codes</AlertTitle>
						<AlertDescription>
							Generate a new set so you can still sign in if you lose your
							phone.
						</AlertDescription>
					</Alert>
				) : null}
			</div>
		);
	} else {
		body = (
			<div className="flex flex-wrap items-center gap-2 text-sm">
				<Badge variant="outline">
					<ShieldOff /> Off
				</Badge>
				<span className="text-muted-foreground">
					Add a code from your phone to every sign-in.
				</span>
			</div>
		);
	}

	let footer: React.ReactNode = null;
	if (security?.twoFactorEnabled) {
		footer = (
			<CardFooter className="justify-between gap-2">
				<Button onClick={startDisable} variant="ghost">
					<ShieldOff /> Turn off
				</Button>
				<Button onClick={startRegenerate} variant="outline">
					Generate new backup codes
				</Button>
			</CardFooter>
		);
	} else if (security) {
		footer = (
			<CardFooter className="justify-end">
				<Button onClick={startEnable}>
					<ShieldCheck /> Turn on two-factor
				</Button>
			</CardFooter>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Two-factor authentication</CardTitle>
				<CardDescription>
					Protect your account with a code from an authenticator app. API keys
					keep working: they are created from a signed-in session.
				</CardDescription>
			</CardHeader>
			<CardContent className="py-4">{body}</CardContent>
			{footer}
			<Dialog
				disablePointerDismissal={isCodesStep}
				onOpenChange={onOpenChange}
				open={flow.step !== "closed"}
			>
				<DialogContent
					className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
					showCloseButton={!isCodesStep}
				>
					{flow.step === "password" ? (
						<PasswordStep
							action={flow.action}
							key={flow.action}
							onCancel={close}
							onDone={onFlow}
						/>
					) : null}
					{flow.step === "scan" ? (
						<ScanStep
							backupCodes={flow.backupCodes}
							onCancel={close}
							onDone={onFlow}
							totpURI={flow.totpURI}
						/>
					) : null}
					{flow.step === "codes" ? (
						<div className="grid gap-4">
							<DialogHeader>
								<DialogTitle>
									{flow.reason === "enabled"
										? "Two-factor authentication is on"
										: "New backup codes"}
								</DialogTitle>
								<DialogDescription>
									{flow.reason === "enabled"
										? "Next time you sign in, enter a code from your authenticator app."
										: "Your old backup codes no longer work."}
								</DialogDescription>
							</DialogHeader>
							<BackupCodes
								autoFocusCopy
								codes={flow.backupCodes}
								email={email}
							/>
							<DialogFooter>
								<Button onClick={close}>I saved my codes</Button>
							</DialogFooter>
						</div>
					) : null}
				</DialogContent>
			</Dialog>
		</Card>
	);
}
