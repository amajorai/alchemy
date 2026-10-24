"use client";

import type { PublicStatusSettings } from "@alchemy/shared/public-status";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Label } from "@alchemy/ui/components/label";
import { Switch } from "@alchemy/ui/components/switch";
import { ExternalLink, Loader2, Radio } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { api } from "@/lib/api";
import { badgeEmbedCode } from "@/lib/panel/network";
import { routes } from "@/lib/routes";
import { useFeatures, useWakerAvailable } from "@/lib/use-billing";

import { usePanel } from "../panel-context";
import { useServerUpdate } from "./use-server-update";

const DEFAULT_SETTINGS: PublicStatusSettings = {
	enabled: false,
	publicWake: false,
	showPlayerNames: false,
};

function ToggleRow({
	checked,
	disabled,
	label,
	hint,
	onChange,
}: {
	checked: boolean;
	disabled?: boolean;
	label: string;
	hint: string;
	onChange: (checked: boolean) => void;
}) {
	const id = useId();
	return (
		<div className="flex items-start gap-3">
			<Switch
				checked={checked}
				disabled={disabled}
				id={id}
				onCheckedChange={onChange}
			/>
			<Label className="grid gap-0.5" htmlFor={id}>
				<span>{label}</span>
				<span className="font-normal text-muted-foreground text-xs">
					{hint}
				</span>
			</Label>
		</div>
	);
}

function EmbedCode({ label, name }: { label: string; name: string }) {
	const [origin, setOrigin] = useState("");
	useEffect(() => setOrigin(window.location.origin), []);
	const pageUrl = `${origin}${routes.publicStatus(label)}`;
	const { html, markdown } = badgeEmbedCode(
		api.public.badgeUrl(label),
		pageUrl,
		name
	);
	return (
		<div className="grid gap-2 border-t pt-4">
			<p className="font-medium text-sm">Status badge</p>
			{/* biome-ignore lint/performance/noImgElement: the badge is an SVG served by the API. */}
			<img
				alt={`${name} status badge`}
				className="h-5 w-auto"
				height={20}
				src={api.public.badgeUrl(label)}
				width={120}
			/>
			{[
				{ code: markdown, title: "Markdown" },
				{ code: html, title: "HTML" },
			].map((item) => (
				<div className="grid gap-1" key={item.title}>
					<span className="label-caps">{item.title}</span>
					<div className="flex items-start gap-1 rounded-md border px-2 py-1.5">
						<code className="min-w-0 flex-1 break-all font-mono text-xs">
							{item.code}
						</code>
						<CopyButton label={`Copy ${item.title}`} value={item.code} />
					</div>
				</div>
			))}
		</div>
	);
}

/** Public status page and badge (F12), off by default; needs a subdomain. */
export function PublicStatusCard() {
	const { server } = usePanel();
	const { publicStatus } = useFeatures();
	const wakerAvailable = useWakerAvailable(server.location);
	const saved = server.publicStatus ?? DEFAULT_SETTINGS;
	const [settings, setSettings] = useState<PublicStatusSettings>(saved);
	const update = useServerUpdate("Public page settings saved");
	const label = server.subdomain ?? null;
	const dirty =
		settings.enabled !== saved.enabled ||
		settings.publicWake !== saved.publicWake ||
		settings.showPlayerNames !== saved.showPlayerNames;
	const onEnabled = useCallback(
		(enabled: boolean) => setSettings((prev) => ({ ...prev, enabled })),
		[]
	);
	const onWake = useCallback(
		(publicWake: boolean) => setSettings((prev) => ({ ...prev, publicWake })),
		[]
	);
	const onNames = useCallback(
		(showPlayerNames: boolean) =>
			setSettings((prev) => ({ ...prev, showPlayerNames })),
		[]
	);
	const onSave = useCallback(
		() => update.mutate({ publicStatus: settings }),
		[settings, update]
	);
	if (!publicStatus) {
		return null;
	}
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Radio className="size-4 text-muted-foreground" /> Public status page
				</CardTitle>
				<CardDescription>
					Share a page showing whether the server is up and who is online.
					Nothing private (owner, plan, server ID) is shown.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				{label ? null : (
					<p className="text-muted-foreground text-sm">
						Pick a subdomain in Address first: it becomes the page's link.
					</p>
				)}
				<ToggleRow
					checked={settings.enabled}
					disabled={!label}
					hint={
						label
							? `Visible at ${routes.publicStatus(label)}`
							: "Needs a subdomain"
					}
					label="Publish status page"
					onChange={onEnabled}
				/>
				<ToggleRow
					checked={settings.publicWake}
					disabled={!(settings.enabled && wakerAvailable)}
					hint={
						wakerAvailable
							? "Visitors can wake the server while it sleeps (rate limited)."
							: "Needs wake-on-join in this region."
					}
					label='Show "Wake now"'
					onChange={onWake}
				/>
				<ToggleRow
					checked={settings.showPlayerNames}
					disabled={!settings.enabled}
					hint="List the names of online players (Minecraft)."
					label="Show player names"
					onChange={onNames}
				/>
				{saved.enabled && label ? (
					<Button
						className="w-fit"
						nativeButton={false}
						render={
							<Link
								href={routes.publicStatus(label)}
								rel="noopener"
								target="_blank"
							/>
						}
						size="sm"
						variant="outline"
					>
						Open status page <ExternalLink />
					</Button>
				) : null}
				{saved.enabled && label ? (
					<EmbedCode label={label} name={server.name} />
				) : null}
			</CardContent>
			<CardFooter className="justify-end">
				<Button disabled={!dirty || update.isPending} onClick={onSave}>
					{update.isPending ? <Loader2 className="animate-spin" /> : null}
					Save
				</Button>
			</CardFooter>
		</Card>
	);
}
