"use client";

import { ACCOUNT_DELETION_GRACE_DAYS } from "@alchemy/shared/account-deletion";
import type { AccountDto } from "@alchemy/shared/api";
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
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Textarea } from "@alchemy/ui/components/textarea";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";
import {
	deletionBannerText,
	deletionConfirmed,
	exportFileName,
	gracePeriodText,
	scheduledDeletion,
} from "@/lib/account-data";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/panel/format";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { useAccount } from "@/lib/use-billing";

function downloadJson(data: unknown, fileName: string): void {
	const blob = new Blob([JSON.stringify(data, null, 2)], {
		type: "application/json",
	});
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	document.body.append(link);
	link.click();
	link.remove();
	URL.revokeObjectURL(url);
}

/** v5 H7: download everything stored about the account as JSON. */
function ExportCard({ userId }: { userId: string }) {
	const exportData = useMutation({
		mutationFn: api.account.export,
		onError: (error) => toast.error(`Export failed: ${errorMessage(error)}`),
		onSuccess: (data) => {
			downloadJson(data, exportFileName(userId));
			toast.success("Your data export was downloaded");
		},
	});
	const onExport = useCallback(() => exportData.mutate(), [exportData]);
	return (
		<Card variant="plain">
			<CardHeader>
				<CardTitle>Export your data</CardTitle>
				<CardDescription>
					A JSON file with your account, servers and their settings,
					memberships, activity, API keys and notification channels (secrets
					masked), billing records and trial status.
				</CardDescription>
			</CardHeader>
			<CardFooter>
				<Button
					disabled={exportData.isPending}
					onClick={onExport}
					variant="outline"
				>
					{exportData.isPending ? (
						<Loader2 className="animate-spin" />
					) : (
						<Download />
					)}
					Download JSON
				</Button>
			</CardFooter>
		</Card>
	);
}

function ScheduledDeletionCard({ account }: { account: AccountDto }) {
	const queryClient = useQueryClient();
	const status = scheduledDeletion(account);
	const cancel = useMutation({
		mutationFn: api.account.cancelDeletion,
		onError: (error) =>
			toast.error(`Could not cancel the deletion: ${errorMessage(error)}`),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: queryKeys.account });
			toast.success("Account deletion canceled");
		},
	});
	const onCancel = useCallback(() => cancel.mutate(), [cancel]);
	if (!status) {
		return null;
	}
	return (
		<Card className="border-destructive/30">
			<CardHeader>
				<CardTitle className="text-destructive">
					Deletion scheduled
					{status.purgeAt ? ` for ${formatDateTime(status.purgeAt)}` : ""}
				</CardTitle>
				<CardDescription>{deletionBannerText(status)}</CardDescription>
			</CardHeader>
			<CardFooter>
				<Button disabled={cancel.isPending} onClick={onCancel}>
					{cancel.isPending ? (
						<Loader2 className="animate-spin" />
					) : (
						<RotateCcw />
					)}
					Cancel deletion
				</Button>
			</CardFooter>
		</Card>
	);
}

