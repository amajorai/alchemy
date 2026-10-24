"use client";

import { formatCents, serverLimits } from "@alchemy/shared/plans";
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
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@alchemy/ui/components/collapsible";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Switch } from "@alchemy/ui/components/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ChevronRight,
	CreditCard,
	Loader2,
	Puzzle,
	RefreshCcw,
	Trash2,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/copy-button";
import { api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { READY_IN } from "@/lib/copy";
import { errorMessage } from "@/lib/errors";
import { formatRate } from "@/lib/format";
import {
	type DeleteCounts,
	deleteConsequences,
} from "@/lib/panel/delete-consequences";
import { formatDateTime } from "@/lib/panel/format";
import { groupVariables } from "@/lib/panel/mods";
import { panelKeys } from "@/lib/panel/queries";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { autoWakeBlockedReason } from "@/lib/static-ip";
import { useWakerAvailable } from "@/lib/use-billing";

import { agentAvailable, usePanel } from "../panel-context";
import { AgentUpdateCard } from "./agent-update-card";
import { DomainsCard } from "./domains-card";
import { MembersCard, MembershipCard } from "./members-card";
import { NotificationsCard } from "./notifications-card";
import { PlanCard } from "./plan-card";
import { PortsCard } from "./ports-card";
import { PublicStatusCard } from "./public-status-card";
import { SftpCard } from "./sftp-card";
import { StaticIpCard } from "./static-ip-card";
import { useServerUpdate } from "./use-server-update";
import { VariablesCard } from "./variables-card";
import { VersionCard } from "./version-card";

const MIN_IDLE = 5;
const MAX_IDLE = 1440;

/** Identifiers support may ask for (v4 U9: out of the main copy). */
function AdvancedRow() {
	const { server } = usePanel();
	return (
		<Collapsible>
			<CollapsibleTrigger className="group inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground">
				<ChevronRight className="size-3 transition-transform group-data-[panel-open]:rotate-90" />
				Advanced
			</CollapsibleTrigger>
			<CollapsibleContent>
				<dl className="mt-2 grid gap-1 text-xs sm:grid-cols-[7rem_1fr]">
					<dt className="text-muted-foreground">Server ID</dt>
					<dd className="flex items-center gap-1">
						<code className="font-mono">{server.id}</code>
						<CopyButton label="Copy server ID" value={server.id} />
					</dd>
					<dt className="text-muted-foreground">Stage</dt>
					<dd>
						<code className="font-mono">gs-{server.slug}</code>
					</dd>
				</dl>
			</CollapsibleContent>
		</Collapsible>
	);
}

function GeneralCard() {
	const { server } = usePanel();
	const id = useId();
	const [name, setName] = useState(server.name);
	const mutation = useServerUpdate("Server renamed");
	const trimmed = name.trim();
	const invalid = trimmed.length < 2 || trimmed.length > 48;
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value),
		[]
	);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (!invalid && trimmed !== server.name) {
				mutation.mutate({ name: trimmed });
			}
		},
		[invalid, mutation, server.name, trimmed]
	);
	return (
		<Card>
			<form onSubmit={onSubmit}>
				<CardHeader>
					<CardTitle>General</CardTitle>
					<CardDescription>
						The name only you and your members see.
					</CardDescription>
				</CardHeader>
				<CardContent className="grid gap-4 py-4">
					<div className="grid max-w-md gap-1.5">
						<Label htmlFor={id}>Display name</Label>
						<Input
							aria-invalid={invalid}
							id={id}
							maxLength={48}
							onChange={onChange}
							value={name}
						/>
						{invalid ? (
							<p className="text-destructive text-xs">Use 2–48 characters.</p>
						) : null}
					</div>
					<AdvancedRow />
				</CardContent>
				<CardFooter className="justify-end">
					<Button
						disabled={invalid || trimmed === server.name || mutation.isPending}
						type="submit"
					>
						{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
						Save
					</Button>
				</CardFooter>
			</form>
		</Card>
	);
}

