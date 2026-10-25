"use client";

import {
	formatSftpUsername,
	SFTP_PORT,
	type SftpCredentialDto,
} from "@alchemy/shared/sftp";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { HardDriveUpload, KeyRound, Loader2, ShieldOff } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/copy-button";
import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import { queryKeys } from "@/lib/query-keys";

function PasswordReveal({ password }: { password: string }) {
	return (
		<Alert>
			<KeyRound />
			<AlertTitle>Your new SFTP password</AlertTitle>
			<AlertDescription className="grid gap-2">
				<p>
					Copy it now: it is shown only once. Generating a new one signs out
					every open SFTP session.
				</p>
				<div className="flex items-center gap-1 rounded-md border bg-background px-3 py-2">
					<code className="min-w-0 flex-1 break-all font-mono text-foreground text-sm">
						{password}
					</code>
					<CopyButton label="Copy password" value={password} />
				</div>
			</AlertDescription>
		</Alert>
	);
}

function CredentialDetails({ credential }: { credential: SftpCredentialDto }) {
	if (!(credential.exists && credential.sftpId)) {
		return (
			<p className="text-muted-foreground text-sm">
				You haven't generated a password yet. One password works for every
				server you can access; the username tells servers apart.
			</p>
		);
	}
	return (
		<dl className="grid gap-2 text-sm sm:grid-cols-[9rem_1fr]">
			<dt className="text-muted-foreground">Username</dt>
			<dd className="font-mono">
				{formatSftpUsername(credential.sftpId, "<server>")}
			</dd>
			<dt className="text-muted-foreground">Port</dt>
			<dd className="font-mono">{SFTP_PORT}</dd>
			<dt className="text-muted-foreground">Created</dt>
			<dd>
				{credential.createdAt ? formatDateTime(credential.createdAt) : "—"}
			</dd>
			<dt className="text-muted-foreground">Last used</dt>
			<dd>
				{credential.lastUsedAt ? formatAgo(credential.lastUsedAt) : "Never"}
			</dd>
		</dl>
	);
}

/** Account → SFTP (v4 F9): generate, rotate or revoke the SFTP password. */
export function SftpView() {
	const queryClient = useQueryClient();
	const [password, setPassword] = useState<string | null>(null);
	const [confirmRevoke, setConfirmRevoke] = useState(false);
	const [confirmRotate, setConfirmRotate] = useState(false);
	const query = useQuery({
		queryFn: api.sftp.credential,
		queryKey: queryKeys.sftpCredential,
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status === 404) && count < 2,
	});
	const generate = useMutation({
		mutationFn: api.sftp.generate,
		onError: (error) =>
			toast.error(`Could not generate a password: ${errorMessage(error)}`),
		onSuccess: (result) => {
			queryClient.setQueryData(queryKeys.sftpCredential, result.credential);
			setPassword(result.password);
		},
	});
	const revoke = useMutation({
		mutationFn: api.sftp.revoke,
		onError: (error) => toast.error(`Could not revoke: ${errorMessage(error)}`),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.sftpCredential });
			setPassword(null);
			toast.success("SFTP password revoked. Open sessions were closed.");
		},
	});
	const exists = query.data?.exists ?? false;
	// Rotating breaks saved logins on every server, so it asks first; the
	// first password is one click.
	const onGenerate = useCallback(() => {
		if (exists) {
			setConfirmRotate(true);
		} else {
			generate.mutate();
		}
	}, [exists, generate]);
	const onRotate = useCallback(() => {
		generate.mutate();
		setConfirmRotate(false);
	}, [generate]);
	const openRevoke = useCallback(() => setConfirmRevoke(true), []);
	const onRevokeOpenChange = useCallback((open: boolean) => {
		setConfirmRevoke(open);
	}, []);
	const onRevoke = useCallback(() => {
		revoke.mutate();
		setConfirmRevoke(false);
	}, [revoke]);

	if (query.error instanceof ApiRequestError && query.error.status === 404) {
		return (
			<Alert>
				<HardDriveUpload />
				<AlertTitle>SFTP isn't available yet</AlertTitle>
				<AlertDescription>
					This deployment doesn't offer SFTP access.
				</AlertDescription>
			</Alert>
		);
	}
	return (
		<Card variant="plain">
			<CardHeader>
				<CardTitle>SFTP password</CardTitle>
				<CardDescription>
					Connect with FileZilla, WinSCP or any SFTP client. The host, your
					username and the host key for each server are in its Settings tab.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				{password ? <PasswordReveal password={password} /> : null}
				{query.isPending ? <Skeleton className="h-20" /> : null}
				{query.isError ? (
					<p className="text-muted-foreground text-sm">
						Couldn't load your credential: {errorMessage(query.error)}
					</p>
				) : null}
				{query.data ? <CredentialDetails credential={query.data} /> : null}
			</CardContent>
			<CardFooter className="justify-between gap-2">
				{exists ? (
					<Button
						disabled={revoke.isPending}
						onClick={openRevoke}
						variant="ghost"
					>
						<ShieldOff /> Revoke
					</Button>
				) : (
					<span />
				)}
				<Button
					disabled={generate.isPending || query.isPending}
					onClick={onGenerate}
				>
					{generate.isPending ? (
						<Loader2 className="animate-spin" />
					) : (
						<KeyRound />
					)}
					{exists ? "Generate new password" : "Generate password"}
				</Button>
			</CardFooter>
			<AlertDialog onOpenChange={onRevokeOpenChange} open={confirmRevoke}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Revoke SFTP access?</AlertDialogTitle>
						<AlertDialogDescription>
							Your password stops working on every server and open sessions are
							closed. You can generate a new one any time.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={onRevoke} variant="destructive">
							Revoke
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			<AlertDialog onOpenChange={setConfirmRotate} open={confirmRotate}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Generate a new password?</AlertDialogTitle>
						<AlertDialogDescription>
							Your current password stops working on every server and open SFTP
							sessions are closed. Saved logins in FileZilla or WinSCP will need
							the new password.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={onRotate}>
							Generate new password
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
