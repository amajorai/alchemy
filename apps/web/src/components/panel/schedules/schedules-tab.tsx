"use client";

import {
	MAX_SCHEDULES_PER_SERVER,
	type ScheduleDto,
	type SchedulesResponse,
} from "@alchemy/shared/schedules";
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
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@alchemy/ui/components/collapsible";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { Switch } from "@alchemy/ui/components/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ChevronRight,
	Loader2,
	Pencil,
	Play,
	Plus,
	ShieldOff,
	Trash2,
	Users,
} from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { describeCron, formatInZone } from "@/lib/panel/cron";
import { formatAgo, formatDateTime } from "@/lib/panel/format";
import { panelKeys } from "@/lib/panel/queries";
import {
	mergeSchedule,
	RUN_STATUS_VARIANT,
	scheduleCreatorLabel,
	scheduleDisabledReason,
	stepSummary,
} from "@/lib/panel/schedule-steps";
import type { TemplateOption } from "@/lib/panel/schedule-templates";

import { usePanel } from "../panel-context";
import { PermissionGate } from "../state-screens";
import {
	ScheduleEditor,
	type TemplateSelection,
	templateSelection,
} from "./schedule-editor";
import { TemplateList, useTemplateOptions } from "./template-picker";

type Editor = {
	schedule: ScheduleDto | null;
	template?: TemplateSelection | null;
} | null;

function LastRun({ schedule }: { schedule: ScheduleDto }) {
	const run = schedule.lastRun;
	if (!run) {
		return <span className="text-muted-foreground text-xs">Never run</span>;
	}
	return (
		<Collapsible>
			<div className="flex flex-wrap items-center gap-2 text-xs">
				<Badge className="capitalize" variant={RUN_STATUS_VARIANT[run.status]}>
					{run.status === "running" ? (
						<Loader2 className="animate-spin" />
					) : null}
					{run.status}
				</Badge>
				<span
					className="text-muted-foreground"
					title={formatDateTime(run.startedAt)}
				>
					{run.trigger === "manual" ? "Run manually" : "Ran"}{" "}
					{formatAgo(run.startedAt)}
				</span>
				{run.reason === "creator_lost_permission" ? (
					<span className="text-muted-foreground">
						· skipped: creator lost permission
					</span>
				) : null}
				{run.log ? (
					<CollapsibleTrigger
						render={
							<Button
								className="group/log h-6 px-1.5"
								size="xs"
								variant="ghost"
							/>
						}
					>
						<ChevronRight className="transition-transform group-data-[panel-open]/log:rotate-90" />
						Log
					</CollapsibleTrigger>
				) : null}
			</div>
			{run.log ? (
				<CollapsibleContent>
					<pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border bg-black p-3 font-mono text-[11px] text-neutral-200 leading-relaxed">
						{run.log}
					</pre>
				</CollapsibleContent>
			) : null}
		</Collapsible>
	);
}

