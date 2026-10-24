"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import type { ApiKeyDto, ApiKeysResponse } from "@alchemy/shared/api-keys";
import {
	API_KEY_NAME_MAX_CHARS,
	MAX_API_KEYS_PER_USER,
} from "@alchemy/shared/api-keys";
import type { GrantablePermission } from "@alchemy/shared/permissions";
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
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@alchemy/ui/components/empty";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { Switch } from "@alchemy/ui/components/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@alchemy/ui/components/table";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/copy-button";
import { PermissionPicker } from "@/components/panel/settings/permission-picker";
import { ApiRequestError, api, SERVER_URL } from "@/lib/api";
import {
	buildCreateKeyInput,
	curlExample,
	DEFAULT_KEY_DRAFT,
	EXPIRY_OPTIONS,
	type ExpiryChoice,
	type KeyDraft,
	keyStatus,
	maskedKey,
	newKeyDialogMayClose,
	scopeSummary,
} from "@/lib/api-keys-view";
import { errorMessage } from "@/lib/errors";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import { queryKeys } from "@/lib/query-keys";
import { docsHref } from "@/lib/site";

const API_DOCS_URL = docsHref("/docs/api");

function expiryValue(days: ExpiryChoice): string {
	return days === null ? "never" : String(days);
}

function expiryLabel(value: string): string {
	return (
		EXPIRY_OPTIONS.find((option) => expiryValue(option.days) === value)
			?.label ?? value
	);
}

function ServerScope({
	servers,
	value,
	onChange,
}: {
	servers: GameServerDto[];
	value: "*" | string[];
	onChange: (next: "*" | string[]) => void;
}) {
	const allId = useId();
	const onAll = useCallback(
		(checked: boolean) => onChange(checked ? "*" : []),
		[onChange]
	);
	return (
		<fieldset className="grid gap-2">
			<legend className="mb-1 font-medium text-sm">Servers</legend>
			<div className="flex items-center gap-2">
				<Checkbox checked={value === "*"} id={allId} onCheckedChange={onAll} />
				<Label className="font-normal" htmlFor={allId}>
					All servers, including ones added later
				</Label>
			</div>
			{value === "*" ? null : (
				<div className="grid max-h-40 gap-1.5 overflow-y-auto rounded-md border p-2">
					{servers.length === 0 ? (
						<p className="text-muted-foreground text-xs">No servers yet.</p>
					) : null}
					{servers.map((server) => (
						<ServerOption
							key={server.id}
							onChange={onChange}
							selected={value}
							server={server}
						/>
					))}
				</div>
			)}
		</fieldset>
	);
}

function ServerOption({
	server,
	selected,
	onChange,
}: {
	server: GameServerDto;
	selected: string[];
	onChange: (next: string[]) => void;
}) {
	const id = useId();
	const checked = selected.includes(server.id);
	const onCheckedChange = useCallback(
		(next: boolean) =>
			onChange(
				next
					? [...selected, server.id]
					: selected.filter((item) => item !== server.id)
			),
		[onChange, selected, server.id]
	);
	return (
		<div className="flex items-center gap-2">
			<Checkbox checked={checked} id={id} onCheckedChange={onCheckedChange} />
			<Label className="font-normal" htmlFor={id}>
				{server.name}
			</Label>
		</div>
	);
}

