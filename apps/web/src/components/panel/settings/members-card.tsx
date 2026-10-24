"use client";

import {
	type CreateInviteResponse,
	type GrantablePermission,
	type InviteDto,
	MAX_MEMBERS_PER_SERVER,
	type MemberDto,
	SELF_MEMBER_ID,
} from "@alchemy/shared/permissions";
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
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Link2,
	Loader2,
	LogOut,
	Mail,
	ShieldCheck,
	Trash2,
	UserPlus,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/copy-button";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { INVITE_PRESETS, permissionsChanged } from "@/lib/panel/access";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import { panelKeys } from "@/lib/panel/queries";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";

import { usePanel } from "../panel-context";
import { PermissionChips, PermissionPicker } from "./permission-picker";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_PERMISSIONS: GrantablePermission[] = [
	...(INVITE_PRESETS[0]?.permissions ?? ["console.read"]),
];

function initialOf(name: string, email: string): string {
	return (name.trim()[0] ?? email[0] ?? "?").toUpperCase();
}

function MemberAvatar({ member }: { member: MemberDto }) {
	if (member.image) {
		return (
			// biome-ignore lint/performance/noImgElement: user avatars come from arbitrary OAuth hosts not configured for next/image.
			<img
				alt=""
				className="size-8 shrink-0 rounded-full border object-cover"
				height={32}
				src={member.image}
				width={32}
			/>
		);
	}
	return (
		<span
			aria-hidden
			className="flex size-8 shrink-0 items-center justify-center rounded-full border font-medium text-xs"
		>
			{initialOf(member.name, member.email)}
		</span>
	);
}

