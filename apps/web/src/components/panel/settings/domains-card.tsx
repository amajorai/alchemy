"use client";

import {
	type CustomDomainDto,
	type DomainsResponse,
	MAX_CUSTOM_DOMAINS_PER_SERVER,
} from "@alchemy/shared/domains";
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
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { cn } from "@alchemy/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Globe, Loader2, RefreshCw, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/copy-button";
import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatAgo } from "@/lib/panel/format";
import {
	DOMAIN_STATUS_LABELS,
	normalizeSubdomainInput,
	subdomainCheck,
	subdomainReleaseNotice,
} from "@/lib/panel/network";
import { panelKeys } from "@/lib/panel/queries";
import { queryKeys } from "@/lib/query-keys";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "../panel-context";
import { useServerUpdate } from "./use-server-update";

const AVAILABILITY_DEBOUNCE_MS = 400;

function useDebounced<T>(value: T, delayMs: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const timer = window.setTimeout(() => setDebounced(value), delayMs);
		return () => window.clearTimeout(timer);
	}, [delayMs, value]);
	return debounced;
}

function SubdomainStatus({
	check,
	id,
}: {
	check: ReturnType<typeof subdomainCheck>;
	id: string;
}) {
	let content: React.ReactNode = null;
	switch (check.state) {
		case "checking":
			content = (
				<span className="inline-flex items-center gap-1 text-muted-foreground">
					<Loader2 className="size-3 animate-spin" /> Checking…
				</span>
			);
			break;
		case "available":
			content = (
				<span className="inline-flex items-center gap-1 text-foreground">
					<Check className="size-3" /> Available
					{check.hostname ? ` as ${check.hostname}` : ""}
				</span>
			);
			break;
		case "invalid":
		case "unavailable":
			content = (
				<span className="inline-flex items-center gap-1 text-destructive">
					<X className="size-3" /> {check.message}
				</span>
			);
			break;
		default:
			content = null;
	}
	return (
		<p aria-live="polite" className="min-h-4 text-xs" id={id}>
			{content}
		</p>
	);
}

/** Vanity subdomain `<label>.<zone>` (F5) with a debounced availability check. */
function SubdomainField() {
	const { server } = usePanel();
	const { dnsZone } = useFeatures();
	const inputId = useId();
	const current = server.subdomain ?? null;
	const [value, setValue] = useState(current ?? "");
	const label = useDebounced(value, AVAILABILITY_DEBOUNCE_MS);
	const update = useServerUpdate("Address updated. DNS changes take a minute.");
	const shouldCheck = label.length > 0 && label === value && label !== current;
	const availability = useQuery({
		enabled: shouldCheck,
		queryFn: () => api.subdomainAvailable(label),
		queryKey: queryKeys.subdomain(label),
		retry: false,
		staleTime: 30_000,
	});
	const check = subdomainCheck(
		value,
		current,
		availability.data,
		value !== label || availability.isFetching
	);
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setValue(normalizeSubdomainInput(event.target.value)),
		[]
	);
	const onSave = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (check.state === "available") {
				update.mutate({ subdomain: value });
			}
		},
		[check.state, update, value]
	);
	const [confirmingRelease, setConfirmingRelease] = useState(false);
	const openRelease = useCallback(() => setConfirmingRelease(true), []);
	// Clear the input only once the API released the name; on error it stays.
	const onRelease = useCallback(() => {
		setConfirmingRelease(false);
		update.mutate({ subdomain: null }, { onSuccess: () => setValue("") });
	}, [update]);

	return (
		<form className="grid gap-2" onSubmit={onSave}>
			<Label htmlFor={inputId}>Subdomain</Label>
			<div className="flex flex-col gap-2 sm:flex-row sm:items-center">
				<div className="flex min-w-0 flex-1 items-center rounded-lg border focus-within:ring-2 focus-within:ring-ring">
					<Input
						aria-describedby={`${inputId}-status`}
						aria-invalid={
							check.state === "invalid" || check.state === "unavailable"
						}
						autoCapitalize="off"
						autoComplete="off"
						className="min-w-0 flex-1 border-0 font-mono focus-visible:ring-0"
						id={inputId}
						onChange={onChange}
						placeholder="my-server"
						spellCheck={false}
						value={value}
					/>
					{dnsZone ? (
						<span className="shrink-0 pr-3 font-mono text-muted-foreground text-sm">
							.{dnsZone}
						</span>
					) : null}
				</div>
				<div className="flex gap-2">
					<Button
						disabled={check.state !== "available" || update.isPending}
						type="submit"
					>
						{update.isPending ? <Loader2 className="animate-spin" /> : null}
						Save
					</Button>
					{current ? (
						<Button
							disabled={update.isPending}
							onClick={openRelease}
							type="button"
							variant="ghost"
						>
							Remove
						</Button>
					) : null}
				</div>
			</div>
			<AlertDialog onOpenChange={setConfirmingRelease} open={confirmingRelease}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							Remove {current}
							{dnsZone ? `.${dnsZone}` : ""}?
						</AlertDialogTitle>
						<AlertDialogDescription>
							{subdomainReleaseNotice(
								current ?? "",
								Boolean(server.publicStatus?.enabled)
							)}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={onRelease} variant="destructive">
							Remove
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			<SubdomainStatus check={check} id={`${inputId}-status`} />
			{server.gameId === "minecraft-java" ? (
				<p className="text-muted-foreground text-xs">
					Players join with just the name, no port needed: we also create the
					SRV record Minecraft looks up.
				</p>
			) : null}
		</form>
	);
}

