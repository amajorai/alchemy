"use client";

import type {
	CreateNotificationChannelResponse,
	NotificationChannelDto,
	NotificationChannelsResponse,
} from "@alchemy/shared/api";
import {
	DELIVERABLE_NOTIFICATION_KINDS,
	MAX_NOTIFICATION_CHANNELS_PER_SERVER,
	NOTIFICATION_EVENT_INFO,
	NOTIFICATION_EVENTS,
	type NotificationEvent,
	type NotificationKind,
} from "@alchemy/shared/notifications";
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
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Checkbox } from "@alchemy/ui/components/checkbox";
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
import { Switch } from "@alchemy/ui/components/switch";
import { cn } from "@alchemy/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Bell,
	Loader2,
	Mail,
	MessageSquare,
	Pencil,
	Send,
	Trash2,
	Webhook,
} from "lucide-react";
import { useCallback, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/copy-button";
import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import {
	type ChannelDraft,
	type ChannelDraftErrors,
	channelStatus,
	createInputFromDraft,
	draftFromChannel,
	eventsSummary,
	KIND_INFO,
	newChannelDraft,
	toggleEvent,
	updateInputFromDraft,
	validateChannelDraft,
} from "@/lib/panel/notifications";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";

const KIND_ICONS: Record<NotificationKind, typeof Bell> = {
	discord: MessageSquare,
	email: Mail,
	slack: MessageSquare,
	webhook: Webhook,
};

type Editor =
	| { mode: "create" }
	| { channel: NotificationChannelDto; mode: "edit" }
	| null;

function isUnsupported(error: unknown): boolean {
	return (
		error instanceof ApiRequestError &&
		(error.status === 404 || error.status === 501)
	);
}

function useChannelCache() {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const key = panelKeys.notifications(server.id);
	const upsert = useCallback(
		(channel: NotificationChannelDto) =>
			queryClient.setQueryData<NotificationChannelsResponse>(key, (prev) => {
				if (!prev) {
					return prev;
				}
				const exists = prev.channels.some((c) => c.id === channel.id);
				return {
					channels: exists
						? prev.channels.map((c) => (c.id === channel.id ? channel : c))
						: [...prev.channels, channel],
				};
			}),
		[key, queryClient]
	);
	const remove = useCallback(
		(channelId: string) =>
			queryClient.setQueryData<NotificationChannelsResponse>(key, (prev) =>
				prev
					? { channels: prev.channels.filter((c) => c.id !== channelId) }
					: prev
			),
		[key, queryClient]
	);
	const refresh = useCallback(
		() => queryClient.invalidateQueries({ exact: true, queryKey: key }),
		[key, queryClient]
	);
	return { refresh, remove, upsert };
}

function KindPicker({
	value,
	onChange,
}: {
	value: NotificationKind;
	onChange: (kind: NotificationKind) => void;
}) {
	const onInput = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			onChange(event.target.value as NotificationKind),
		[onChange]
	);
	return (
		<fieldset className="grid gap-1.5">
			<legend className="mb-1.5 font-medium text-sm">Send to</legend>
			<div className="inline-flex w-fit rounded-lg border p-0.5">
				{DELIVERABLE_NOTIFICATION_KINDS.map((kind) => {
					const Icon = KIND_ICONS[kind];
					return (
						<label
							className={cn(
								"flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] transition-colors has-[:focus-visible]:relative has-[:focus-visible]:z-10 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background",
								value === kind
									? "bg-foreground font-medium text-background"
									: "text-muted-foreground hover:text-foreground"
							)}
							key={kind}
						>
							<input
								checked={value === kind}
								className="sr-only"
								name="notification-kind"
								onChange={onInput}
								type="radio"
								value={kind}
							/>
							<Icon aria-hidden className="size-3.5" />
							{KIND_INFO[kind].label}
						</label>
					);
				})}
			</div>
		</fieldset>
	);
}