function EditMemberDialog({
	member,
	onClose,
}: {
	member: MemberDto | null;
	onClose: () => void;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const [permissions, setPermissions] = useState<GrantablePermission[]>(
		member?.permissions ?? []
	);
	const mutation = useMutation({
		mutationFn: () =>
			api.members.update(server.id, member?.id ?? "", permissions),
		onError: (error) =>
			toast.error(`Could not update permissions: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.invalidateQueries({ queryKey: panelKeys.members(server.id) });
			toast.success(`Updated ${next.name}'s permissions`);
			onClose();
		},
	});
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || mutation.isPending)) {
				onClose();
			}
		},
		[mutation.isPending, onClose]
	);
	const save = useCallback(() => mutation.mutate(), [mutation]);
	const changed =
		member !== null && permissionsChanged(member.permissions, permissions);
	return (
		<Dialog onOpenChange={onOpenChange} open={member !== null}>
			<DialogContent className="sm:max-w-xl">
				<DialogHeader>
					<DialogTitle>Permissions for {member?.name}</DialogTitle>
					<DialogDescription>{member?.email}</DialogDescription>
				</DialogHeader>
				<PermissionPicker
					disabled={mutation.isPending}
					onChange={setPermissions}
					value={permissions}
				/>
				<DialogFooter>
					<Button
						disabled={mutation.isPending}
						onClick={onClose}
						variant="outline"
					>
						Cancel
					</Button>
					<Button
						disabled={
							!changed || permissions.length === 0 || mutation.isPending
						}
						onClick={save}
					>
						{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
						Save permissions
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function MemberRow({
	member,
	onEdit,
	onRemove,
}: {
	member: MemberDto;
	onEdit: (member: MemberDto) => void;
	onRemove: (member: MemberDto) => void;
}) {
	const edit = useCallback(() => onEdit(member), [member, onEdit]);
	const remove = useCallback(() => onRemove(member), [member, onRemove]);
	const owner = member.role === "owner";
	return (
		<li className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center">
			<div className="flex min-w-0 flex-1 items-center gap-3">
				<MemberAvatar member={member} />
				<div className="min-w-0">
					<p className="flex items-center gap-2 truncate font-medium text-sm">
						{member.name}
						{owner ? <Badge variant="secondary">Owner</Badge> : null}
					</p>
					<p className="truncate text-muted-foreground text-xs">
						{member.email}
						{owner ? null : ` · joined ${formatAgo(member.createdAt)}`}
					</p>
					{owner ? null : (
						<PermissionChips
							className="mt-1.5"
							permissions={member.permissions}
						/>
					)}
				</div>
			</div>
			{owner ? (
				<span className="text-muted-foreground text-xs">All permissions</span>
			) : (
				<div className="flex items-center gap-1">
					<Button onClick={edit} size="sm" variant="outline">
						<ShieldCheck /> Permissions
					</Button>
					<Button
						aria-label={`Remove ${member.name}`}
						onClick={remove}
						size="icon-sm"
						variant="ghost"
					>
						<Trash2 />
					</Button>
				</div>
			)}
		</li>
	);
}

function InviteRow({
	invite,
	onRevoke,
	pending,
}: {
	invite: InviteDto;
	onRevoke: (invite: InviteDto) => void;
	pending: boolean;
}) {
	const revoke = useCallback(() => onRevoke(invite), [invite, onRevoke]);
	const expired = invite.status === "expired";
	return (
		<li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center">
			<div className="flex min-w-0 flex-1 items-center gap-3">
				<span className="flex size-8 shrink-0 items-center justify-center rounded-full border border-dashed text-muted-foreground">
					<Mail className="size-3.5" />
				</span>
				<div className="min-w-0">
					<p className="flex items-center gap-2 truncate text-sm">
						{invite.email}
						<Badge variant={expired ? "destructive" : "outline"}>
							{expired ? "Expired" : "Pending"}
						</Badge>
					</p>
					<p
						className="truncate text-muted-foreground text-xs"
						title={formatDateTime(invite.expiresAt)}
					>
						Invited by {invite.invitedBy} {formatAgo(invite.createdAt)} ·{" "}
						{expired ? "expired" : "expires"} {formatAgo(invite.expiresAt)}
					</p>
					<PermissionChips
						className="mt-1.5"
						permissions={invite.permissions}
					/>
				</div>
			</div>
			<Button disabled={pending} onClick={revoke} size="sm" variant="ghost">
				{pending ? <Loader2 className="animate-spin" /> : <Trash2 />}
				{expired ? "Remove" : "Revoke"}
			</Button>
		</li>
	);
}

function InviteForm({
	disabled,
	onCreated,
}: {
	disabled: boolean;
	onCreated: (result: CreateInviteResponse) => void;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const emailId = useId();
	const [email, setEmail] = useState("");
	const [permissions, setPermissions] =
		useState<GrantablePermission[]>(DEFAULT_PERMISSIONS);
	const trimmed = email.trim().toLowerCase();
	const valid = EMAIL.test(trimmed) && permissions.length > 0;
	const mutation = useMutation({
		mutationFn: () =>
			api.members.invite(server.id, { email: trimmed, permissions }),
		onError: (error) => toast.error(`Invite failed: ${errorMessage(error)}`),
		onSuccess: (result) => {
			queryClient.invalidateQueries({ queryKey: panelKeys.members(server.id) });
			toast.success(`Invitation created for ${result.invite.email}`);
			setEmail("");
			setPermissions(DEFAULT_PERMISSIONS);
			onCreated(result);
		},
	});
	const onEmail = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setEmail(event.target.value),
		[]
	);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (valid && !mutation.isPending) {
				mutation.mutate();
			}
		},
		[mutation, valid]
	);
	return (
		<form className="grid gap-4" onSubmit={onSubmit}>
			<div className="grid max-w-md gap-1.5">
				<Label htmlFor={emailId}>Invite by email</Label>
				<Input
					autoComplete="off"
					disabled={disabled}
					id={emailId}
					inputMode="email"
					maxLength={254}
					onChange={onEmail}
					placeholder="friend@example.com"
					type="email"
					value={email}
				/>
			</div>
			<PermissionPicker
				disabled={disabled || mutation.isPending}
				onChange={setPermissions}
				value={permissions}
			/>
			<div className="flex justify-end">
				<Button
					disabled={disabled || !valid || mutation.isPending}
					type="submit"
				>
					{mutation.isPending ? (
						<Loader2 className="animate-spin" />
					) : (
						<UserPlus />
					)}
					Send invite
				</Button>
			</div>
		</form>
	);
}

