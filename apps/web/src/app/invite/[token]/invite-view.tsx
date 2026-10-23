"use client";

import { type GameId, getGame } from "@alchemy/shared/games";
import type { InvitePreview } from "@alchemy/shared/permissions";
import { Button } from "@alchemy/ui/components/button";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	AlertTriangle,
	ArrowRight,
	Ban,
	Check,
	Clock,
	Loader2,
	LogIn,
	MailX,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useState } from "react";
import { toast } from "sonner";

import { GameIcon } from "@/components/game-icon";
import { PermissionChips } from "@/components/panel/settings/permission-picker";
import { ApiRequestError, api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { errorMessage } from "@/lib/errors";
import { type InviteViewState, inviteViewState } from "@/lib/invite";
import { formatAgo } from "@/lib/panel/format";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";

const KNOWN_GAMES = new Set<string>([
	"minecraft-java",
	"minecraft-bedrock",
	"tf2",
	"cs2",
]);

function Frame({ children }: { children: ReactNode }) {
	return (
		<div className="mx-auto flex w-full max-w-lg flex-col px-4 py-16 sm:py-24">
			{children}
		</div>
	);
}

function Notice({
	icon,
	title,
	children,
	action,
}: {
	icon: ReactNode;
	title: string;
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<Frame>
			<div className="flex flex-col items-center gap-4 rounded-xl border px-6 py-12 text-center">
				<span className="flex size-12 items-center justify-center rounded-full border text-muted-foreground">
					{icon}
				</span>
				<h1 className="font-semibold text-xl tracking-[-0.03em]">{title}</h1>
				<div className="max-w-sm text-muted-foreground text-sm">{children}</div>
				{action}
			</div>
		</Frame>
	);
}

function DashboardLink() {
	return (
		<Button
			nativeButton={false}
			render={<Link href={routes.dashboard} />}
			variant="outline"
		>
			Go to dashboard
		</Button>
	);
}

function PreviewCard({
	preview,
	children,
}: {
	preview: InvitePreview;
	children: ReactNode;
}) {
	const game = getGame(preview.gameId);
	return (
		<Frame>
			<p className="label-caps text-center">Invitation</p>
			<div className="mt-4 rounded-xl border">
				<div className="flex items-center gap-3 border-b p-5">
					{KNOWN_GAMES.has(preview.gameId) ? (
						<GameIcon className="size-12" gameId={preview.gameId as GameId} />
					) : null}
					<div className="min-w-0">
						<h1 className="truncate font-semibold text-lg tracking-[-0.03em]">
							{preview.serverName}
						</h1>
						<p className="truncate text-muted-foreground text-xs">
							{game?.name ?? preview.gameId} · invited by {preview.invitedBy}
						</p>
					</div>
				</div>
				<div className="grid gap-3 p-5 text-sm">
					<p className="text-muted-foreground">
						{preview.invitedBy} invited{" "}
						<span className="font-medium text-foreground">{preview.email}</span>{" "}
						to help manage this server. You'll be able to:
					</p>
					<PermissionChips permissions={preview.permissions} />
					<p className="text-muted-foreground text-xs">
						Expires {formatAgo(preview.expiresAt)}. Billing and deleting the
						server stay with the owner.
					</p>
				</div>
				<div className="flex flex-wrap items-center justify-end gap-2 border-t p-4">
					{children}
				</div>
			</div>
		</Frame>
	);
}

function SignedOut({ token }: { token: string }) {
	return (
		<Notice
			action={
				<Button
					nativeButton={false}
					render={<Link href={routes.login(routes.invite(token))} />}
				>
					<LogIn /> Sign in to continue
				</Button>
			}
			icon={<LogIn className="size-5" />}
			title="You've been invited to a server"
		>
			Sign in or create an account with the email address the invitation was
			sent to, then accept it.
		</Notice>
	);
}

function InvalidInvite({ error }: { error: unknown }) {
	const status = error instanceof ApiRequestError ? error.status : 0;
	if (status === 410) {
		return (
			<Notice
				action={<DashboardLink />}
				icon={<Clock className="size-5" />}
				title="This invitation is no longer valid"
			>
				It expired or was revoked. Ask the server owner to send a new one.
			</Notice>
		);
	}
	if (status === 404) {
		return (
			<Notice
				action={<DashboardLink />}
				icon={<MailX className="size-5" />}
				title="Invitation not found"
			>
				The link may be incomplete. Copy the whole link from the message you
				received, or ask the owner for a new one.
			</Notice>
		);
	}
	return (
		<Notice
			action={<DashboardLink />}
			icon={<AlertTriangle className="size-5" />}
			title="Couldn't load the invitation"
		>
			{errorMessage(error)}
		</Notice>
	);
}

function StateNotice({
	state,
	preview,
}: {
	state: Exclude<InviteViewState, "ready" | "wrong_email">;
	preview: InvitePreview;
}) {
	if (state === "accepted") {
		return (
			<Notice
				action={<DashboardLink />}
				icon={<Check className="size-5" />}
				title="Invitation already accepted"
			>
				{preview.serverName} is on your dashboard if you accepted it with this
				account.
			</Notice>
		);
	}
	if (state === "revoked") {
		return (
			<Notice
				action={<DashboardLink />}
				icon={<Ban className="size-5" />}
				title="This invitation was revoked"
			>
				{preview.invitedBy} withdrew the invitation to {preview.serverName}.
			</Notice>
		);
	}
	return (
		<Notice
			action={<DashboardLink />}
			icon={<Clock className="size-5" />}
			title="This invitation has expired"
		>
			Invitations are valid for 7 days. Ask {preview.invitedBy} to invite you
			again.
		</Notice>
	);
}

function AcceptActions({
	token,
	preview,
	state,
}: {
	token: string;
	preview: InvitePreview;
	state: "ready" | "wrong_email";
}) {
	const router = useRouter();
	const queryClient = useQueryClient();
	const [switching, setSwitching] = useState(false);
	const accept = useMutation({
		mutationFn: () => api.invites.accept(token),
		onError: (error) => toast.error(errorMessage(error)),
		onSuccess: ({ serverId }) => {
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			toast.success(`You now have access to ${preview.serverName}`);
			router.push(routes.server(serverId));
		},
	});
	const onAccept = useCallback(() => accept.mutate(), [accept]);
	const switchAccount = useCallback(async () => {
		setSwitching(true);
		try {
			await authClient.signOut();
			router.push(routes.login(routes.invite(token)));
		} catch (error) {
			toast.error(errorMessage(error, "Could not sign out"));
			setSwitching(false);
		}
	}, [router, token]);

	if (state === "wrong_email") {
		return (
			<>
				<p className="mr-auto flex items-start gap-1.5 text-amber-500 text-xs">
					<AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
					This invite was sent to a different email.
				</p>
				<Button disabled={switching} onClick={switchAccount} variant="outline">
					{switching ? <Loader2 className="animate-spin" /> : <LogIn />}
					Switch account
				</Button>
			</>
		);
	}
	return (
		<>
			<Button
				nativeButton={false}
				render={<Link href={routes.dashboard} />}
				variant="ghost"
			>
				Not now
			</Button>
			<Button disabled={accept.isPending} onClick={onAccept}>
				{accept.isPending ? <Loader2 className="animate-spin" /> : null}
				Accept invitation <ArrowRight />
			</Button>
		</>
	);
}

/** /invite/[token]: preview, sign-in redirect and accept (F5). */
export function InviteView({ token }: { token: string }) {
	const { data: session, isPending: sessionPending } = authClient.useSession();
	const signedIn = Boolean(session?.user);
	const preview = useQuery({
		enabled: signedIn,
		queryFn: () => api.invites.preview(token),
		queryKey: ["invite", token],
		retry: false,
	});

	if (sessionPending || (signedIn && preview.isPending)) {
		return (
			<Frame>
				<Skeleton className="h-72 w-full rounded-xl" />
			</Frame>
		);
	}
	if (!signedIn) {
		return <SignedOut token={token} />;
	}
	if (preview.isError || !preview.data) {
		return <InvalidInvite error={preview.error} />;
	}
	const state = inviteViewState(preview.data, session?.user.email);
	if (state !== "ready" && state !== "wrong_email") {
		return <StateNotice preview={preview.data} state={state} />;
	}
	return (
		<PreviewCard preview={preview.data}>
			<AcceptActions preview={preview.data} state={state} token={token} />
		</PreviewCard>
	);
}