function ScheduleItem({
	schedule,
	onEdit,
	onDelete,
}: {
	schedule: ScheduleDto;
	onEdit: (schedule: ScheduleDto) => void;
	onDelete: (schedule: ScheduleDto) => void;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const key = panelKeys.schedules(server.id);
	const setSchedule = useCallback(
		(next: ScheduleDto) =>
			queryClient.setQueryData<SchedulesResponse>(key, (prev) =>
				mergeSchedule(prev, next)
			),
		[key, queryClient]
	);
	const toggle = useMutation({
		mutationFn: (next: boolean) =>
			api.schedules.update(server.id, schedule.id, { enabled: next }),
		onError: (error) => toast.error(`Could not update: ${errorMessage(error)}`),
		onSuccess: setSchedule,
	});
	const run = useMutation({
		mutationFn: () => api.schedules.run(server.id, schedule.id),
		onError: (error) => toast.error(`Run failed: ${errorMessage(error)}`),
		onSuccess: (next) => {
			setSchedule(next);
			toast.success(`Running "${schedule.name}"`);
		},
	});
	const onToggle = useCallback(
		(checked: boolean) => toggle.mutate(checked),
		[toggle]
	);
	const onRun = useCallback(() => run.mutate(), [run]);
	const edit = useCallback(() => onEdit(schedule), [onEdit, schedule]);
	const remove = useCallback(() => onDelete(schedule), [onDelete, schedule]);
	const running = schedule.lastRun?.status === "running";
	const summary = describeCron(schedule.cron);
	const disabledReason = scheduleDisabledReason(schedule);
	const creator = scheduleCreatorLabel(schedule);
	const enabled = toggle.isPending
		? Boolean(toggle.variables)
		: schedule.enabled;

	return (
		<li className="grid gap-3 py-4">
			<div className="flex flex-col gap-3 sm:flex-row sm:items-start">
				<div className="min-w-0 flex-1 space-y-1">
					<p className="flex items-center gap-2 font-medium text-sm">
						{schedule.name}
						{schedule.onlyWhenEmpty ? (
							<Badge title="Only runs when nobody is online" variant="outline">
								<Users /> empty only
							</Badge>
						) : null}
						{disabledReason ? (
							<Badge variant="destructive">
								<ShieldOff /> {disabledReason}
							</Badge>
						) : null}
					</p>
					{disabledReason ? (
						<p className="text-muted-foreground text-xs">
							Whoever created this schedule no longer has every permission its
							steps need, so it was switched off. Review the steps and turn it
							back on to resume.
						</p>
					) : null}
					<p className="text-muted-foreground text-xs">
						{summary ?? <code className="font-mono">{schedule.cron}</code>}
						{summary ? (
							<code className="ml-1.5 font-mono text-[11px] opacity-70">
								{schedule.cron}
							</code>
						) : null}{" "}
						· {schedule.timezone.replaceAll("_", " ")}
						{creator ? ` · ${creator}` : null}
					</p>
					<p className="text-muted-foreground text-xs">
						Next run:{" "}
						<span className="text-foreground">
							{schedule.enabled
								? formatInZone(schedule.nextRunAt, schedule.timezone)
								: "paused"}
						</span>
					</p>
					<p className="mt-1 text-muted-foreground text-xs">
						{schedule.steps
							.map((step, index) => `${index + 1}. ${stepSummary(step)}`)
							.join("  →  ")}
					</p>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<Switch
						aria-label={enabled ? "Disable schedule" : "Enable schedule"}
						checked={enabled}
						disabled={toggle.isPending}
						onCheckedChange={onToggle}
					/>
					<Button
						disabled={running || run.isPending}
						onClick={onRun}
						size="sm"
						variant="outline"
					>
						{running || run.isPending ? (
							<Loader2 className="animate-spin" />
						) : (
							<Play />
						)}
						Run now
					</Button>
					<Button
						aria-label={`Edit ${schedule.name}`}
						onClick={edit}
						size="icon-sm"
						variant="ghost"
					>
						<Pencil />
					</Button>
					<Button
						aria-label={`Delete ${schedule.name}`}
						disabled={running}
						onClick={remove}
						size="icon-sm"
						variant="ghost"
					>
						<Trash2 />
					</Button>
				</div>
			</div>
			<LastRun schedule={schedule} />
		</li>
	);
}

function SchedulesPanel() {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const key = panelKeys.schedules(server.id);
	const query = useQuery({
		queryFn: () => api.schedules.list(server.id),
		queryKey: key,
		// Live `schedule` frames keep it fresh; poll while a run is in progress.
		refetchInterval: (q) =>
			q.state.data?.schedules.some((s) => s.lastRun?.status === "running")
				? 5000
				: 60_000,
	});
	const [editor, setEditor] = useState<Editor>(null);
	const [deleting, setDeleting] = useState<ScheduleDto | null>(null);
	const remove = useMutation({
		mutationFn: (schedule: ScheduleDto) =>
			api.schedules.delete(server.id, schedule.id),
		onError: (error) => toast.error(`Delete failed: ${errorMessage(error)}`),
		onSuccess: (_data, schedule) => {
			queryClient.setQueryData<SchedulesResponse>(key, (prev) =>
				prev
					? { schedules: prev.schedules.filter((s) => s.id !== schedule.id) }
					: prev
			);
			toast.success(`Deleted "${schedule.name}"`);
		},
	});

	const openNew = useCallback(() => setEditor({ schedule: null }), []);
	const onEdit = useCallback(
		(schedule: ScheduleDto) => setEditor({ schedule }),
		[]
	);
	const closeEditor = useCallback(() => setEditor(null), []);
	const onDelete = useCallback(
		(schedule: ScheduleDto) => setDeleting(schedule),
		[]
	);
	const onDeleteOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setDeleting(null);
		}
	}, []);
	const confirmDelete = useCallback(() => {
		if (deleting) {
			remove.mutate(deleting);
		}
		setDeleting(null);
	}, [deleting, remove]);

	const schedules = [...(query.data?.schedules ?? [])].sort((a, b) =>
		a.createdAt.localeCompare(b.createdAt)
	);
	const full = schedules.length >= MAX_SCHEDULES_PER_SERVER;
	const remaining = MAX_SCHEDULES_PER_SERVER - schedules.length;
	const templates = useTemplateOptions(remaining);
	const onTemplate = useCallback(
		(option: TemplateOption) =>
			setEditor({ schedule: null, template: templateSelection(option) }),
		[]
	);

	let body: React.ReactNode;
	if (query.isPending) {
		body = (
			<div className="space-y-3">
				<Skeleton className="h-20" />
				<Skeleton className="h-20" />
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Couldn't load schedules: {errorMessage(query.error)}
			</p>
		);
	} else if (schedules.length === 0) {
		body = (
			<div className="space-y-8">
				<div>
					<p className="font-medium text-sm">No schedules yet</p>
					<p className="mt-1 text-muted-foreground text-sm">
						Automate restarts, backups and overnight hibernation.
					</p>
				</div>
				<TemplateList onPick={onTemplate} options={templates} />
			</div>
		);
	} else {
		body = (
			<ul className="divide-y border-y">
				{schedules.map((schedule) => (
					<ScheduleItem
						key={schedule.id}
						onDelete={onDelete}
						onEdit={onEdit}
						schedule={schedule}
					/>
				))}
			</ul>
		);
	}

	return (
		<section aria-labelledby="schedules-heading" className="space-y-6">
			<div className="flex items-center justify-between gap-3">
				<div>
					<h2 className="font-medium text-base" id="schedules-heading">
						Schedules
					</h2>
					<p className="text-muted-foreground text-sm tabular-nums">
						{schedules.length} of {MAX_SCHEDULES_PER_SERVER} used
					</p>
				</div>
				<Button disabled={full} onClick={openNew} size="sm">
					<Plus /> New schedule
				</Button>
			</div>
			{body}
			{editor ? (
				<ScheduleEditor
					key={editor.schedule?.id ?? editor.template?.id ?? "new"}
					onClose={closeEditor}
					open
					remaining={remaining}
					schedule={editor.schedule}
					template={editor.template ?? null}
				/>
			) : null}
			<AlertDialog onOpenChange={onDeleteOpenChange} open={deleting !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Delete "{deleting?.name}"?</AlertDialogTitle>
						<AlertDialogDescription>
							The schedule and its run history are removed. Running steps can't
							be deleted until they finish.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={confirmDelete} variant="destructive">
							Delete
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</section>
	);
}

/** Schedules tab (F2). Works while hibernated: schedules can wake the server. */
export function SchedulesTab() {
	return (
		<PermissionGate permission="schedules">
			<SchedulesPanel />
		</PermissionGate>
	);
}