function InviteLink({ result }: { result: CreateInviteResponse }) {
	return (
		<div className="grid gap-2 rounded-lg border border-dashed p-3">
			<p className="flex items-center gap-1.5 font-medium text-sm">
				<Link2 className="size-3.5" />
				Invite link for {result.invite.email}
			</p>
			<p className="text-muted-foreground text-xs">
				Share this link with them. It works once, only for that email address,
				and expires {formatAgo(result.invite.expiresAt)}. It won't be shown
				again.
			</p>
			<div className="flex items-center gap-1">
				<code className="min-w-0 flex-1 truncate rounded-md border px-2 py-1 font-mono text-xs">
					{result.inviteUrl}
				</code>
				<CopyButton label="Copy invite link" value={result.inviteUrl} />
			</div>
		</div>
	);
}

type Confirm =
	| { kind: "remove"; member: MemberDto }
	| { kind: "revoke"; invite: InviteDto }
	| null;

/** Owner view: members, pending invitations and the invite form (F5). */
export function MembersCard() {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const key = panelKeys.members(server.id);
	const query = useQuery({
		queryFn: () => api.members.list(server.id),
		queryKey: key,
	});
	const [editing, setEditing] = useState<MemberDto | null>(null);
	const [confirm, setConfirm] = useState<Confirm>(null);
	const [lastInvite, setLastInvite] = useState<CreateInviteResponse | null>(
		null
	);

	const remove = useMutation({
		mutationFn: (member: MemberDto) => api.members.remove(server.id, member.id),
		onError: (error) => toast.error(`Remove failed: ${errorMessage(error)}`),
		onSuccess: (_data, member) => {
			queryClient.invalidateQueries({ queryKey: key });
			toast.success(`${member.name} no longer has access`);
		},
	});
	const revoke = useMutation({
		mutationFn: (invite: InviteDto) =>
			api.members.revokeInvite(server.id, invite.id),
		onError: (error) => toast.error(`Revoke failed: ${errorMessage(error)}`),
		onSuccess: (_data, invite) => {
			queryClient.invalidateQueries({ queryKey: key });
			setLastInvite((prev) => (prev?.invite.id === invite.id ? null : prev));
			toast.success(`Invitation for ${invite.email} revoked`);
		},
	});

	const onEdit = useCallback((member: MemberDto) => setEditing(member), []);
	const closeEdit = useCallback(() => setEditing(null), []);
	const onRemove = useCallback(
		(member: MemberDto) => setConfirm({ kind: "remove", member }),
		[]
	);
	const onRevoke = useCallback(
		(invite: InviteDto) => setConfirm({ invite, kind: "revoke" }),
		[]
	);
	const onConfirmOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setConfirm(null);
		}
	}, []);
	const onConfirm = useCallback(() => {
		if (confirm?.kind === "remove") {
			remove.mutate(confirm.member);
		} else if (confirm?.kind === "revoke") {
			revoke.mutate(confirm.invite);
		}
		setConfirm(null);
	}, [confirm, remove, revoke]);

	const members = query.data?.members ?? [];
	const invites = (query.data?.invites ?? []).filter(
		(invite) => invite.status === "pending" || invite.status === "expired"
	);
	const seats =
		members.filter((m) => m.role === "member").length +
		invites.filter((i) => i.status === "pending").length;
	const full = seats >= MAX_MEMBERS_PER_SERVER;

	let list: React.ReactNode;
	if (query.isPending) {
		list = (
			<div className="space-y-2">
				<Skeleton className="h-12" />
				<Skeleton className="h-12" />
			</div>
		);
	} else if (query.isError) {
		list = (
			<p className="text-muted-foreground text-sm">
				Couldn't load members: {errorMessage(query.error)}
			</p>
		);
	} else {
		list = (
			<>
				<ul className="divide-y">
					{members.map((member) => (
						<MemberRow
							key={member.id}
							member={member}
							onEdit={onEdit}
							onRemove={onRemove}
						/>
					))}
				</ul>
				{invites.length > 0 ? (
					<div className="mt-4">
						<h3 className="label-caps">Pending invitations</h3>
						<ul className="divide-y">
							{invites.map((invite) => (
								<InviteRow
									invite={invite}
									key={invite.id}
									onRevoke={onRevoke}
									pending={
										revoke.isPending && revoke.variables?.id === invite.id
									}
								/>
							))}
						</ul>
					</div>
				) : null}
			</>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Members</CardTitle>
				<CardDescription>
					Invite friends or staff to help run {server.name}. Billing and
					deleting the server always stay with you. {seats}/
					{MAX_MEMBERS_PER_SERVER} seats used.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-6 py-4">
				<div>{list}</div>
				{lastInvite ? <InviteLink result={lastInvite} /> : null}
				<div className="border-t pt-4">
					{full ? (
						<p className="mb-3 text-muted-foreground text-xs">
							All {MAX_MEMBERS_PER_SERVER} seats are used. Remove a member or
							revoke an invite to invite someone else.
						</p>
					) : null}
					<InviteForm disabled={full} onCreated={setLastInvite} />
				</div>
			</CardContent>
			<EditMemberDialog
				key={editing?.id ?? "none"}
				member={editing}
				onClose={closeEdit}
			/>
			<AlertDialog onOpenChange={onConfirmOpenChange} open={confirm !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{confirm?.kind === "remove"
								? `Remove ${confirm.member.name}?`
								: "Revoke this invitation?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{confirm?.kind === "remove"
								? "They lose access immediately, including open consoles."
								: `The link sent to ${confirm?.kind === "revoke" ? confirm.invite.email : ""} stops working.`}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={onConfirm} variant="destructive">
							{confirm?.kind === "remove" ? "Remove" : "Revoke"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}

/** Member view: what you can do here and a way to leave (F5). */
export function MembershipCard() {
	const { server, access } = usePanel();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const leave = useMutation({
		mutationFn: () => api.members.remove(server.id, SELF_MEMBER_ID),
		onError: (error) => toast.error(`Could not leave: ${errorMessage(error)}`),
		onSuccess: () => {
			queryClient.removeQueries({ queryKey: queryKeys.server(server.id) });
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			toast.success(`You left ${server.name}`);
			router.push(routes.dashboard);
		},
	});
	const openDialog = useCallback(() => setOpen(true), []);
	const onOpenChange = useCallback(
		(next: boolean) => {
			if (!leave.isPending) {
				setOpen(next);
			}
		},
		[leave.isPending]
	);
	const confirm = useCallback(() => leave.mutate(), [leave]);
	return (
		<Card>
			<CardHeader>
				<CardTitle>Your access</CardTitle>
				<CardDescription>
					This server is shared with you. The owner manages billing and can
					change what you're allowed to do.
				</CardDescription>
			</CardHeader>
			<CardContent className="py-4">
				<PermissionChips permissions={access.permissions} />
			</CardContent>
			<CardFooter className="justify-end">
				<Button onClick={openDialog} variant="outline">
					<LogOut /> Leave server
				</Button>
			</CardFooter>
			<AlertDialog onOpenChange={onOpenChange} open={open}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Leave {server.name}?</AlertDialogTitle>
						<AlertDialogDescription>
							You lose access right away. The owner can invite you again.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={leave.isPending}>
							Cancel
						</AlertDialogCancel>
						<AlertDialogAction
							disabled={leave.isPending}
							onClick={confirm}
							variant="destructive"
						>
							{leave.isPending ? <Loader2 className="animate-spin" /> : null}
							Leave server
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