/** v5 H7: delete the account with a typed email confirmation. */
function DeleteAccountCard({ email }: { email: string }) {
	const queryClient = useQueryClient();
	const inputId = useId();
	const reasonId = useId();
	const [open, setOpen] = useState(false);
	const [typed, setTyped] = useState("");
	const [reason, setReason] = useState("");
	const matches = deletionConfirmed(typed, email);
	const request = useMutation({
		mutationFn: () =>
			api.account.requestDeletion({
				confirmEmail: typed.trim(),
				...(reason.trim() ? { reason: reason.trim() } : {}),
			}),
		onError: (error) =>
			toast.error(`Could not delete the account: ${errorMessage(error)}`),
		onSuccess: async () => {
			setOpen(false);
			setTyped("");
			await queryClient.invalidateQueries({ queryKey: queryKeys.account });
			queryClient.invalidateQueries({ queryKey: queryKeys.servers });
			toast.success("Account deletion scheduled");
		},
	});
	const onOpenChange = useCallback(
		(next: boolean) => {
			if (!request.isPending) {
				setOpen(next);
				setTyped("");
			}
		},
		[request.isPending]
	);
	const openDialog = useCallback(() => setOpen(true), []);
	const onTyped = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setTyped(event.target.value),
		[]
	);
	const onReason = useCallback(
		(event: React.ChangeEvent<HTMLTextAreaElement>) =>
			setReason(event.target.value),
		[]
	);
	const onSubmit = useCallback(
		(event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			if (matches && !request.isPending) {
				request.mutate();
			}
		},
		[matches, request]
	);
	return (
		<Card className="border-destructive/30">
			<CardHeader>
				<CardTitle className="text-destructive">Danger zone</CardTitle>
				<CardDescription>
					Deleting your account removes every server you own right away
					(including volumes and backups) and cancels their subscriptions.{" "}
					{gracePeriodText()}
				</CardDescription>
			</CardHeader>
			<CardContent className="py-2">
				<p className="text-muted-foreground text-xs">
					Export your data first if you want to keep a copy.
				</p>
			</CardContent>
			<CardFooter>
				<Button onClick={openDialog} variant="destructive">
					<Trash2 /> Delete account
				</Button>
			</CardFooter>
			<AlertDialog onOpenChange={onOpenChange} open={open}>
				<AlertDialogContent>
					<form className="grid gap-4" onSubmit={onSubmit}>
						<AlertDialogHeader>
							<AlertDialogTitle>Delete your account?</AlertDialogTitle>
							<AlertDialogDescription render={<div />}>
								<ul className="list-disc space-y-1 pl-4 text-left">
									<li>
										All servers you own are destroyed now, with their files,
										worlds and backups.
									</li>
									<li>Their subscriptions are canceled.</li>
									<li>
										Memberships, invites, API keys, notification channels and
										your SFTP credential are removed.
									</li>
									<li>
										Your remaining data is purged after{" "}
										{ACCOUNT_DELETION_GRACE_DAYS} days. You can cancel until
										then, but deleted servers are not restored.
									</li>
								</ul>
							</AlertDialogDescription>
						</AlertDialogHeader>
						<div className="grid gap-1.5">
							<Label htmlFor={inputId}>
								Type your email <span className="font-semibold">{email}</span>{" "}
								to confirm
							</Label>
							<Input
								autoCapitalize="off"
								autoComplete="off"
								autoCorrect="off"
								autoFocus
								id={inputId}
								onChange={onTyped}
								spellCheck={false}
								type="email"
								value={typed}
							/>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor={reasonId}>Why are you leaving? (optional)</Label>
							<Textarea
								id={reasonId}
								maxLength={1000}
								onChange={onReason}
								rows={2}
								value={reason}
							/>
						</div>
						<AlertDialogFooter>
							<AlertDialogCancel disabled={request.isPending} type="button">
								Cancel
							</AlertDialogCancel>
							<AlertDialogAction
								disabled={!matches || request.isPending}
								type="submit"
								variant="destructive"
							>
								{request.isPending ? (
									<Loader2 className="animate-spin" />
								) : null}
								Delete account
							</AlertDialogAction>
						</AlertDialogFooter>
					</form>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}

/** Account → Data: export and deletion (v5 H7). */
export function AccountDataView() {
	const account = useAccount();
	if (account.isPending) {
		return <Loader2 aria-label="Loading" className="animate-spin" />;
	}
	if (!account.data) {
		return (
			<p className="text-muted-foreground text-sm">
				Account data is not available on this server version. Contact{" "}
				<a className="underline" href={routes.support as string}>
					support
				</a>{" "}
				to export or delete your data.
			</p>
		);
	}
	const scheduled = scheduledDeletion(account.data) !== null;
	return (
		<div className="grid gap-4">
			<ScheduledDeletionCard account={account.data} />
			<ExportCard userId={account.data.user.id} />
			{scheduled ? null : <DeleteAccountCard email={account.data.user.email} />}
		</div>
	);
}