function AutoHibernateCard() {
	const { server, plan, can } = usePanel();
	const switchId = useId();
	const wakeId = useId();
	const minutesId = useId();
	const wakerAvailable = useWakerAvailable(server.location);
	const savedWake = server.autoWake?.enabled ?? false;
	const [enabled, setEnabled] = useState(server.autoHibernate.enabled);
	const [autoWake, setAutoWake] = useState(savedWake);
	const [minutes, setMinutes] = useState(
		String(server.autoHibernate.idleMinutes)
	);
	const mutation = useServerUpdate("Hibernation settings updated");
	const forcedIdle = serverLimits(
		plan,
		Boolean(server.trial)
	).forcedIdleMinutes;
	const parsed = Number(minutes);
	const valid =
		Number.isInteger(parsed) && parsed >= MIN_IDLE && parsed <= MAX_IDLE;
	const hibernateDirty =
		enabled !== server.autoHibernate.enabled ||
		parsed !== server.autoHibernate.idleMinutes;
	// v5 B2: auto-wake needs the Static IP add-on; trials never wake on connect.
	const wakeBlocked = autoWakeBlockedReason(server);
	const showWake = wakerAvailable && !server.trial;
	const wakeDirty = showWake && wakeBlocked === null && autoWake !== savedWake;
	const dirty = hibernateDirty || wakeDirty;
	const onMinutes = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setMinutes(event.target.value),
		[]
	);
	const onSwitch = useCallback((checked: boolean) => setEnabled(checked), []);
	const onWakeSwitch = useCallback(
		(checked: boolean) => setAutoWake(checked),
		[]
	);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (!(valid && dirty)) {
				return;
			}
			mutation.mutate({
				...(hibernateDirty
					? { autoHibernate: { enabled, idleMinutes: parsed } }
					: {}),
				...(wakeDirty ? { autoWake: { enabled: autoWake } } : {}),
			});
		},
		[
			autoWake,
			dirty,
			enabled,
			hibernateDirty,
			mutation,
			parsed,
			valid,
			wakeDirty,
		]
	);
	return (
		<Card>
			<form onSubmit={onSubmit}>
				<CardHeader>
					<CardTitle>Scale to zero</CardTitle>
					<CardDescription>
						Hibernate automatically when nobody is online. The server shuts down
						and only its files are kept (
						{formatRate(plan.priceHibernatedHourlyCents)}
						/h instead of {formatRate(plan.priceHourlyCents)}/h on usage
						billing). Wake it from here, the dashboard or the app.
					</CardDescription>
				</CardHeader>
				<CardContent className="grid gap-4 py-4">
					<div className="flex items-center gap-3">
						<Switch
							checked={enabled || forcedIdle !== null}
							disabled={forcedIdle !== null}
							id={switchId}
							onCheckedChange={onSwitch}
						/>
						<Label htmlFor={switchId}>Auto-hibernate when idle</Label>
					</div>
					{forcedIdle === null ? null : (
						<p className="text-muted-foreground text-xs">
							Free trial servers sleep after {forcedIdle} idle minutes. Upgrade
							to choose your own timeout.
						</p>
					)}
					<div className="grid max-w-xs gap-1.5">
						<Label htmlFor={minutesId}>Idle minutes before hibernating</Label>
						<Input
							aria-invalid={!valid}
							disabled={!enabled || forcedIdle !== null}
							id={minutesId}
							inputMode="numeric"
							max={MAX_IDLE}
							min={MIN_IDLE}
							onChange={onMinutes}
							type="number"
							value={minutes}
						/>
						{valid ? null : (
							<p className="text-destructive text-xs">
								Between {MIN_IDLE} and {MAX_IDLE} minutes.
							</p>
						)}
					</div>
					{showWake ? (
						<div className="flex items-start gap-3 border-t pt-4">
							<Switch
								aria-describedby={`${wakeId}-hint`}
								checked={autoWake && wakeBlocked === null}
								disabled={wakeBlocked !== null}
								id={wakeId}
								onCheckedChange={onWakeSwitch}
							/>
							<div className="grid gap-0.5">
								<Label htmlFor={wakeId}>Auto-wake on connect</Label>
								<span
									className="text-muted-foreground text-xs"
									id={`${wakeId}-hint`}
								>
									{wakeBlocked ?? (
										<>
											While hibernated, players see "Sleeping — join to wake".
											Joining starts the server in {READY_IN}.
										</>
									)}
								</span>
								{wakeBlocked && can("billing") ? (
									<a
										className="text-xs underline underline-offset-2 hover:text-foreground"
										href="#static-ip"
									>
										Add a static IP
									</a>
								) : null}
							</div>
						</div>
					) : null}
				</CardContent>
				<CardFooter className="justify-end">
					<Button
						disabled={!(valid && dirty) || mutation.isPending}
						type="submit"
					>
						{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
						Save
					</Button>
				</CardFooter>
			</form>
		</Card>
	);
}