function CreateKeyDialog({
	open,
	onOpenChange,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated: (key: string) => void;
}) {
	const queryClient = useQueryClient();
	const nameId = useId();
	const expiryId = useId();
	const ownerId = useId();
	const [draft, setDraft] = useState<KeyDraft>(DEFAULT_KEY_DRAFT);
	const [error, setError] = useState<string | null>(null);
	const servers = useQuery({
		enabled: open,
		queryFn: api.listServers,
		queryKey: queryKeys.servers,
	});
	const create = useMutation({
		mutationFn: api.apiKeys.create,
		onError: (cause) => setError(errorMessage(cause)),
		onSuccess: (result) => {
			queryClient.setQueryData<ApiKeysResponse>(queryKeys.apiKeys, (prev) => ({
				keys: [result.apiKey, ...(prev?.keys ?? [])],
			}));
			setDraft(DEFAULT_KEY_DRAFT);
			setError(null);
			onCreated(result.key);
		},
	});
	const onName = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setDraft((prev) => ({ ...prev, name: event.target.value })),
		[]
	);
	const onExpiry = useCallback((value: string | null) => {
		if (value) {
			setDraft((prev) => ({
				...prev,
				expiresInDays:
					value === "never" ? null : (Number(value) as ExpiryChoice),
			}));
		}
	}, []);
	const onPermissions = useCallback(
		(permissions: GrantablePermission[]) =>
			setDraft((prev) => ({ ...prev, permissions })),
		[]
	);
	const onOwner = useCallback(
		(ownerKey: boolean) => setDraft((prev) => ({ ...prev, ownerKey })),
		[]
	);
	const onServers = useCallback(
		(next: "*" | string[]) => setDraft((prev) => ({ ...prev, servers: next })),
		[]
	);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			const result = buildCreateKeyInput(draft);
			if (!result.ok) {
				setError(result.message);
				return;
			}
			create.mutate(result.input);
		},
		[create, draft]
	);
	const onCancel = useCallback(() => onOpenChange(false), [onOpenChange]);
	const ownedServers = (servers.data?.servers ?? []).filter(
		(server) => server.status !== "deleted"
	);
	return (
		<Dialog onOpenChange={onOpenChange} open={open}>
			<DialogContent className="sm:max-w-2xl">
				<form className="grid gap-5" onSubmit={onSubmit}>
					<DialogHeader>
						<DialogTitle>Create API key</DialogTitle>
						<DialogDescription>
							A key never does more than you can: if you lose access to a
							server, its keys lose it too.
						</DialogDescription>
					</DialogHeader>
					<div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
						<div className="grid gap-1.5">
							<Label htmlFor={nameId}>Name</Label>
							<Input
								autoFocus
								id={nameId}
								maxLength={API_KEY_NAME_MAX_CHARS}
								onChange={onName}
								placeholder="Discord bot"
								value={draft.name}
							/>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor={expiryId}>Expires</Label>
							<Select
								onValueChange={onExpiry}
								value={expiryValue(draft.expiresInDays)}
							>
								<SelectTrigger id={expiryId}>
									<SelectValue>{expiryLabel}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{EXPIRY_OPTIONS.map((option) => (
										<SelectItem
											key={option.label}
											value={expiryValue(option.days)}
										>
											{option.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					{servers.isPending ? (
						<Skeleton className="h-16" />
					) : (
						<ServerScope
							onChange={onServers}
							servers={ownedServers}
							value={draft.servers}
						/>
					)}
					<div className="grid gap-2">
						<p className="font-medium text-sm">Permissions</p>
						<PermissionPicker
							onChange={onPermissions}
							value={draft.permissions}
						/>
						<div className="flex items-start gap-2 border-t pt-3">
							<Checkbox
								checked={draft.ownerKey}
								id={ownerId}
								onCheckedChange={onOwner}
							/>
							<Label className="grid gap-0.5" htmlFor={ownerId}>
								<span>Owner key</span>
								<span className="font-normal text-muted-foreground text-xs">
									Also allows billing and deleting servers you own, and managing
									their members.
								</span>
							</Label>
						</div>
					</div>
					{error ? (
						<p className="text-destructive text-sm" role="alert">
							{error}
						</p>
					) : null}
					<DialogFooter>
						<Button onClick={onCancel} type="button" variant="ghost">
							Cancel
						</Button>
						<Button disabled={create.isPending} type="submit">
							{create.isPending ? <Loader2 className="animate-spin" /> : null}
							Create key
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function NewKeyDialog({
	keyValue,
	onClose,
}: {
	keyValue: string | null;
	onClose: () => void;
}) {
	// The full key is shown only here, so only "Done" closes the dialog.
	const onOpenChange = useCallback(
		(open: boolean, details: { reason: string }) => {
			if (!open && newKeyDialogMayClose(details.reason)) {
				onClose();
			}
		},
		[onClose]
	);
	return (
		<Dialog
			disablePointerDismissal
			onOpenChange={onOpenChange}
			open={keyValue !== null}
		>
			<DialogContent className="sm:max-w-xl" showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>Copy your new key</DialogTitle>
					<DialogDescription>
						This is the only time the full key is shown. Store it somewhere
						safe, like a password manager or your bot's secrets.
					</DialogDescription>
				</DialogHeader>
				{keyValue ? (
					<div className="grid gap-3">
						<div className="flex items-center gap-1 rounded-lg border px-3 py-2">
							<code className="min-w-0 flex-1 break-all font-mono text-sm">
								{keyValue}
							</code>
							<CopyButton label="Copy key" value={keyValue} />
						</div>
						<div className="grid gap-1">
							<span className="label-caps">Try it</span>
							<div className="flex items-start gap-1 rounded-lg border px-3 py-2">
								<code className="min-w-0 flex-1 break-all font-mono text-xs">
									{curlExample(SERVER_URL, keyValue)}
								</code>
								<CopyButton
									label="Copy command"
									value={curlExample(SERVER_URL, keyValue)}
								/>
							</div>
						</div>
					</div>
				) : null}
				<DialogFooter>
					<Button onClick={onClose}>Done</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function KeyRow({
	apiKey,
	serverNames,
	onRevoke,
}: {
	apiKey: ApiKeyDto;
	serverNames: ReadonlyMap<string, string>;
	onRevoke: (key: ApiKeyDto) => void;
}) {
	const queryClient = useQueryClient();
	const toggle = useMutation({
		mutationFn: (enabled: boolean) =>
			api.apiKeys.update(apiKey.id, { enabled }),
		onError: (error) => toast.error(`Could not update: ${errorMessage(error)}`),
		onSuccess: (next) =>
			queryClient.setQueryData<ApiKeysResponse>(queryKeys.apiKeys, (prev) =>
				prev
					? { keys: prev.keys.map((k) => (k.id === next.id ? next : k)) }
					: prev
			),
	});
	const onToggle = useCallback(
		(enabled: boolean) => toggle.mutate(enabled),
		[toggle]
	);
	const revoke = useCallback(() => onRevoke(apiKey), [apiKey, onRevoke]);
	const summary = scopeSummary(apiKey.scope, serverNames);
	const status = keyStatus(apiKey);
	return (
		<TableRow>
			<TableCell className="max-w-0">
				<div className="flex items-center gap-2">
					<span className="truncate font-medium">{apiKey.name}</span>
					{status === "active" ? null : (
						<Badge variant={status === "expired" ? "destructive" : "secondary"}>
							{status === "expired" ? "Expired" : "Disabled"}
						</Badge>
					)}
				</div>
				<code className="font-mono text-muted-foreground text-xs">
					{maskedKey(apiKey.start)}
				</code>
			</TableCell>
			<TableCell className="hidden text-xs md:table-cell">
				<div>{summary.servers}</div>
				<div className="text-muted-foreground">{summary.permissions}</div>
			</TableCell>
			<TableCell
				className="hidden text-muted-foreground text-xs sm:table-cell"
				title={
					apiKey.lastUsedAt ? formatDateTime(apiKey.lastUsedAt) : undefined
				}
			>
				{apiKey.lastUsedAt ? formatAgo(apiKey.lastUsedAt) : "Never used"}
				<div>
					{apiKey.expiresAt
						? `Expires ${formatDateTime(apiKey.expiresAt)}`
						: "No expiry"}
				</div>
			</TableCell>
			<TableCell className="text-right">
				<div className="flex items-center justify-end gap-2">
					<Switch
						aria-label={`${apiKey.enabled ? "Disable" : "Enable"} ${apiKey.name}`}
						checked={apiKey.enabled}
						disabled={toggle.isPending || status === "expired"}
						onCheckedChange={onToggle}
						size="sm"
					/>
					<Button
						aria-label={`Revoke ${apiKey.name}`}
						onClick={revoke}
						size="icon-xs"
						variant="ghost"
					>
						<Trash2 />
					</Button>
				</div>
			</TableCell>
		</TableRow>
	);
}

/** Account → API keys (v4 F3). Keys need a browser session to manage. */
export function ApiKeysView() {
	const queryClient = useQueryClient();
	const [creating, setCreating] = useState(false);
	const [newKey, setNewKey] = useState<string | null>(null);
	const [revoking, setRevoking] = useState<ApiKeyDto | null>(null);
	const keys = useQuery({
		queryFn: api.apiKeys.list,
		queryKey: queryKeys.apiKeys,
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status === 404) && count < 2,
	});
	const servers = useQuery({
		queryFn: api.listServers,
		queryKey: queryKeys.servers,
	});
	const serverNames = useMemo(
		() =>
			new Map(
				(servers.data?.servers ?? []).map((server) => [server.id, server.name])
			),
		[servers.data]
	);
	const revoke = useMutation({
		mutationFn: (key: ApiKeyDto) => api.apiKeys.revoke(key.id),
		onError: (error) => toast.error(`Could not revoke: ${errorMessage(error)}`),
		onSuccess: (_data, key) => {
			queryClient.setQueryData<ApiKeysResponse>(queryKeys.apiKeys, (prev) =>
				prev ? { keys: prev.keys.filter((k) => k.id !== key.id) } : prev
			);
			toast.success(`Revoked ${key.name}`);
		},
	});
	const openCreate = useCallback(() => setCreating(true), []);
	const onCreated = useCallback((key: string) => {
		setCreating(false);
		setNewKey(key);
	}, []);
	const closeNewKey = useCallback(() => setNewKey(null), []);
	const onRevokeOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setRevoking(null);
		}
	}, []);
	const confirmRevoke = useCallback(() => {
		if (revoking) {
			revoke.mutate(revoking);
		}
		setRevoking(null);
	}, [revoke, revoking]);

	if (keys.error instanceof ApiRequestError && keys.error.status === 404) {
		return (
			<Alert>
				<KeyRound />
				<AlertTitle>API keys aren't available yet</AlertTitle>
				<AlertDescription>
					This deployment doesn't support personal API keys.
				</AlertDescription>
			</Alert>
		);
	}
	const list = keys.data?.keys ?? [];
	const full = list.length >= MAX_API_KEYS_PER_USER;

	let body: React.ReactNode;
	if (keys.isPending) {
		body = <Skeleton className="h-24" />;
	} else if (keys.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load your keys: {errorMessage(keys.error)}
			</p>
		);
	} else if (list.length === 0) {
		body = (
			<Empty>
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<KeyRound />
					</EmptyMedia>
					<EmptyTitle>No API keys</EmptyTitle>
					<EmptyDescription>
						Create a key to control your servers from scripts, bots or CI.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	} else {
		body = (
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Key</TableHead>
						<TableHead className="hidden md:table-cell">Scope</TableHead>
						<TableHead className="hidden sm:table-cell">Last used</TableHead>
						<TableHead className="text-right">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{list.map((key) => (
						<KeyRow
							apiKey={key}
							key={key.id}
							onRevoke={setRevoking}
							serverNames={serverNames}
						/>
					))}
				</TableBody>
			</Table>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>API keys</CardTitle>
				<CardDescription>
					Use them as{" "}
					<code className="font-mono">Authorization: Bearer agc_…</code>.{" "}
					{API_DOCS_URL ? (
						<a
							className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground"
							href={API_DOCS_URL}
							rel="noopener noreferrer"
							target="_blank"
						>
							<BookOpen className="size-3" /> API reference
						</a>
					) : null}
				</CardDescription>
				<CardAction>
					<Button disabled={full} onClick={openCreate}>
						<Plus /> Create key
					</Button>
				</CardAction>
			</CardHeader>
			<CardContent>{body}</CardContent>
			<CreateKeyDialog
				onCreated={onCreated}
				onOpenChange={setCreating}
				open={creating}
			/>
			<NewKeyDialog keyValue={newKey} onClose={closeNewKey} />
			<AlertDialog onOpenChange={onRevokeOpenChange} open={revoking !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Revoke {revoking?.name}?</AlertDialogTitle>
						<AlertDialogDescription>
							Anything using this key stops working immediately. This cannot be
							undone.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={confirmRevoke} variant="destructive">
							Revoke key
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
