"use client";

import { serverLimits } from "@alchemy/shared/plans";
import { SFTP_PORT, type SftpServerInfoDto } from "@alchemy/shared/sftp";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Label } from "@alchemy/ui/components/label";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { Switch } from "@alchemy/ui/components/switch";
import { useQuery } from "@tanstack/react-query";
import { HardDriveUpload, KeyRound } from "lucide-react";
import Link from "next/link";
import { useCallback, useId } from "react";

import { CopyButton } from "@/components/copy-button";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { panelKeys } from "@/lib/panel/queries";
import { routes } from "@/lib/routes";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "../panel-context";
import { useServerUpdate } from "./use-server-update";

const REASON_TEXT: Record<NonNullable<SftpServerInfoDto["reason"]>, string> = {
	agent_outdated:
		"SFTP needs a newer server agent. Redeploy the server to update it.",
	hibernated: "The server is asleep. Wake it to connect over SFTP.",
	no_credential:
		"Generate your SFTP password first. It works for every server you can access.",
	plan: "SFTP is not included in this plan.",
};

function DetailRow({
	label,
	value,
	mono = true,
}: {
	label: string;
	value: string | null;
	mono?: boolean;
}) {
	return (
		<div className="grid gap-0.5 sm:grid-cols-[8rem_1fr] sm:items-center">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd className="flex min-w-0 items-center gap-1">
				<span
					className={
						mono ? "min-w-0 truncate font-mono text-sm" : "min-w-0 text-sm"
					}
				>
					{value ?? "—"}
				</span>
				{value ? <CopyButton label={`Copy ${label}`} value={value} /> : null}
			</dd>
		</div>
	);
}

function ConnectionDetails() {
	const { server } = usePanel();
	const query = useQuery({
		queryFn: () => api.sftp.server(server.id),
		queryKey: panelKeys.sftp(server.id),
		retry: false,
	});
	if (query.isPending) {
		return <Skeleton className="h-28" />;
	}
	if (query.isError) {
		return (
			<p className="text-muted-foreground text-xs">
				Connection details are unavailable: {errorMessage(query.error)}
			</p>
		);
	}
	const info = query.data;
	return (
		<div className="grid gap-3">
			{info.reason ? (
				<p className="text-muted-foreground text-sm">
					{REASON_TEXT[info.reason]}
				</p>
			) : null}
			<dl className="grid gap-2">
				<DetailRow label="Host" value={info.host} />
				<DetailRow label="Port" value={String(info.port || SFTP_PORT)} />
				<DetailRow label="Username" value={info.username} />
				<DetailRow label="Host key" value={info.hostKeyFingerprint} />
			</dl>
			{info.readOnly ? (
				<p className="text-muted-foreground text-xs">
					Your access is read-only: you can download files but not change them.
				</p>
			) : null}
			<p className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
				Use FileZilla, WinSCP or <code className="font-mono">sftp</code>. Check
				that the host key matches the first time you connect.
				<Button
					nativeButton={false}
					render={<Link href={routes.accountSftp} />}
					size="xs"
					variant="outline"
				>
					<KeyRound />
					{info.username ? "Manage password" : "Generate password"}
				</Button>
			</p>
		</div>
	);
}

/** SFTP access (F9): toggle (settings) and the caller's connection details (files.read). */
export function SftpCard() {
	const { server, plan, can } = usePanel();
	const { sftp } = useFeatures();
	const switchId = useId();
	const update = useServerUpdate("SFTP setting saved");
	const enabled = server.sftpEnabled ?? false;
	const allowed = serverLimits(plan, Boolean(server.trial)).sftp;
	const onToggle = useCallback(
		(checked: boolean) => update.mutate({ sftpEnabled: checked }),
		[update]
	);
	if (!(sftp && (can("settings") || can("files.read")))) {
		return null;
	}
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<HardDriveUpload className="size-4 text-muted-foreground" /> SFTP
				</CardTitle>
				<CardDescription>
					Transfer files with your own SFTP client, as fast as your connection
					allows.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				{can("settings") ? (
					<div className="flex items-start gap-3">
						<Switch
							checked={enabled}
							disabled={!allowed || update.isPending}
							id={switchId}
							onCheckedChange={onToggle}
						/>
						<Label className="grid gap-0.5" htmlFor={switchId}>
							<span>Enable SFTP</span>
							<span className="font-normal text-muted-foreground text-xs">
								{allowed
									? `Opens port ${SFTP_PORT}. Members with file access can log in with their own password.`
									: "Available on paid plans."}
							</span>
						</Label>
					</div>
				) : null}
				{enabled && can("files.read") ? <ConnectionDetails /> : null}
				{enabled || can("settings") ? null : (
					<p className="text-muted-foreground text-sm">
						SFTP is turned off for this server.
					</p>
				)}
			</CardContent>
		</Card>
	);
}