function BillingCard() {
	const { server, plan } = usePanel();
	const [opening, setOpening] = useState(false);
	const openPortal = useCallback(async () => {
		setOpening(true);
		try {
			const { error } = await authClient.customer.portal();
			if (error) {
				toast.error(error.message ?? "Could not open the billing portal");
			}
		} catch (error) {
			toast.error(errorMessage(error, "Could not open the billing portal"));
		} finally {
			setOpening(false);
		}
	}, []);
	let modeLabel = "Free";
	if (server.billing.mode === "subscription") {
		modeLabel = `${formatCents(plan.priceMonthlyCents)}/month subscription`;
	} else if (server.billing.mode === "usage") {
		modeLabel = `Usage based · ${formatRate(plan.priceHourlyCents)}/h running`;
	}
	return (
		<Card>
			<CardHeader>
				<CardTitle>Billing</CardTitle>
				<CardDescription>
					{plan.name} plan · {modeLabel}
					{server.billing.currentPeriodEnd
						? ` · renews ${formatDateTime(server.billing.currentPeriodEnd)}`
						: ""}
				</CardDescription>
			</CardHeader>
			{server.billing.mode === "free" ? null : (
				<CardFooter>
					<Button disabled={opening} onClick={openPortal} variant="outline">
						{opening ? <Loader2 className="animate-spin" /> : <CreditCard />}
						Manage billing
					</Button>
				</CardFooter>
			)}
		</Card>
	);
}

