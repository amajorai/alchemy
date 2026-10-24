"use client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { Gift, TriangleAlert } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";

import { trialBannerView } from "@/lib/trial";

import { usePanel } from "./panel-context";

/** Hours-left banner for free trial servers (v4 F10). */
export function TrialBanner() {
	const { server, basePath, can } = usePanel();
	if (!server.trial) {
		return null;
	}
	const view = trialBannerView(server.trial);
	return (
		<Alert
			role={view.tone === "danger" ? "alert" : "status"}
			variant={view.tone === "danger" ? "destructive" : "default"}
		>
			{view.tone === "default" ? <Gift /> : <TriangleAlert />}
			<AlertTitle>{view.title}</AlertTitle>
			<AlertDescription className="flex flex-wrap items-center gap-2">
				<span>{view.description}</span>
				{can("billing") ? (
					<Button
						nativeButton={false}
						render={<Link href={`${basePath}/settings#plan` as Route} />}
						size="xs"
						variant="outline"
					>
						Upgrade
					</Button>
				) : null}
			</AlertDescription>
		</Alert>
	);
}