const STATUS_VARIANT: Record<
	CustomDomainDto["status"],
	"default" | "secondary" | "outline" | "destructive"
> = {
	failed: "destructive",
	misconfigured: "secondary",
	pending: "outline",
	verified: "default",
};

function DomainRow({
	domain,
	onRemove,
}: {
	domain: CustomDomainDto;
	onRemove: (domain: CustomDomainDto) => void;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const key = panelKeys.domains(server.id);
	const verify = useMutation({
		mutationFn: () => api.domains.verify(server.id, domain.host),
		onError: (error) => toast.error(`Check failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.setQueryData<DomainsResponse>(key, (prev) =>
				prev
					? {
							...prev,
							domains: prev.domains.map((d) =>
								d.host === next.host ? next : d
							),
						}
					: prev
			);
			if (next.status === "verified") {
				toast.success(`${next.host} is verified`);
				queryClient.invalidateQueries({
					exact: true,
					queryKey: queryKeys.server(server.id),
				});
			} else {
				toast.message(next.lastError ?? DOMAIN_STATUS_LABELS[next.status]);
			}
		},
	});
	const onVerify = useCallback(() => verify.mutate(), [verify]);
	const remove = useCallback(() => onRemove(domain), [domain, onRemove]);
	return (
		<li className="grid gap-3 rounded-lg border p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<code className="truncate font-mono text-sm">{domain.host}</code>
					<Badge variant={STATUS_VARIANT[domain.status]}>
						{DOMAIN_STATUS_LABELS[domain.status]}
					</Badge>
				</div>
				<div className="flex gap-1">
					{domain.status === "verified" ? null : (
						<Button
							disabled={verify.isPending}
							onClick={onVerify}
							size="xs"
							variant="outline"
						>
							{verify.isPending ? (
								<Loader2 className="animate-spin" />
							) : (
								<RefreshCw />
							)}
							Verify now
						</Button>
					)}
					<Button
						aria-label={`Remove ${domain.host}`}
						onClick={remove}
						size="icon-xs"
						variant="ghost"
					>
						<Trash2 />
					</Button>
				</div>
			</div>
			{domain.status === "verified" ? null : (
				<div className="grid gap-1.5">
					<p className="text-muted-foreground text-xs">
						{domain.status === "misconfigured"
							? "The TXT record is right, but the domain doesn't point at the server yet. Point the CNAME at the value below (the server's platform address, not its subdomain):"
							: "Create these records at your DNS provider:"}
					</p>
					<div className="overflow-x-auto rounded-md border">
						<table className="w-full text-left font-mono text-xs">
							<thead className="text-muted-foreground">
								<tr className="border-b">
									<th className="px-2 py-1.5 font-normal" scope="col">
										Type
									</th>
									<th className="px-2 py-1.5 font-normal" scope="col">
										Name
									</th>
									<th className="px-2 py-1.5 font-normal" scope="col">
										Value
									</th>
								</tr>
							</thead>
							<tbody>
								{domain.records.map((record) => (
									<tr
										className="border-b last:border-0"
										key={`${record.type}-${record.name}`}
									>
										<td className="px-2 py-1.5">{record.type}</td>
										<td className="px-2 py-1.5">
											<span className="inline-flex items-center gap-1">
												<span className="break-all">{record.name}</span>
												<CopyButton label="Copy name" value={record.name} />
											</span>
										</td>
										<td className="px-2 py-1.5">
											<span className="inline-flex items-center gap-1">
												<span className="break-all">{record.value}</span>
												<CopyButton label="Copy value" value={record.value} />
											</span>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</div>
			)}
			<p
				className={cn(
					"text-xs",
					domain.lastError ? "text-destructive" : "text-muted-foreground"
				)}
			>
				{domain.lastError ??
					(domain.lastCheckedAt
						? `Last checked ${formatAgo(domain.lastCheckedAt)}`
						: "Not checked yet")}
			</p>
		</li>
	);
}

function CustomDomains() {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const inputId = useId();
	const key = panelKeys.domains(server.id);
	const [host, setHost] = useState("");
	const [removing, setRemoving] = useState<CustomDomainDto | null>(null);
	const query = useQuery({
		queryFn: () => api.domains.list(server.id),
		queryKey: key,
		// Pending domains are re-checked by the API every few minutes.
		refetchInterval: (q) =>
			q.state.data?.domains.some((d) => d.status !== "verified")
				? 60_000
				: false,
		refetchIntervalInBackground: false,
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status === 404) && count < 2,
	});
	const add = useMutation({
		mutationFn: (value: string) => api.domains.add(server.id, value),
		onError: (error) =>
			toast.error(`Could not add the domain: ${errorMessage(error)}`),
		onSuccess: (domain) => {
			queryClient.setQueryData<DomainsResponse>(key, (prev) =>
				prev ? { ...prev, domains: [...prev.domains, domain] } : prev
			);
			setHost("");
			toast.success(`Added ${domain.host}. Create the DNS records below.`);
		},
	});
	const remove = useMutation({
		mutationFn: (domain: CustomDomainDto) =>
			api.domains.remove(server.id, domain.host),
		onError: (error) => toast.error(`Could not remove: ${errorMessage(error)}`),
		onSuccess: (_data, domain) => {
			queryClient.setQueryData<DomainsResponse>(key, (prev) =>
				prev
					? {
							...prev,
							domains: prev.domains.filter((d) => d.host !== domain.host),
						}
					: prev
			);
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.server(server.id),
			});
			toast.success(`Removed ${domain.host}`);
		},
	});
	const onHost = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setHost(event.target.value.trim().toLowerCase()),
		[]
	);
	const onAdd = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (host && !add.isPending) {
				add.mutate(host);
			}
		},
		[add, host]
	);
	const onOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setRemoving(null);
		}
	}, []);
	const confirmRemove = useCallback(() => {
		if (removing) {
			remove.mutate(removing);
		}
		setRemoving(null);
	}, [remove, removing]);

	if (query.isPending) {
		return <Skeleton className="h-24" />;
	}
	if (query.isError) {
		return (
			<p className="text-muted-foreground text-xs">
				Custom domains are unavailable: {errorMessage(query.error)}
			</p>
		);
	}
	const { domains } = query.data;
	const full = domains.length >= MAX_CUSTOM_DOMAINS_PER_SERVER;
	return (
		<div className="grid gap-3 border-t pt-4">
			<div>
				<p className="font-medium text-sm">Custom domains</p>
				<p className="text-muted-foreground text-xs">
					Use your own domain, like play.example.com. Add up to{" "}
					{MAX_CUSTOM_DOMAINS_PER_SERVER}; a verified domain becomes the address
					shown to players.
				</p>
			</div>
			{domains.length > 0 ? (
				<ul className="grid gap-2">
					{domains.map((domain) => (
						<DomainRow
							domain={domain}
							key={domain.host}
							onRemove={setRemoving}
						/>
					))}
				</ul>
			) : null}
			<form className="flex flex-col gap-2 sm:flex-row" onSubmit={onAdd}>
				<Label className="sr-only" htmlFor={inputId}>
					Domain
				</Label>
				<Input
					autoCapitalize="off"
					autoComplete="off"
					className="font-mono"
					disabled={full}
					id={inputId}
					onChange={onHost}
					placeholder="play.example.com"
					spellCheck={false}
					value={host}
				/>
				<Button
					disabled={!host || full || add.isPending}
					type="submit"
					variant="outline"
				>
					{add.isPending ? <Loader2 className="animate-spin" /> : null}
					Add domain
				</Button>
			</form>
			<AlertDialog onOpenChange={onOpenChange} open={removing !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Remove {removing?.host}?</AlertDialogTitle>
						<AlertDialogDescription>
							Players using this domain can no longer connect through it once
							you delete its DNS records.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={confirmRemove} variant="destructive">
							Remove
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}

/** Address settings (F5): vanity subdomain and custom domains. Hidden without a DNS zone. */
export function DomainsCard() {
	const { server } = usePanel();
	const { vanityDomains } = useFeatures();
	if (!vanityDomains) {
		return null;
	}
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Globe className="size-4 text-muted-foreground" /> Address
				</CardTitle>
				<CardDescription>
					{server.platformHostname
						? `Players connect to ${server.platformHostname}.`
						: "Give your server an address that is easy to remember."}
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				<SubdomainField key={server.subdomain ?? "none"} />
				<CustomDomains />
			</CardContent>
			<CardFooter className="text-muted-foreground text-xs">
				Address changes update DNS without restarting the game.
			</CardFooter>
		</Card>
	);
}