function ReinstallAction() {
	const { server } = usePanel();
	const [open, setOpen] = useState(false);
	const [wipe, setWipe] = useState(false);
	const checkboxId = useId();
	const mutation = useMutation({
		mutationFn: () => api.reinstall(server.id, wipe),
		onError: (error) => toast.error(`Reinstall failed: ${errorMessage(error)}`),
		onSuccess: () => {
			toast.success(
				wipe ? "Reinstalling with a clean data folder" : "Reinstalling"
			);
			setOpen(false);
			setWipe(false);
		},
	});
	const onOpenChange = useCallback(
		(next: boolean) => {
			if (!mutation.isPending) {
				setOpen(next);
			}
		},
		[mutation.isPending]
	);
	const openDialog = useCallback(() => setOpen(true), []);
	const onWipe = useCallback((checked: boolean) => setWipe(checked), []);
	const confirm = useCallback(() => mutation.mutate(), [mutation]);
	return (
		<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div>
				<p className="font-medium text-sm">Reinstall game</p>
				<p className="text-muted-foreground text-xs">
					Recreates the container from a fresh image. Optionally wipes all game
					data.
				</p>
				{server.agentConnected ? null : (
					<p className="text-muted-foreground text-xs">
						Needs a connected agent. If the deploy failed, use Retry deployment
						on the panel instead.
					</p>
				)}
			</div>
			<Button
				disabled={!server.agentConnected}
				onClick={openDialog}
				variant="outline"
			>
				<RefreshCcw /> Reinstall
			</Button>
			<AlertDialog onOpenChange={onOpenChange} open={open}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Reinstall {server.name}?</AlertDialogTitle>
						<AlertDialogDescription>
							The server stops, the container is recreated and the game files
							are installed again.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<div className="flex items-start gap-2">
						<Checkbox checked={wipe} id={checkboxId} onCheckedChange={onWipe} />
						<Label className="grid gap-0.5" htmlFor={checkboxId}>
							<span>Wipe data</span>
							<span className="font-normal text-muted-foreground text-xs">
								Permanently deletes worlds, configs, plugins and maps.
							</span>
						</Label>
					</div>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={mutation.isPending}>
							Cancel
						</AlertDialogCancel>
						<AlertDialogAction
							disabled={mutation.isPending}
							onClick={confirm}
							variant={wipe ? "destructive" : "default"}
						>
							{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
							{wipe ? "Wipe & reinstall" : "Reinstall"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}

/** Real counts for the delete confirmation, loaded only while it is open. */
function useDeleteCounts(open: boolean): DeleteCounts {
	const { server, can, isOwner } = usePanel();
	const backups = useQuery({
		enabled: open && can("backups") && agentAvailable(server),
		queryFn: () => api.backups.list(server.id),
		queryKey: panelKeys.backups(server.id),
	});
	const schedules = useQuery({
		enabled: open && can("schedules"),
		queryFn: () => api.schedules.list(server.id),
		queryKey: panelKeys.schedules(server.id),
	});
	const members = useQuery({
		enabled: open && isOwner,
		queryFn: () => api.members.list(server.id),
		queryKey: panelKeys.members(server.id),
	});
	return {
		backups: backups.data?.backups.length ?? null,
		invites: members.data
			? members.data.invites.filter((invite) => invite.status === "pending")
					.length
			: null,
		members: members.data
			? members.data.members.filter((member) => member.role !== "owner").length
			: null,
		schedules: schedules.data?.schedules.length ?? null,
	};
}

function DeleteAction() {
	const { server } = usePanel();
	const router = useRouter();
	const queryClient = useQueryClient();
	const inputId = useId();
	const [open, setOpen] = useState(false);
	const [typed, setTyped] = useState("");
	const counts = useDeleteCounts(open);
	const consequences = deleteConsequences(
		counts,
		server.billing.mode !== "free"
	);
	const mutation = useMutation({
		mutationFn: () => api.deleteServer(server.id),
		onError: (error) => toast.error(`Delete failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.setQueryData(queryKeys.server(server.id), next);
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			toast.success(`${server.name} is being deleted`);
			setOpen(false);
			router.push(routes.dashboard);
		},
	});
	const matches = typed.trim() === server.name;
	const onOpenChange = useCallback(
		(next: boolean) => {
			if (!mutation.isPending) {
				setOpen(next);
				setTyped("");
			}
		},
		[mutation.isPending]
	);
	const openDialog = useCallback(() => setOpen(true), []);
	const onTyped = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setTyped(event.target.value),
		[]
	);
	// A form, so Enter in the name field confirms (v3 U11).
	const onSubmit = useCallback(
		(event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			if (matches && !mutation.isPending) {
				mutation.mutate();
			}
		},
		[matches, mutation]
	);
	const deleting = server.status === "deleting" || server.status === "deleted";
	return (
		<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div>
				<p className="font-medium text-sm">Delete server</p>
				<p className="text-muted-foreground text-xs">
					Cancels billing and removes the server, its files, address and
					backups. This cannot be undone.
				</p>
			</div>
			<Button disabled={deleting} onClick={openDialog} variant="destructive">
				<Trash2 /> Delete
			</Button>
			<AlertDialog onOpenChange={onOpenChange} open={open}>
				<AlertDialogContent>
					<form className="grid gap-4" onSubmit={onSubmit}>
						<AlertDialogHeader>
							<AlertDialogTitle>Delete {server.name} forever?</AlertDialogTitle>
							<AlertDialogDescription render={<div />}>
								<ul className="list-disc space-y-1 pl-4 text-left">
									{consequences.map((item) => (
										<li key={item}>{item}</li>
									))}
								</ul>
							</AlertDialogDescription>
						</AlertDialogHeader>
						<div className="grid gap-1.5">
							<Label htmlFor={inputId}>
								Type{" "}
								<span className="font-mono font-semibold">{server.name}</span>{" "}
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
								value={typed}
							/>
						</div>
						<AlertDialogFooter>
							<AlertDialogCancel disabled={mutation.isPending} type="button">
								Cancel
							</AlertDialogCancel>
							<AlertDialogAction
								disabled={!matches || mutation.isPending}
								type="submit"
								variant="destructive"
							>
								{mutation.isPending ? (
									<Loader2 className="animate-spin" />
								) : null}
								Delete server
							</AlertDialogAction>
						</AlertDialogFooter>
					</form>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}

function DangerZone() {
	const { can } = usePanel();
	const canReinstall = can("power");
	const canDelete = can("delete");
	if (!(canReinstall || canDelete)) {
		return null;
	}
	return (
		<Card className="ring-destructive/30">
			<CardHeader>
				<CardTitle className="text-destructive">Danger zone</CardTitle>
			</CardHeader>
			<CardContent className="grid gap-6 py-4">
				{canReinstall ? <ReinstallAction /> : null}
				{canDelete ? <DeleteAction /> : null}
			</CardContent>
		</Card>
	);
}

/** Pointer to the Mods tab for workshop / modpack variables (kept out of here). */
function GroupedVariablesHint() {
	const { game, basePath, can } = usePanel();
	const workshop = groupVariables(game, "workshop").length > 0;
	const modpack = groupVariables(game, "modpack").length > 0;
	if (!((workshop || modpack) && can("mods"))) {
		return null;
	}
	return (
		<p className="flex items-center gap-1.5 px-1 text-muted-foreground text-xs">
			<Puzzle className="size-3.5" />
			{workshop ? "Steam Workshop maps" : "Modpacks"} are configured in the{" "}
			<Link
				className="underline underline-offset-2 hover:text-foreground"
				href={`${basePath}/mods` as Route}
			>
				Mods tab
			</Link>
			.
		</p>
	);
}

export function SettingsTab() {
	const { server, can, isOwner } = usePanel();
	const canSettings = can("settings");
	return (
		<div className="grid gap-4">
			<AgentUpdateCard />
			{isOwner ? null : <MembershipCard />}
			{canSettings ? (
				<>
					<GeneralCard key={`general-${server.name}`} />
					<VersionCard />
					<VariablesCard />
					<GroupedVariablesHint />
					<DomainsCard />
					<PortsCard
						key={`ports-${(server.extraPorts ?? []).map((p) => `${p.port}/${p.protocol}`).join(",")}`}
					/>
					<PublicStatusCard
						key={`public-${JSON.stringify(server.publicStatus ?? null)}`}
					/>
					<AutoHibernateCard
						key={`hibernate-${server.autoHibernate.enabled}-${server.autoHibernate.idleMinutes}-${server.autoWake?.enabled ?? false}`}
					/>
					<NotificationsCard />
				</>
			) : null}
			<SftpCard />
			{can("billing") ? (
				<>
					<PlanCard />
					<StaticIpCard />
					<BillingCard />
				</>
			) : null}
			{isOwner ? <MembersCard /> : null}
			<DangerZone />
		</div>
	);
}
