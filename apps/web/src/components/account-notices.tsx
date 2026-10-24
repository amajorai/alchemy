"use client";

import { LEGAL_DOCUMENT_LIST, LEGAL_VERSION } from "@alchemy/shared/legal";
import {
	AlertDialog,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import {
	CONSENT_BANNER_TEXT,
	consentNotice,
	consentPromptKind,
	deletionBannerText,
	scheduledDeletion,
} from "@/lib/account-data";
import { api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { errorMessage } from "@/lib/errors";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { useAccount } from "@/lib/use-billing";

/**
 * Account-wide notices for signed-in users: the re-consent dialog when the
 * legal version changed or was never accepted (v5 B6), and a banner while
 * the account is scheduled for deletion (v5 H7). The consent dialog can be
 * dismissed for the session (a banner stays) and never shows on the legal,
 * data export/deletion or support pages, so the user can always stop or
 * delete servers and leave. The API still gates create and pay on consent.
 */
export function AccountNotices() {
	const { data: session } = authClient.useSession();
	const account = useAccount(Boolean(session));
	const pathname = usePathname();
	const [dismissed, setDismissed] = useState(false);
	const dismiss = useCallback(() => setDismissed(true), []);
	const reopen = useCallback(() => setDismissed(false), []);
	if (!(session && account.data)) {
		return null;
	}
	const deletion = scheduledDeletion(account.data);
	const notice = deletion
		? null
		: consentNotice({ account: account.data, dismissed, pathname });
	return (
		<>
			{deletion ? <DeletionBanner text={deletionBannerText(deletion)} /> : null}
			{notice === "banner" ? <ConsentBanner onReview={reopen} /> : null}
			{notice === "dialog" ? (
				<ConsentDialog
					kind={consentPromptKind(account.data)}
					onDismiss={dismiss}
				/>
			) : null}
		</>
	);
}

function ConsentBanner({ onReview }: { onReview: () => void }) {
	return (
		<div className="border-b bg-muted/40" role="status">
			<div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs sm:px-6">
				<TriangleAlert aria-hidden className="size-3.5 shrink-0" />
				<span className="min-w-0 flex-1">
					<span className="font-medium">Updated terms.</span>{" "}
					{CONSENT_BANNER_TEXT}
				</span>
				<Link
					className="font-medium underline underline-offset-2"
					href={routes.legal("terms")}
				>
					Read the terms
				</Link>
				<button
					className="font-medium underline underline-offset-2"
					onClick={onReview}
					type="button"
				>
					Review and accept
				</button>
			</div>
		</div>
	);
}

function DeletionBanner({ text }: { text: string }) {
	return (
		<div
			className="border-destructive/40 border-b bg-destructive/10 text-destructive"
			role="status"
		>
			<div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs sm:px-6">
				<TriangleAlert aria-hidden className="size-3.5 shrink-0" />
				<span className="min-w-0 flex-1">
					<span className="font-medium">Account deletion scheduled.</span>{" "}
					{text}
				</span>
				<Link
					className="font-medium underline underline-offset-2"
					href={routes.accountData}
				>
					Cancel deletion
				</Link>
			</div>
		</div>
	);
}

function ConsentDialog({
	kind,
	onDismiss,
}: {
	kind: "updated" | "first";
	onDismiss: () => void;
}) {
	const id = useId();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [checked, setChecked] = useState(false);
	const accept = useMutation({
		mutationFn: () => api.account.acceptTerms({ version: LEGAL_VERSION }),
		onError: (error) =>
			toast.error(`Could not save your consent: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.setQueryData(queryKeys.account, next);
			toast.success("Thanks. You're all set.");
		},
	});
	const onAccept = useCallback(() => accept.mutate(), [accept]);
	const signOut = useCallback(() => {
		authClient.signOut({
			fetchOptions: {
				onSuccess: () => {
					queryClient.clear();
					router.push(routes.home);
				},
			},
		});
	}, [queryClient, router]);
	// Dismissing only defers: creating or paying still needs consent (403
	// consent_required), and a banner stays until the user accepts.
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || accept.isPending)) {
				onDismiss();
			}
		},
		[accept.isPending, onDismiss]
	);
	return (
		<AlertDialog onOpenChange={onOpenChange} open>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>
						{kind === "updated"
							? "We've updated our terms"
							: "Please review our terms"}
					</AlertDialogTitle>
					<AlertDialogDescription render={<div />}>
						<p>
							To keep creating and paying for servers, accept the current
							version ({LEGAL_VERSION}) of:
						</p>
						<ul className="mt-2 list-disc space-y-0.5 pl-4 text-left">
							{LEGAL_DOCUMENT_LIST.map((doc) => (
								<li key={doc.id}>
									<a
										className="underline underline-offset-2 hover:text-foreground"
										href={doc.path}
										rel="noopener"
										target="_blank"
									>
										{doc.title}
									</a>
								</li>
							))}
						</ul>
					</AlertDialogDescription>
				</AlertDialogHeader>
				<div className="flex items-start gap-2.5">
					<Checkbox
						checked={checked}
						className="mt-0.5"
						id={id}
						onCheckedChange={setChecked}
					/>
					<label className="text-xs leading-relaxed" htmlFor={id}>
						I agree to the Terms of Service and Acceptable Use Policy, and I
						have read the Privacy Policy and Refund Policy.
					</label>
				</div>
				<p className="text-muted-foreground text-xs">
					Don't want to accept?{" "}
					<Link
						className="underline underline-offset-2 hover:text-foreground"
						href={routes.accountData}
						onClick={onDismiss}
					>
						Manage or delete my account
					</Link>
					. You can still stop or delete servers without accepting.
				</p>
				<AlertDialogFooter>
					<Button onClick={signOut} variant="ghost">
						Sign out
					</Button>
					<Button
						disabled={accept.isPending}
						onClick={onDismiss}
						variant="ghost"
					>
						Not now
					</Button>
					<Button disabled={!checked || accept.isPending} onClick={onAccept}>
						{accept.isPending ? <Loader2 className="animate-spin" /> : null}
						Accept and continue
					</Button>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