function EventOption({
	event,
	checked,
	onToggle,
}: {
	event: NotificationEvent;
	checked: boolean;
	onToggle: (event: NotificationEvent, on: boolean) => void;
}) {
	const id = useId();
	const info = NOTIFICATION_EVENT_INFO[event];
	const onCheckedChange = useCallback(
		(next: boolean) => onToggle(event, next),
		[event, onToggle]
	);
	return (
		<div className="flex items-start gap-2">
			<Checkbox checked={checked} id={id} onCheckedChange={onCheckedChange} />
			<Label className="grid gap-0.5" htmlFor={id}>
				<span>{info.label}</span>
				<span className="font-normal text-muted-foreground text-xs">
					{info.description}
				</span>
			</Label>
		</div>
	);
}

/** Where focus goes when a dialog closes (Base UI `finalFocus`). */
type FinalFocus = React.ComponentProps<typeof DialogContent>["finalFocus"];

function ChannelDialog({
	editor,
	finalFocus,
	onClose,
	onCreated,
}: {
	editor: Exclude<Editor, null>;
	finalFocus?: FinalFocus;
	onClose: () => void;
	onCreated: (response: CreateNotificationChannelResponse) => void;
}) {
	const { server } = usePanel();
	const { upsert } = useChannelCache();
	const nameId = useId();
	const targetId = useId();
	const isEdit = editor.mode === "edit";
	const [draft, setDraft] = useState<ChannelDraft>(() =>
		editor.mode === "edit"
			? draftFromChannel(editor.channel)
			: newChannelDraft()
	);
	const [errors, setErrors] = useState<ChannelDraftErrors>({});
	const info = KIND_INFO[draft.kind];

	const save = useMutation({
		mutationFn: async (): Promise<
			| { created: CreateNotificationChannelResponse; kind: "created" }
			| { channel: NotificationChannelDto; kind: "updated" }
		> => {
			if (editor.mode === "edit") {
				const channel = await api.notifications.update(
					server.id,
					editor.channel.id,
					updateInputFromDraft(editor.channel, draft)
				);
				return { channel, kind: "updated" };
			}
			const created = await api.notifications.create(
				server.id,
				createInputFromDraft(draft)
			);
			return { created, kind: "created" };
		},
		onError: (error) => toast.error(`Could not save: ${errorMessage(error)}`),
		onSuccess: (result) => {
			if (result.kind === "updated") {
				upsert(result.channel);
				toast.success("Notification channel updated");
				onClose();
				return;
			}
			upsert(result.created.channel);
			onCreated(result.created);
		},
	});

	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || save.isPending)) {
				onClose();
			}
		},
		[onClose, save.isPending]
	);
	const onKind = useCallback((kind: NotificationKind) => {
		setDraft((d) => ({ ...d, kind, target: "" }));
		setErrors({});
	}, []);
	const onName = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setDraft((d) => ({ ...d, name: event.target.value })),
		[]
	);
	const onTarget = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
		const { value } = event.target;
		setDraft((d) => ({ ...d, target: value }));
		setErrors(({ target: _target, ...rest }) => rest);
	}, []);
	const onToggleEvent = useCallback((event: NotificationEvent, on: boolean) => {
		setDraft((d) => ({ ...d, events: toggleEvent(d.events, event, on) }));
		setErrors(({ events: _events, ...rest }) => rest);
	}, []);
	const onSubmit = useCallback(
		(event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			const next = validateChannelDraft(draft, editor.mode);
			setErrors(next);
			if (Object.keys(next).length > 0) {
				const field = next.target ? targetId : nameId;
				document.getElementById(field)?.focus();
				return;
			}
			save.mutate();
		},
		[draft, editor.mode, nameId, save, targetId]
	);

	return (
		<Dialog onOpenChange={onOpenChange} open>
			<DialogContent
				className="max-h-[90svh] overflow-y-auto sm:max-w-lg"
				finalFocus={finalFocus}
			>
				<form className="grid gap-5" noValidate onSubmit={onSubmit}>
					<DialogHeader>
						<DialogTitle>
							{isEdit
								? "Edit notification channel"
								: "Add notification channel"}
						</DialogTitle>
						<DialogDescription>
							Get told about crashes, failed backups and a filling disk, even
							when nobody has the panel open.
						</DialogDescription>
					</DialogHeader>
					{isEdit ? (
						<p className="text-muted-foreground text-sm">
							{KIND_INFO[draft.kind].label} ·{" "}
							<code className="font-mono text-xs">
								{editor.mode === "edit" ? editor.channel.targetPreview : null}
							</code>
						</p>
					) : (
						<KindPicker onChange={onKind} value={draft.kind} />
					)}
					<div className="grid gap-1.5">
						<Label htmlFor={targetId}>{info.targetLabel}</Label>
						<Input
							aria-describedby={`${targetId}-hint`}
							aria-invalid={errors.target ? true : undefined}
							autoComplete="off"
							id={targetId}
							inputMode={draft.kind === "email" ? "email" : "url"}
							onChange={onTarget}
							placeholder={
								isEdit
									? "Leave empty to keep the current one"
									: info.placeholder
							}
							spellCheck={false}
							type={draft.kind === "email" ? "email" : "url"}
							value={draft.target}
						/>
						<p
							className={cn(
								"text-xs",
								errors.target ? "text-destructive" : "text-muted-foreground"
							)}
							id={`${targetId}-hint`}
						>
							{errors.target ?? info.hint}
						</p>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor={nameId}>
							Label{" "}
							<span className="font-normal text-muted-foreground">
								(optional)
							</span>
						</Label>
						<Input
							aria-invalid={errors.name ? true : undefined}
							id={nameId}
							maxLength={64}
							onChange={onName}
							placeholder="#alerts"
							value={draft.name}
						/>
						{errors.name ? (
							<p className="text-destructive text-xs">{errors.name}</p>
						) : null}
					</div>
					<fieldset className="grid gap-3">
						<legend className="mb-3 font-medium text-sm">Events</legend>
						{NOTIFICATION_EVENTS.map((event) => (
							<EventOption
								checked={draft.events.includes(event)}
								event={event}
								key={event}
								onToggle={onToggleEvent}
							/>
						))}
						{errors.events ? (
							<p className="text-destructive text-xs" role="alert">
								{errors.events}
							</p>
						) : null}
					</fieldset>
					<DialogFooter>
						<Button
							disabled={save.isPending}
							onClick={onClose}
							type="button"
							variant="outline"
						>
							Cancel
						</Button>
						<Button disabled={save.isPending} type="submit">
							{save.isPending ? <Loader2 className="animate-spin" /> : null}
							{isEdit ? "Save" : "Add channel"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** Shown once after creating a webhook channel: its signing secret. */
function SigningSecretDialog({
	secret,
	finalFocus,
	onClose,
}: {
	secret: string;
	finalFocus?: FinalFocus;
	onClose: () => void;
}) {
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!open) {
				onClose();
			}
		},
		[onClose]
	);
	return (
		<Dialog onOpenChange={onOpenChange} open>
			<DialogContent className="sm:max-w-lg" finalFocus={finalFocus}>
				<DialogHeader>
					<DialogTitle>Save your signing secret</DialogTitle>
					<DialogDescription>
						Use it to verify the X-Alchemy-Signature header of each delivery. It
						is shown only once.
					</DialogDescription>
				</DialogHeader>
				<div className="flex items-center gap-1 rounded-md border p-2">
					<code className="min-w-0 flex-1 break-all font-mono text-xs">
						{secret}
					</code>
					<CopyButton label="Copy signing secret" value={secret} />
				</div>
				<DialogFooter>
					<Button onClick={onClose}>Done</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ChannelRow({
	channel,
	onEdit,
	onDelete,
}: {
	channel: NotificationChannelDto;
	onEdit: (channel: NotificationChannelDto) => void;
	onDelete: (channel: NotificationChannelDto) => void;
}) {
	const { server } = usePanel();
	const { upsert, refresh } = useChannelCache();
	const Icon = KIND_ICONS[channel.kind];
	const status = channelStatus(channel);
	const toggle = useMutation({
		mutationFn: (next: boolean) =>
			api.notifications.update(server.id, channel.id, { enabled: next }),
		onError: (error) => toast.error(`Could not update: ${errorMessage(error)}`),
		onSuccess: upsert,
	});
	const test = useMutation({
		mutationFn: () => api.notifications.test(server.id, channel.id),
		onError: (error) => toast.error(`Test failed: ${errorMessage(error)}`),
		onSuccess: (result) => {
			if (result.ok) {
				toast.success(`Test sent to ${KIND_INFO[channel.kind].label}`);
			} else {
				toast.error(`Test failed: ${result.error ?? "delivery was rejected"}`);
			}
			refresh();
		},
	});
	const onToggle = useCallback(
		(checked: boolean) => toggle.mutate(checked),
		[toggle]
	);
	const onTest = useCallback(() => test.mutate(), [test]);
	const edit = useCallback(() => onEdit(channel), [channel, onEdit]);
	const remove = useCallback(() => onDelete(channel), [channel, onDelete]);
	const enabled = toggle.isPending
		? Boolean(toggle.variables)
		: channel.enabled;
	const title = channel.name ?? KIND_INFO[channel.kind].label;

	return (
		<li className="grid gap-2 py-4 first:pt-0 last:pb-0">
			<div className="flex flex-col gap-3 sm:flex-row sm:items-start">
				<div className="flex min-w-0 flex-1 items-start gap-3">
					<span className="flex size-8 shrink-0 items-center justify-center rounded-md border text-muted-foreground">
						<Icon aria-hidden className="size-4" />
					</span>
					<div className="min-w-0 space-y-1">
						<p className="flex flex-wrap items-center gap-2 font-medium text-sm">
							{title}
							<Badge
								variant={
									status.tone === "disabled" || status.tone === "failing"
										? "destructive"
										: "outline"
								}
							>
								{status.label}
							</Badge>
						</p>
						<p className="truncate font-mono text-muted-foreground text-xs">
							{KIND_INFO[channel.kind].label} · {channel.targetPreview}
						</p>
						<p className="text-muted-foreground text-xs">
							{eventsSummary(channel.events)}
							{channel.lastDeliveredAt ? (
								<>
									{" · last delivered "}
									<time
										dateTime={channel.lastDeliveredAt}
										title={formatDateTime(channel.lastDeliveredAt)}
									>
										{formatAgo(channel.lastDeliveredAt)}
									</time>
								</>
							) : null}
						</p>
						{channel.lastError ? (
							<p className="break-words text-destructive text-xs">
								Last error: {channel.lastError}
							</p>
						) : null}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<Switch
						aria-label={enabled ? `Pause ${title}` : `Enable ${title}`}
						checked={enabled}
						disabled={toggle.isPending}
						onCheckedChange={onToggle}
					/>
					<Button
						disabled={test.isPending}
						onClick={onTest}
						size="sm"
						variant="outline"
					>
						{test.isPending ? <Loader2 className="animate-spin" /> : <Send />}
						Send test
					</Button>
					<Button
						aria-label={`Edit ${title}`}
						onClick={edit}
						size="icon-sm"
						variant="ghost"
					>
						<Pencil />
					</Button>
					<Button
						aria-label={`Delete ${title}`}
						onClick={remove}
						size="icon-sm"
						variant="ghost"
					>
						<Trash2 />
					</Button>
				</div>
			</div>
		</li>
	);
}

/** Settings > Notifications (v3 F1, Slack since v6): Discord, Slack, signed webhooks and email. */
export function NotificationsCard() {
	const { server } = usePanel();
	const { remove } = useChannelCache();
	const query = useQuery({
		queryFn: () => api.notifications.list(server.id),
		queryKey: panelKeys.notifications(server.id),
		retry: false,
	});
	const [editor, setEditor] = useState<Editor>(null);
	const [secret, setSecret] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<NotificationChannelDto | null>(null);
	// The always-mounted header button and the card title are the focus targets
	// once a dialog's opener is gone (create flow, deleted row).
	const addButtonRef = useRef<HTMLButtonElement>(null);
	const titleRef = useRef<HTMLDivElement>(null);
	const deleteConfirmedRef = useRef<boolean>(false);
	const focusAddChannel = useCallback(() => {
		const button = addButtonRef.current;
		return button && !button.disabled ? button : titleRef.current;
	}, []);
	// A confirmed delete removes the row whose button opened the dialog.
	const focusAfterDelete = useCallback(() => {
		if (!deleteConfirmedRef.current) {
			return true;
		}
		deleteConfirmedRef.current = false;
		return titleRef.current;
	}, []);
	const removeChannel = useMutation({
		mutationFn: (channel: NotificationChannelDto) =>
			api.notifications.delete(server.id, channel.id),
		onError: (error) => toast.error(`Delete failed: ${errorMessage(error)}`),
		onSuccess: (_data, channel) => {
			remove(channel.id);
			toast.success("Notification channel removed");
		},
	});

	const openNew = useCallback(() => setEditor({ mode: "create" }), []);
	const onEdit = useCallback(
		(channel: NotificationChannelDto) => setEditor({ channel, mode: "edit" }),
		[]
	);
	const closeEditor = useCallback(() => setEditor(null), []);
	const onCreated = useCallback(
		(response: CreateNotificationChannelResponse) => {
			setEditor(null);
			if (response.signingSecret) {
				setSecret(response.signingSecret);
			} else {
				toast.success("Notification channel added");
			}
		},
		[]
	);
	const closeSecret = useCallback(() => setSecret(null), []);
	const onDelete = useCallback((channel: NotificationChannelDto) => {
		deleteConfirmedRef.current = false;
		setDeleting(channel);
	}, []);
	const onDeleteOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setDeleting(null);
		}
	}, []);
	const confirmDelete = useCallback(() => {
		if (deleting) {
			deleteConfirmedRef.current = true;
			removeChannel.mutate(deleting);
		}
		setDeleting(null);
	}, [deleting, removeChannel]);

	if (query.isError && isUnsupported(query.error)) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Notifications</CardTitle>
					<CardDescription>
						Notifications need a newer control plane. Ask your operator to
						update the API.
					</CardDescription>
				</CardHeader>
			</Card>
		);
	}

	const channels = query.data?.channels ?? [];
	const full = channels.length >= MAX_NOTIFICATION_CHANNELS_PER_SERVER;
	let body: React.ReactNode;
	if (query.isPending) {
		body = <Skeleton className="h-16" />;
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load notification channels: {errorMessage(query.error)}
			</p>
		);
	} else if (channels.length === 0) {
		body = (
			<div className="flex flex-col items-start gap-3 rounded-lg border border-dashed p-4">
				<p className="text-muted-foreground text-sm">
					No channels yet. Add a Discord or Slack webhook, a signed HTTPS
					webhook or an email address.
				</p>
				<Button onClick={openNew} size="sm" variant="outline">
					<Bell /> Add channel
				</Button>
			</div>
		);
	} else {
		body = (
			<ul className="divide-y">
				{channels.map((channel) => (
					<ChannelRow
						channel={channel}
						key={channel.id}
						onDelete={onDelete}
						onEdit={onEdit}
					/>
				))}
			</ul>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle className="outline-none" ref={titleRef} tabIndex={-1}>
					Notifications
				</CardTitle>
				<CardDescription>
					Crashes, failed backups and schedules, a filling disk and more,
					delivered where your team already is. {channels.length}/
					{MAX_NOTIFICATION_CHANNELS_PER_SERVER} channels.
				</CardDescription>
				<CardAction>
					<Button
						disabled={full || query.isPending || query.isError}
						onClick={openNew}
						ref={addButtonRef}
						size="sm"
					>
						<Bell /> Add channel
					</Button>
				</CardAction>
			</CardHeader>
			<CardContent className="py-4">{body}</CardContent>
			{editor ? (
				<ChannelDialog
					editor={editor}
					finalFocus={editor.mode === "create" ? focusAddChannel : undefined}
					key={editor.mode === "edit" ? editor.channel.id : "new"}
					onClose={closeEditor}
					onCreated={onCreated}
				/>
			) : null}
			{secret ? (
				<SigningSecretDialog
					finalFocus={focusAddChannel}
					onClose={closeSecret}
					secret={secret}
				/>
			) : null}
			<AlertDialog onOpenChange={onDeleteOpenChange} open={deleting !== null}>
				<AlertDialogContent finalFocus={focusAfterDelete}>
					<AlertDialogHeader>
						<AlertDialogTitle>Remove this channel?</AlertDialogTitle>
						<AlertDialogDescription>
							{deleting
								? `${deleting.name ?? KIND_INFO[deleting.kind].label} (${deleting.targetPreview}) stops receiving notifications.`
								: null}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={confirmDelete} variant="destructive">
							Remove
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
