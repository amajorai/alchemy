"use client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { Loader2, RefreshCw } from "lucide-react";
import { useCallback } from "react";

import { usePanel } from "../panel-context";
import { usePanelActions } from "../use-panel-actions";

/**
 * Shown when the server's agent build is older than the current one (v4
 * F4 `agentOutdated`): new features such as SFTP and world management
 * need the update, which a redeploy installs.
 */
export function AgentUpdateCard() {
	const { server, can } = usePanel();
	const { redeploy } = usePanelActions(server);
	const onRedeploy = useCallback(() => redeploy.mutate(), [redeploy]);
	if (!server.agentOutdated) {
		return null;
	}
	const running = server.status === "active";
	return (
		<Alert>
			<RefreshCw />
			<AlertTitle>Update available</AlertTitle>
			<AlertDescription className="flex flex-wrap items-center gap-2">
				<span>
					{running
						? "Redeploy to get the latest server agent. The game restarts once; files are kept."
						: "The latest server agent is installed the next time the server wakes."}
				</span>
				{running && can("power") ? (
					<Button
						disabled={redeploy.isPending}
						onClick={onRedeploy}
						size="xs"
						variant="outline"
					>
						{redeploy.isPending ? <Loader2 className="animate-spin" /> : null}
						Redeploy now
					</Button>
				) : null}
			</AlertDescription>
		</Alert>
	);
}
